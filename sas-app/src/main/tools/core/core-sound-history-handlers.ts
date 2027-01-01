/**
 * S-657 (D-499 headless parity): a track's sound history on a project of the engine core: `dsl_sound_history`,
 * `dsl_sound_restore`, `dsl_sound_favorite`, `dsl_import_sound` (sound-history-tools.ts). The legacy replies (the same
 * words, changes, events and next steps), through the owning panel's routed host methods (core-panel-route.ts):
 *
 *   - the history is the panel's own value: `getSceneData` / `setSceneData` of `track:<trackId>:soundHistory` on the
 *     track's scene, the key and the `{entries, cursor}` shape the panel's `useSoundHistory` writes, so the S6 storage
 *     stores it on the track as `<pluginId>/soundHistory` (core-panel-data-storage.ts; its large Surge states as their
 *     own blobs, S-655). An agent's edit and the panel's History tab read and write the same bytes;
 *   - the edits are the SDK hook's rules, verbatim (sound-history-store.ts `withAppended` / `withCursor` /
 *     `withFavorite`, the cap 12 for Surge families and 24 otherwise);
 *   - the uniquely identified instrument receives compatible history state through the setter for its stored encoding;
 *     the drum panel's sampler gets
 *     `setTrackDrumKit {samplePath}` and the `track:<id>:samplePath` it keeps; the instrument panel's sampler gets
 *     `setTrackInstrumentSampler {name, zones}`;
 *   - `dsl_import_sound` reads the source with the source panel's `getTrackSound` (the core's read of the slot or the
 *     panel's data), the tracks of the source scene from the document.
 *
 * Differences, on purpose:
 *   - no music DB read or write (D-488), no legacy engine (D-452); a legacy-engine project keeps the legacy tools as they are;
 *   - a track no panel owns is refused in words (S-497), as the other core tools do;
 *   - the drum panel's "fills follow the sound" step (a panel-side convenience of its own restore) is not run here;
 *   - a drum restore whose `samplePath` record fails is still a restore (the panel's own write is fire-and-forget):
 *     the cursor moves and the reply carries a warning.
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { RemediationCategory, Clarification } from '../../../shared/types/tool-result';
import type { PluginPresetInfo, PluginSynthInfo, TrackSoundSnapshot } from '../../../shared/types/plugin-sdk.types';
import { makeDomainEvent, type DomainEvent } from '../../../shared/types/domain-events';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import { findCoreScene, findCoreTrack, type CoreDocument } from '../../services/core-document';
import { coreTrackOwner } from '../../services/core-host-methods';
import { normalizeHistory, soundHistoryKey, withAppended, withCursor, withFavorite, type TrackSoundHistory } from '../../services/sound-history-store';
import { resolveTrack, type TrackCandidate } from '../../services/entity-resolver';
import { familyFromPluginId, type SoundFamily } from '../lib/track-sound-context';
import { findSceneBySelector, findTrackBySelector } from '../lib/prerequisites';
import { capForFamily, snapshotToEntry } from '../sound-history-tools';
import { coreDocOr, coreOwnedTrack, hostErrorText, invokeOwnerHost } from './core-panel-route';

export type CoreSoundHistoryToolHandler = (params: Record<string, unknown>) => Promise<OperationResult>;

function fail(
  action: string,
  category: RemediationCategory,
  message: string,
  opts?: { error?: string; fix?: string; clarification?: Clarification }
): OperationResult {
  const remediation = mkRemediation(category, { reason: message, ...(opts?.fix ? { fix: opts.fix } : {}) });
  return {
    success: false,
    action,
    message,
    error: opts?.error ?? message,
    remediation,
    suggestion: remediationToSuggestion(remediation),
    ...(opts?.clarification ? { clarification: opts.clarification } : {}),
  };
}

function soundChangedEvent(family: SoundFamily, trackId: string, label: string): DomainEvent {
  return family === 'synth'
    ? makeDomainEvent('preset:loaded', { trackId, presetName: label })
    : makeDomainEvent('track:instrument-changed', { trackId, instrumentName: label });
}

/** A core track's sound context: its panel, family and scene (the legacy `resolveTrackSoundContext`). */
interface CoreSoundContext {
  trackId: string;
  displayName: string;
  owner: string;
  family: SoundFamily;
  sceneId: string;
}

async function soundContext(action: string, selector: string): Promise<{ ok: true; ctx: CoreSoundContext; doc: CoreDocument } | { ok: false; fail: OperationResult }> {
  const d = coreDocOr(action);
  if (!d.ok) return d;
  const trackGate = await findTrackBySelector(selector, action);
  if (!trackGate.ok) return { ok: false, fail: trackGate.errorResult };
  const owned = coreOwnedTrack(action, trackGate.trackId);
  if (!owned.ok) return owned;
  const name = trackGate.trackName || owned.track.name;
  const family = familyFromPluginId(owned.owner);
  if (!family) {
    return {
      ok: false,
      fail: fail(action, 'unsupported_value', `"${name}" is a sample/audio track — it has no sound history.`, {
        fix: 'Sound history covers synth, drum and instrument tracks only.',
      }),
    };
  }
  const place = findCoreTrack(d.doc.project, trackGate.trackId);
  if (!place) return { ok: false, fail: fail(action, 'track_not_found', `Track not found: ${trackGate.trackId}`) };
  return { ok: true, doc: d.doc, ctx: { trackId: trackGate.trackId, displayName: name, owner: owned.owner, family, sceneId: place.scene.id } };
}

/** The panel's stored history (the S6 storage's latest value, field blobs rehydrated). */
async function readCoreHistory(ctx: CoreSoundContext): Promise<{ ok: true; history: TrackSoundHistory } | { ok: false; why: string }> {
  try {
    return { ok: true, history: normalizeHistory(await invokeOwnerHost<unknown>(ctx.owner, 'getSceneData', [ctx.sceneId, soundHistoryKey(ctx.trackId)])) };
  } catch (err: unknown) {
    return { ok: false, why: hostErrorText(err) };
  }
}

async function writeCoreHistory(ctx: CoreSoundContext, next: TrackSoundHistory): Promise<void> {
  await invokeOwnerHost<void>(ctx.owner, 'setSceneData', [ctx.sceneId, soundHistoryKey(ctx.trackId), next]);
}

function unreadable(action: string, ctx: CoreSoundContext, why: string): OperationResult {
  return fail(action, 'unknown', `The sound history of "${ctx.displayName}" could not be read: ${why.replace(/\.$/, '')}.`, {
    fix: 'Retry; if it persists, reopen the project.',
  });
}

function wrappedStateMatchesInstrument(state: string, instrumentId: string): boolean {
  const vst3Class = /^vst3:([0-9a-f]{32})$/.exec(instrumentId)?.[1];
  const auClass = /^au:([0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8})$/.exec(instrumentId)?.[1];
  if (!vst3Class && !auClass) return false;
  const xml = Buffer.from(state, 'base64').toString('utf8').trimStart();
  const root = /^(?:<\?xml[^?]*\?>\s*)?<PLUGIN((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))+)\s*\/?>/.exec(xml)?.[1];
  if (!root) return false;
  const attributes = [...root.matchAll(/\s+([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)];
  const values = (name: string): string[] => attributes.filter((attribute) => attribute[1] === name).map((attribute) => attribute[2] ?? attribute[3] ?? '');
  const types = values('type');
  const uniqueIds = values('uniqueId');
  const states = values('state');
  const filenames = values('filename');
  const storedUid = uniqueIds[0];
  if (types.length !== 1 || types[0] !== 'vst' || states.length !== 1 || !states[0]
    || filenames.length > 1 || uniqueIds.length !== 1 || !storedUid || !/^[0-9a-f]{1,8}$/i.test(storedUid)) return false;

  const uid = Number.parseInt(storedUid, 16);
  const filename = filenames[0] ?? '';
  if (vst3Class) {
    const uniqueId = (vst3Class.match(/.{8}/g) ?? []).reduce((hash, word) => (Math.imul(hash, 31) + Number.parseInt(word, 16)) >>> 0, 0);
    return !filename.startsWith('AudioUnit:') && uid === uniqueId;
  }
  if (!auClass || !filename.startsWith('AudioUnit:')) return false;
  const separator = filename.indexOf('/');
  if (separator < 0) return false;
  const words = auClass.split('-').map((code) => Number.parseInt(code, 16));
  const codes = words.map((word) => String.fromCharCode(word >>> 24, (word >>> 16) & 255, (word >>> 8) & 255, word & 255));
  const tuple = codes.join(',').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const uniqueId = words.reduce((combined, word) => combined ^ word, 0) >>> 0;
  return filename.slice(separator + 1) === tuple && uid === uniqueId;
}

/**
 * Apply a history descriptor as the owning panel's own restore does. Returns the refusal in words (nothing applied),
 * or `{warning}` when the sound was applied but a non-fatal record after it failed, or null.
 */
async function applyCoreSound(ctx: CoreSoundContext, descriptor: unknown): Promise<string | { warning: string } | null> {
  try {
    if (ctx.family === 'synth') {
      const d = descriptor as { state?: unknown; stateType?: unknown; instrumentId?: unknown } | null;
      if (typeof d?.state !== 'string' || d.state.length === 0) return 'Synth sound descriptor is missing a `state` blob.';
      if (d.stateType !== undefined && d.stateType !== 'raw' && d.stateType !== 'valuetree') return 'Synth sound descriptor uses an unsupported state encoding.';
      const plugins = await invokeOwnerHost<PluginSynthInfo[]>(ctx.owner, 'getTrackPlugins', [ctx.trackId]);
      const instruments = Array.isArray(plugins) ? plugins.filter((plugin) => plugin.role === 'instrument') : [];
      const instrument = instruments.length === 1 ? instruments[0] : undefined;
      if (!instrument?.instrumentId) return `"${ctx.displayName}" has no uniquely identified instrument to apply the sound to.`;
      const matches = d.instrumentId === undefined
        ? d.stateType !== 'raw' && wrappedStateMatchesInstrument(d.state, instrument.instrumentId)
        : d.instrumentId === instrument.instrumentId;
      if (!matches) return 'This sound does not identify the instrument currently on the track.';
      const { invalidateParamCache } = await import('../../services/plugin-host-mixins/instrument');
      invalidateParamCache(ctx.trackId); // the restored patch moves every value
      await invokeOwnerHost<void>(ctx.owner, d.stateType === 'raw' ? 'setRawPluginState' : 'setPluginState', [ctx.trackId, instrument.index, d.state]);
      return null;
    }
    if (ctx.family === 'drum') {
      if (typeof descriptor !== 'string' || descriptor.length === 0) return 'Drum sound descriptor is not a sample path.';
      await invokeOwnerHost<void>(ctx.owner, 'setTrackDrumKit', [ctx.trackId, { samplePath: descriptor }]);
      // The panel's own samplePath write is fire-and-forget: the sampler holds the sound, so its failure is a warning.
      try {
        await invokeOwnerHost<void>(ctx.owner, 'setSceneData', [ctx.sceneId, `track:${ctx.trackId}:samplePath`, descriptor]);
      } catch (err: unknown) {
        const why = hostErrorText(err).replace(/\.$/, '');
        console.warn(`[core sound] ${ctx.trackId}: the drum sound was applied; its samplePath was not recorded: ${why}`);
        return { warning: `The sample was loaded, but the panel's record of it could not be saved (${why}).` };
      }
      return null;
    }
    const d = descriptor as { displayName?: unknown; zones?: unknown } | null;
    if (!d || !Array.isArray(d.zones)) return 'Instrument sound descriptor is missing its `zones`.';
    await invokeOwnerHost<void>(ctx.owner, 'setTrackInstrumentSampler', [ctx.trackId, { name: typeof d.displayName === 'string' ? d.displayName : '', zones: d.zones }]);
    return null;
  } catch (err: unknown) {
    return hostErrorText(err);
  }
}

/** Adds an applied sound to the track's history. A failure is only logged: the sound is on the track. */
async function recordApplied(action: string, ctx: CoreSoundContext, descriptor: unknown, label: string): Promise<void> {
  const read = await readCoreHistory(ctx);
  if (!read.ok) {
    console.warn(`[${action}] the sound was applied; its history could not be read, so no entry was added: ${read.why}`);
    return;
  }
  const next = withAppended(read.history, descriptor, label, capForFamily(ctx.family));
  if (next === read.history) return;
  try {
    await writeCoreHistory(ctx, next);
  } catch (err: unknown) {
    console.warn(`[${action}] the sound was applied; its history entry was not saved: ${hostErrorText(err)}`);
  }
}

/** The sound a synth track has now, as its panel would keep it; null when the track has no one instrument. */
export async function synthSoundNow(owner: string, trackId: string): Promise<{ state: string; stateType: 'raw' | 'valuetree'; instrumentId: string } | null> {
  try {
    const plugins = await invokeOwnerHost<PluginSynthInfo[]>(owner, 'getTrackPlugins', [trackId]);
    const [instrument, second] = Array.isArray(plugins) ? plugins.filter((plugin) => plugin.role === 'instrument') : [];
    if (!instrument?.instrumentId || second) return null;
    const raw = instrument.type !== 'Internal' || instrument.instrumentId === 'internal:simulacrum';
    const state = await invokeOwnerHost<unknown>(owner, raw ? 'getRawPluginState' : 'getPluginState', [trackId, instrument.index]);
    return typeof state === 'string' && state.length > 0 ? { state, stateType: raw ? 'raw' : 'valuetree', instrumentId: instrument.instrumentId } : null;
  } catch {
    return null;
  }
}

/**
 * A command has changed a synth track's sound: the track's history gets the new one, and `before` first when it is the
 * first change, as the panel's own Shuffle does. Without it the panel names the sound from before the command.
 */
export async function recordSynthChange(action: string, trackId: string, before: { sound: unknown; label?: string }, label: string): Promise<void> {
  const c = await soundContext(action, trackId);
  if (!c.ok || c.ctx.family !== 'synth') return;
  const now = await synthSoundNow(c.ctx.owner, trackId);
  const read = await readCoreHistory(c.ctx);
  if (!now || !read.ok) {
    console.warn(`[${action}] the sound was changed; its history could not be ${now ? 'read' : 'written'}, so no entry was added`);
    return;
  }
  const cap = capForFamily('synth');
  const start = before.sound && read.history.entries.length === 0 ? withAppended(read.history, before.sound, before.label ?? 'Previous preset', cap) : read.history;
  const next = withAppended(start, now, label, cap);
  if (next === read.history) return;
  try {
    await writeCoreHistory(c.ctx, next);
  } catch (err: unknown) {
    console.warn(`[${action}] the sound was changed; its history entry was not saved: ${hostErrorText(err)}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------

const dslSoundHistory: CoreSoundHistoryToolHandler = async (params) => {
  const action = 'dsl_sound_history';
  const selector = String(params.track ?? '').trim();
  if (!selector) return fail(action, 'validation_failed', '`track` is required.');
  const c = await soundContext(action, selector);
  if (!c.ok) return c.fail;
  const ctx = c.ctx;
  const read = await readCoreHistory(ctx);
  if (!read.ok) return unreadable(action, ctx, read.why);
  const history = read.history;
  const entries = history.entries.map((e, index) => ({ index, label: e.label, favorite: !!e.favorite, current: index === history.cursor }));
  const nextSteps =
    history.cursor > 0
      ? [
          {
            description: 'Roll back to the previous sound',
            cli: `sas run dsl_sound_restore -p track=${ctx.trackId} -p undo=true`,
            mcp: { tool: 'dsl_sound_restore', args: { track: ctx.trackId, undo: true } },
            priority: 'primary' as const,
          },
        ]
      : [
          {
            description: 'Try a new sound',
            cli: `sas run dsl_shuffle_preset -p track=${ctx.trackId}`,
            mcp: { tool: 'dsl_shuffle_preset', args: { track: ctx.trackId } },
            priority: 'primary' as const,
          },
        ];
  return {
    success: true,
    action,
    message: entries.length === 0 ? `"${ctx.displayName}" has no sound history yet` : `"${ctx.displayName}" has ${entries.length} sound${entries.length === 1 ? '' : 's'} in history`,
    changes: { track: ctx.displayName, trackId: ctx.trackId, family: ctx.family, cursor: history.cursor, entries },
    nextSteps,
  };
};

const dslSoundRestore: CoreSoundHistoryToolHandler = async (params) => {
  const action = 'dsl_sound_restore';
  const selector = String(params.track ?? '').trim();
  if (!selector) return fail(action, 'validation_failed', '`track` is required.');
  const c = await soundContext(action, selector);
  if (!c.ok) return c.fail;
  const ctx = c.ctx;
  const read = await readCoreHistory(ctx);
  if (!read.ok) return unreadable(action, ctx, read.why);
  const history = read.history;
  if (history.entries.length === 0) {
    return fail(action, 'unsupported_value', `"${ctx.displayName}" has no sound history yet.`, { fix: 'Shuffle a preset first (dsl_shuffle_preset), then you can roll back.' });
  }
  let target: number;
  if (typeof params.index === 'number') {
    target = params.index;
    if (target < 0 || target >= history.entries.length) {
      return fail(action, 'validation_failed', `index ${target} is out of range (0..${history.entries.length - 1}).`, { fix: 'Call dsl_sound_history to see valid indices.' });
    }
  } else {
    if (history.cursor <= 0) {
      return fail(action, 'unsupported_value', `"${ctx.displayName}" is already on its earliest sound — nothing to undo.`, { fix: 'Use dsl_shuffle_preset to pick a new sound instead.' });
    }
    target = history.cursor - 1;
  }
  const entry = history.entries[target];
  if (!entry) return fail(action, 'validation_failed', `index ${target} is out of range.`);
  const changes = { track: ctx.displayName, trackId: ctx.trackId, family: ctx.family, restoredIndex: target, restoredLabel: entry.label, cursor: target };
  if (target === history.cursor && ctx.family !== 'synth') {
    return { success: true, action, message: `"${ctx.displayName}" is already on "${entry.label}"`, changes };
  }
  const applied = await applyCoreSound(ctx, entry.descriptor);
  if (typeof applied === 'string') {
    return fail(action, 'engine_unreachable', `Failed to restore "${entry.label}" on "${ctx.displayName}".`, { error: applied, fix: 'Check that the audio engine is running and retry.' });
  }
  const warnings = applied ? [applied.warning] : [];
  if (target !== history.cursor) {
    try {
      await writeCoreHistory(ctx, withCursor(history, target));
    } catch (err: unknown) {
      console.warn(`[dsl_sound_restore] the sound was restored; its history cursor was not saved: ${hostErrorText(err)}`);
    }
  }
  return {
    success: true,
    action,
    message: `Restored "${ctx.displayName}" → ${entry.label}${warnings.length > 0 ? `. Warning: ${warnings.join(' ')}` : ''}`,
    changes: warnings.length > 0 ? { ...changes, warnings } : changes,
    events: [soundChangedEvent(ctx.family, ctx.trackId, entry.label)],
    nextSteps: [
      {
        description: 'See the full sound history',
        cli: `sas run dsl_sound_history -p track=${ctx.trackId}`,
        mcp: { tool: 'dsl_sound_history', args: { track: ctx.trackId } },
        priority: 'secondary',
      },
      {
        description: 'Keep stepping back',
        cli: `sas run dsl_sound_restore -p track=${ctx.trackId} -p undo=true`,
        mcp: { tool: 'dsl_sound_restore', args: { track: ctx.trackId, undo: true } },
        priority: 'secondary',
      },
    ],
  };
};

const dslSoundFavorite: CoreSoundHistoryToolHandler = async (params) => {
  const action = 'dsl_sound_favorite';
  const selector = String(params.track ?? '').trim();
  if (!selector) return fail(action, 'validation_failed', '`track` is required.');
  if (typeof params.index !== 'number') return fail(action, 'validation_failed', '`index` (number) is required.');
  const index = params.index;
  const favorite = typeof params.favorite === 'boolean' ? params.favorite : undefined;
  const c = await soundContext(action, selector);
  if (!c.ok) return c.fail;
  const ctx = c.ctx;
  const read = await readCoreHistory(ctx);
  if (!read.ok) return unreadable(action, ctx, read.why);
  const history = read.history;
  if (index < 0 || index >= history.entries.length) {
    return fail(action, 'validation_failed', `index ${index} is out of range (0..${Math.max(0, history.entries.length - 1)}).`, {
      fix: history.entries.length === 0 ? 'This track has no sound history yet.' : 'Call dsl_sound_history to see valid indices.',
    });
  }
  const next = withFavorite(history, index, favorite);
  try {
    await writeCoreHistory(ctx, next);
  } catch (err: unknown) {
    return fail(action, 'unknown', `The favorite on "${ctx.displayName}" could not be saved: ${hostErrorText(err).replace(/\.$/, '')}.`);
  }
  const isFavorite = !!next.entries[index]?.favorite;
  return {
    success: true,
    action,
    message: `${isFavorite ? 'Favorited' : 'Unfavorited'} "${next.entries[index]?.label ?? `entry ${index}`}" on "${ctx.displayName}"`,
    changes: { track: ctx.displayName, trackId: ctx.trackId, index, favorite: isFavorite },
    nextSteps: [
      {
        description: 'See the full sound history',
        cli: `sas run dsl_sound_history -p track=${ctx.trackId}`,
        mcp: { tool: 'dsl_sound_history', args: { track: ctx.trackId } },
        priority: 'secondary',
      },
    ],
  };
};

const dslImportSound: CoreSoundHistoryToolHandler = async (params) => {
  const action = 'dsl_import_sound';
  const sourceSel = String(params.sourceSceneId ?? '').trim();
  const sourceTrackSel = String(params.sourceTrack ?? '').trim();
  const targetSel = String(params.targetTrack ?? params.track ?? '').trim();
  if (!sourceSel) return fail(action, 'validation_failed', '`sourceSceneId` is required.');
  if (!sourceTrackSel) return fail(action, 'validation_failed', '`sourceTrack` is required.');
  if (!targetSel) return fail(action, 'validation_failed', '`targetTrack` is required.');
  const c = await soundContext(action, targetSel);
  if (!c.ok) return c.fail;
  const target = c.ctx;

  const sceneGate = await findSceneBySelector(sourceSel, action);
  if (!sceneGate.ok) return sceneGate.errorResult;
  const scene = findCoreScene(c.doc.project, sceneGate.sceneId)?.scene;
  if (!scene) return fail(action, 'scene_not_found', `Scene '${sourceSel}' was not found.`);

  // The source scene's panel tracks (the legacy read the generator `tracks` rows of that scene).
  const owned = scene.tracks.map((t) => ({ track: t, owner: coreTrackOwner(t) })).filter((x): x is { track: typeof x.track; owner: string } => x.owner !== null);
  if (owned.length === 0) {
    return fail(action, 'track_not_found', 'The source scene has no synth/drum/instrument tracks to copy a sound from.', { fix: 'Pick a source scene that has a generator track.' });
  }
  let source = owned.find((x) => x.track.id === sourceTrackSel);
  if (!source) {
    const candidates: TrackCandidate[] = owned.map((x) => ({ id: x.track.id, name: x.track.name, role: x.track.role }));
    const result = resolveTrack({ selector: sourceTrackSel }, candidates);
    if (result.status === 'resolved' && result.match) source = owned.find((x) => x.track.id === result.match?.id);
    else if (result.status === 'ambiguous' && result.candidates) {
      const options = result.candidates.map((cand) => ({
        label: cand.candidate.role ? `${cand.candidate.name} (${cand.candidate.role})` : cand.candidate.name,
        detail: `id: ${cand.candidate.id}`,
        cli: `sas run ${action} -p sourceSceneId=${scene.id} -p sourceTrack=${cand.candidate.id}`,
        mcp: { tool: action, args: { sourceSceneId: scene.id, sourceTrack: cand.candidate.id } },
      }));
      return fail(action, 'clarification_needed', `'${sourceTrackSel}' matches ${result.candidates.length} tracks in the source scene.`, {
        fix: 'Pick one of the offered options.',
        clarification: { question: 'Which source track did you mean?', options },
      });
    }
  }
  if (!source) {
    const names = owned.map((x) => x.track.name).join(', ');
    return fail(action, 'track_not_found', `Track '${sourceTrackSel}' was not found in the source scene.`, { fix: `Available: ${names}.` });
  }
  const sourceName = source.track.name;
  const sourceFamily = familyFromPluginId(source.owner);
  if (!sourceFamily) {
    return fail(action, 'unsupported_value', `"${sourceName}" is not a synth/drum/instrument track.`, { fix: 'Pick a generator track (synth/drum/instrument) as the source.' });
  }
  if (sourceFamily !== target.family) {
    return fail(action, 'unsupported_value', `Cannot copy a ${sourceFamily} sound onto a ${target.family} track.`, {
      fix: `Pick a ${target.family} track as the source, or a ${sourceFamily} track as the target.`,
    });
  }

  let snapshot: TrackSoundSnapshot | null = null;
  try {
    snapshot = await invokeOwnerHost<TrackSoundSnapshot | null>(source.owner, 'getTrackSound', [source.track.id]);
  } catch (err: unknown) {
    return fail(action, 'unknown', `The sound of "${sourceName}" could not be read: ${hostErrorText(err).replace(/\.$/, '')}.`);
  }
  if (!snapshot) {
    return fail(action, 'unsupported_value', `"${sourceName}" has no sound to copy.`, { fix: 'The source track has no saved preset/sample. Shuffle or generate it first, then retry.' });
  }
  const { descriptor, label } = snapshotToEntry(snapshot);

  const applied = await applyCoreSound(target, descriptor);
  if (typeof applied === 'string') {
    return fail(action, 'engine_unreachable', `Failed to apply "${label}" to "${target.displayName}".`, { error: applied, fix: 'Check that the audio engine is running and retry.' });
  }
  const warnings = applied ? [applied.warning] : [];
  await recordApplied(action, target, descriptor, label);

  return {
    success: true,
    action,
    message: `Copied "${label}" from "${sourceName}" onto "${target.displayName}"${warnings.length > 0 ? `. Warning: ${warnings.join(' ')}` : ''}`,
    changes: { targetTrack: target.displayName, targetTrackId: target.trackId, family: target.family, label, ...(warnings.length > 0 ? { warnings } : {}) },
    events: [soundChangedEvent(target.family, target.trackId, label)],
    nextSteps: [
      {
        description: 'Try a different sound if this is not the one',
        cli: `sas run dsl_shuffle_preset -p track=${target.trackId}`,
        mcp: { tool: 'dsl_shuffle_preset', args: { track: target.trackId } },
        priority: 'secondary',
      },
      {
        description: "See the target's sound history",
        cli: `sas run dsl_sound_history -p track=${target.trackId}`,
        mcp: { tool: 'dsl_sound_history', args: { track: target.trackId } },
        priority: 'secondary',
      },
    ],
  };
};

// ---------------------------------------------------------------------------------------------------------------
// Saved sounds: the panel's own presets (plugin-preset-service.ts), one per name, on this computer, for every project.

/** The category of the presets that hold a track's sound; a panel may keep presets of its own beside them. */
const SAVED_SOUNDS = 'Sounds';

/** What such a preset holds: the descriptor the track's history keeps, so both are applied the same way. */
interface SavedSound {
  name: string;
  id: string;
  descriptor: unknown;
  /** The instrument a synth sound belongs to, when it is not the panel's usual one. */
  instrument?: string;
}

type SavedSoundsFor = { ok: true; ctx: CoreSoundContext; name: string; sounds: SavedSound[] } | { ok: false; fail: OperationResult };

/** The track, the `name` asked for (when the tool needs one) and the saved sounds of the track's panel. */
async function savedSoundsFor(action: string, params: Record<string, unknown>, needsName: boolean): Promise<SavedSoundsFor> {
  const selector = String(params.track ?? '').trim();
  const name = String(params.name ?? '').trim();
  if (!selector) return { ok: false, fail: fail(action, 'validation_failed', '`track` is required.') };
  if (needsName && !name) return { ok: false, fail: fail(action, 'validation_failed', '`name` is required.') };
  const c = await soundContext(action, selector);
  if (!c.ok) return c;
  try {
    const presets = await invokeOwnerHost<PluginPresetInfo[]>(c.ctx.owner, 'getPluginPresets', [SAVED_SOUNDS]);
    const sounds = presets.flatMap(({ id, name: n, data }) => data.descriptor === undefined || data.descriptor === null
      ? []
      : [{ id, name: n, descriptor: data.descriptor, ...(typeof data.instrument === 'string' ? { instrument: data.instrument } : {}) }]);
    return { ok: true, ctx: c.ctx, name, sounds };
  } catch (err: unknown) {
    return { ok: false, fail: fail(action, 'unknown', hostErrorText(err)) };
  }
}

function noSuchSound(action: string, name: string, sounds: SavedSound[]): OperationResult {
  return fail(action, 'validation_failed', `There is no saved sound "${name}" for this track's panel.`, {
    fix: sounds.length === 0 ? 'Nothing is saved yet: save one with dsl_saved_sound_save.' : `Saved: ${sounds.map((s) => s.name).join(', ')}.`,
  });
}

const dslSavedSoundList: CoreSoundHistoryToolHandler = async (params) => {
  const action = 'dsl_saved_sound_list';
  const s = await savedSoundsFor(action, params, false);
  if (!s.ok) return s.fail;
  return {
    success: true,
    action,
    message: s.sounds.length === 0 ? `No sounds are saved for the panel of "${s.ctx.displayName}" yet` : `${s.sounds.length} saved sound${s.sounds.length === 1 ? '' : 's'} for the panel of "${s.ctx.displayName}"`,
    changes: { track: s.ctx.displayName, trackId: s.ctx.trackId, family: s.ctx.family, sounds: s.sounds.map(({ name, instrument }) => ({ name, ...(instrument ? { instrument } : {}) })) },
  };
};

const dslSavedSoundSave: CoreSoundHistoryToolHandler = async (params) => {
  const action = 'dsl_saved_sound_save';
  const s = await savedSoundsFor(action, params, true);
  if (!s.ok) return s.fail;
  const { ctx, name } = s;
  const replaced = s.sounds.some((p) => p.name === name);
  if (replaced && params.replace !== true) {
    return fail(action, 'validation_failed', `A sound named "${name}" is already saved; nothing was changed.`, { fix: 'Pick another name, or pass replace=true to replace it.' });
  }
  try {
    const snapshot = await invokeOwnerHost<TrackSoundSnapshot | null>(ctx.owner, 'getTrackSound', [ctx.trackId]);
    if (!snapshot) return fail(action, 'unsupported_value', `"${ctx.displayName}" has no sound to save.`, { fix: 'Shuffle or pick a sound for it first, then retry.' });
    const instrument = snapshot.kind === 'preset' ? snapshot.instrument?.name : undefined;
    await invokeOwnerHost<PluginPresetInfo>(ctx.owner, 'savePluginPreset', [
      { name, category: SAVED_SOUNDS, data: { descriptor: snapshotToEntry(snapshot).descriptor, ...(instrument ? { instrument } : {}) } },
    ]);
  } catch (err: unknown) {
    return fail(action, 'unknown', `The sound of "${ctx.displayName}" was not saved: ${hostErrorText(err)}`);
  }
  return {
    success: true,
    action,
    message: `${replaced ? 'Replaced' : 'Saved'} the sound "${name}" from "${ctx.displayName}"`,
    changes: { track: ctx.displayName, trackId: ctx.trackId, family: ctx.family, name, replaced },
    nextSteps: [
      {
        description: 'Put it on another track of this panel, in any project',
        cli: `sas run dsl_saved_sound_apply -p track=<track> -p name=${JSON.stringify(name)}`,
        mcp: { tool: 'dsl_saved_sound_apply', args: { track: '<track>', name } },
        priority: 'secondary',
      },
    ],
  };
};

const dslSavedSoundApply: CoreSoundHistoryToolHandler = async (params) => {
  const action = 'dsl_saved_sound_apply';
  const s = await savedSoundsFor(action, params, true);
  if (!s.ok) return s.fail;
  const { ctx, name } = s;
  const sound = s.sounds.find((p) => p.name === name);
  if (!sound) return noSuchSound(action, name, s.sounds);
  const applied = await applyCoreSound(ctx, sound.descriptor);
  if (typeof applied === 'string') {
    return fail(action, 'unsupported_value', `"${name}" was not put on "${ctx.displayName}": ${applied}`, {
      ...(sound.instrument ? { fix: `This sound belongs to ${sound.instrument}: use a track that plays it.` } : {}),
    });
  }
  await recordApplied(action, ctx, sound.descriptor, name);
  const warnings = applied ? [applied.warning] : [];
  return {
    success: true,
    action,
    message: `"${ctx.displayName}" now has the saved sound "${name}"${warnings.length > 0 ? `. Warning: ${warnings.join(' ')}` : ''}`,
    changes: { track: ctx.displayName, trackId: ctx.trackId, family: ctx.family, name, ...(warnings.length > 0 ? { warnings } : {}) },
    events: [soundChangedEvent(ctx.family, ctx.trackId, name)],
    nextSteps: [
      {
        description: 'Go back to the sound before',
        cli: `sas run dsl_sound_restore -p track=${ctx.trackId} -p undo=true`,
        mcp: { tool: 'dsl_sound_restore', args: { track: ctx.trackId, undo: true } },
        priority: 'secondary',
      },
    ],
  };
};

const dslSavedSoundRename: CoreSoundHistoryToolHandler = async (params) => {
  const action = 'dsl_saved_sound_rename';
  const newName = String(params.newName ?? '').trim();
  if (!newName) return fail(action, 'validation_failed', '`newName` is required.');
  const s = await savedSoundsFor(action, params, true);
  if (!s.ok) return s.fail;
  const sound = s.sounds.find((p) => p.name === s.name);
  if (!sound) return noSuchSound(action, s.name, s.sounds);
  if (newName !== s.name && s.sounds.some((p) => p.name === newName)) {
    return fail(action, 'validation_failed', `A sound named "${newName}" is already saved; nothing was changed.`, { fix: 'Pick another name.' });
  }
  try {
    await invokeOwnerHost<PluginPresetInfo>(s.ctx.owner, 'renamePluginPreset', [sound.id, newName]);
  } catch (err: unknown) {
    return fail(action, 'unknown', `"${s.name}" was not renamed: ${hostErrorText(err)}`);
  }
  return {
    success: true,
    action,
    message: `The saved sound "${s.name}" is now "${newName}"`,
    changes: { name: newName, previousName: s.name, family: s.ctx.family },
  };
};

const dslSavedSoundDelete: CoreSoundHistoryToolHandler = async (params) => {
  const action = 'dsl_saved_sound_delete';
  const s = await savedSoundsFor(action, params, true);
  if (!s.ok) return s.fail;
  const sound = s.sounds.find((p) => p.name === s.name);
  if (!sound) return noSuchSound(action, s.name, s.sounds);
  try {
    await invokeOwnerHost<void>(s.ctx.owner, 'deletePluginPreset', [sound.id]);
  } catch (err: unknown) {
    return fail(action, 'unknown', hostErrorText(err));
  }
  return {
    success: true,
    action,
    message: `Deleted the saved sound "${s.name}". Tracks that use it keep their sound`,
    changes: { name: s.name, family: s.ctx.family },
  };
};

/** S-657's core handlers (spread into CORE_TOOL_HANDLERS). */
export const CORE_SOUND_HISTORY_TOOL_HANDLERS: Readonly<Record<string, CoreSoundHistoryToolHandler>> = {
  dsl_sound_history: dslSoundHistory,
  dsl_sound_restore: dslSoundRestore,
  dsl_sound_favorite: dslSoundFavorite,
  dsl_import_sound: dslImportSound,
  dsl_saved_sound_list: dslSavedSoundList,
  dsl_saved_sound_save: dslSavedSoundSave,
  dsl_saved_sound_apply: dslSavedSoundApply,
  dsl_saved_sound_rename: dslSavedSoundRename,
  dsl_saved_sound_delete: dslSavedSoundDelete,
};
