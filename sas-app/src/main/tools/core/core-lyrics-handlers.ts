/**
 * S-502 (L5 slice S7; ADR 0006 D28; doc 12 §8.1): the song lyric tools on a project of the engine core.
 * `CORE_TOOL_HANDLERS` (core-tool-handlers.ts) takes these; the registry runs them instead of the legacy handlers
 * when a core project is open (tool-core-classification.ts routes them).
 *
 *   - The arrangement and its song order come from the core (`arrangement.getDoc`, core-arrangement-doc.ts) with the
 *     catalog the core itself uses; the document is S6's arrangement-scope side file (core-song-lyrics.ts:
 *     `pluginData` `sas:lyrics` / `song`).
 *   - The rules are the legacy tools' exactly: the SDK's `applySongLyricsPatch` / `applySongDescription`, the chorus
 *     rule for host writers, the plugin ownership check before the rules (a plugin's track is one whose
 *     `meta['app.owner']` is its id, S5's ownership on core projects), `no_change` for a write that changes nothing.
 *   - A write is a side write: not undoable, answered at acceptance, sent with the read's `ifSha` (a concurrent writer
 *     is refused `SIDE_CONFLICT`, never overwritten: the handler re-reads and re-plans, bounded), and durable at
 *     `event.sideFileChanged {committed: true}`: the write waits (bounded) for that and says which it got.
 *   - S-639 B7: `lyrics_pin_takes` plans the legacy pins (`planSongLyricsTakePins`) over the core arrangement and the
 *     core catalog (`coreSceneCatalog`, which carries the typed alt-group pair as the core's `catalog_of` does since
 *     S-674 part A), and applies them as ONE `arrangement.applyOps` edit batch (the S-636 edit store: one undo step,
 *     labelled as the legacy one). S-733: the core rotates the scene loop's groups (part B), so the reply no longer
 *     carries the S-639 `rotation: 'not_played'` note.
 *
 * Envelopes keep the legacy tools' shapes.
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { RemediationCategory } from '../../../shared/types/tool-result';
import type { SongLyrics, SongLyricsSectionPatch, SongLyricsWriteFailure } from '../../../shared/types/song-lyrics.types';
import { applySongDescription, applySongLyricsPatch } from '@signalsandsorcery/plugin-sdk/song-lyrics';
import { chorusRepeatPatches, type RepeatPatch } from '../../../shared/song-lyrics/chorus-rule';
import { mkRemediation } from '../../services/next-steps-engine';
import { findInstanceBySelector } from '../lib/prerequisites';
import {
  CORE_ARRANGEMENT_ABSENCE_WORDS,
  coreProjectArrangementId,
  readCoreArrangement,
  type CoreArrangementRead,
} from '../../services/core-arrangement-doc';
import { readCoreSongLyrics, writeCoreSongLyrics } from '../../services/core-song-lyrics';
import { awaitDurable, sideFateNote } from '../../services/core-app-data';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { findCoreTrack } from '../../services/core-document';
import { coreTrackOwner } from '../../services/core-host-methods';
import {
  currentSongLyricsPluginWriter,
  songLyricsChangedEvent,
  songLyricsView,
  songWriterTools,
  type SongLyricsTarget,
} from '../../services/arranger/song-lyrics-service';
import { patchOfParams } from '../lyrics-tools';
import { planSongLyricsTakePins, SONG_LYRICS_TAKES_LABEL } from '../../services/arranger/song-lyrics-service';
import { openCoreArrangementStore } from '../../services/core-arrangement-store';
import { makeDomainEvent } from '../../../shared/types/domain-events';

export type CoreLyricsToolHandler = (params: Record<string, unknown>) => Promise<OperationResult>;

/** How long a lyric write waits for the core to say it is durable (an autosave is about 2 s). */
export const LYRICS_DURABLE_WAIT_MS = 5_000;
/** How many times a write re-reads and re-plans after `SIDE_CONFLICT` (another writer moved the document). */
export const LYRICS_CONFLICT_RETRIES = 2;

const GET_STEP = { description: "Read the song's lyrics", cli: 'sas run lyrics_get', mcp: { tool: 'lyrics_get', args: {} } };

type Failure = { ok: false; reason: SongLyricsWriteFailure; detail: string };

function refusal(action: string, failure: Failure): OperationResult {
  const category: RemediationCategory = failure.reason === 'no-arrangement' ? 'unsupported_value' : 'validation_failed';
  const remediation = mkRemediation(category, { reason: failure.detail, cli: GET_STEP.cli, mcp: GET_STEP.mcp });
  return { success: false, action, message: failure.detail, error: failure.reason, remediation, changes: { reason: failure.reason } };
}

function noChange(action: string, arrangementId: string): OperationResult {
  const remediation = mkRemediation('unsupported_value', { reason: 'Nothing changed: the document already says that.', cli: GET_STEP.cli, mcp: GET_STEP.mcp });
  return { success: false, action, message: remediation.reason, error: 'no_change', remediation, changes: { arrangementId } };
}

function engineRefusal(action: string, error: string, errorCode: string, retryable: boolean): OperationResult {
  return {
    success: false,
    action,
    message: error,
    error: errorCode === 'NO_PROJECT' ? 'project_not_loaded' : 'engine_error',
    changes: { coreErrorCode: errorCode },
    remediation: mkRemediation(errorCode === 'NO_PROJECT' ? 'no_project_bound' : 'engine_unreachable', { reason: error, retryable }),
  };
}

/** The read as the legacy service's target (the pure view functions take it). */
function targetOf(projectId: string, a: CoreArrangementRead): SongLyricsTarget {
  return { projectId, arrangementId: a.arrangementId, arrangement: a.doc, catalog: a.catalog, summary: a.summary, placements: a.placements };
}

type Loaded = { ok: true; projectId: string; read: CoreArrangementRead; target: SongLyricsTarget; doc: SongLyrics | null; sha: string | null } | { ok: false; result: OperationResult };

async function load(action: string): Promise<Loaded> {
  const active = activeCoreDocument();
  if (!active) return { ok: false, result: engineRefusal(action, 'The project document is not loaded yet.', 'NO_PROJECT', true) };
  const a = await readCoreArrangement();
  if (!a.ok) {
    if (a.absence === 'no-project') return { ok: false, result: engineRefusal(action, a.error, 'NO_PROJECT', true) };
    if (a.absence === 'unreadable') return { ok: false, result: engineRefusal(action, a.error, a.errorCode, true) };
    return { ok: false, result: refusal(action, { ok: false, reason: 'no-arrangement', detail: CORE_ARRANGEMENT_ABSENCE_WORDS[a.absence] }) };
  }
  const l = await readCoreSongLyrics(a.data.arrangementId);
  if (!l.ok) return { ok: false, result: engineRefusal(action, `The song lyrics could not be read: ${l.error}`, l.errorCode, l.retryable === true) };
  return { ok: true, projectId: active.state.id, read: a.data, target: targetOf(active.state.id, a.data), doc: l.data.doc, sha: l.data.sha };
}

/** The panel that owns a core track (`app.owner`); undefined when the document has no such track. */
function coreOwnerOf(trackId: string): string | null | undefined {
  const doc = activeCoreDocument()?.doc;
  const place = doc ? findCoreTrack(doc.project, trackId) : null;
  return place ? coreTrackOwner(place.track) : undefined;
}

/** The legacy ownership rule (song-lyrics-service.ts `songLyricsOwnershipFailure`, removed in S-591C) over core tracks. */
export function coreLyricsOwnershipFailure(
  pluginId: string,
  doc: SongLyrics | null,
  instanceId: string,
  patch: SongLyricsSectionPatch,
  ownerOf: (trackId: string) => string | null | undefined = coreOwnerOf
): Failure | null {
  const current = doc?.sections[instanceId]?.voiceTrackDbId;
  if (current) {
    const owner = ownerOf(current);
    if (owner !== undefined && owner !== pluginId) return { ok: false, reason: 'not-owned', detail: `Section "${instanceId}" is sung by another plugin's track` };
  }
  const claim = patch !== null && typeof patch === 'object' ? patch.voiceTrackDbId : undefined;
  if (typeof claim === 'string' && ownerOf(claim) !== pluginId) {
    return { ok: false, reason: 'not-owned', detail: `Track "${claim}" is not owned by plugin "${pluginId}"` };
  }
  return null;
}

interface Planned {
  doc: SongLyrics;
  changed: boolean;
  instanceIds: string[];
  description?: boolean;
  repeats: RepeatPatch[];
}

/** One section's write planned on `before` (the legacy `writeSectionLyrics` without the DB). */
function planSection(before: SongLyrics | null, t: SongLyricsTarget, instanceId: string, patch: SongLyricsSectionPatch, chorusRule: boolean, now: number): Planned | Failure {
  const ctx = { arrangementId: t.arrangementId, placements: t.placements, now };
  const r = applySongLyricsPatch(before, ctx, instanceId, patch);
  if (!r.ok) return { ok: false, reason: r.reason, detail: r.detail };
  let doc = r.doc;
  let changed = r.changed;
  const ids = [...(r.change.instanceIds ?? [])];
  const repeats: RepeatPatch[] = [];
  if (chorusRule && patch !== null && typeof patch === 'object' && typeof patch.role === 'string') {
    for (const link of chorusRepeatPatches(t.placements, doc, [instanceId])) {
      const linked = applySongLyricsPatch(doc, ctx, link.instanceId, { sameAs: link.sameAs });
      if (!linked.ok || !linked.changed) continue;
      doc = linked.doc;
      changed = true;
      for (const id of linked.change.instanceIds ?? []) if (!ids.includes(id)) ids.push(id);
      repeats.push(link);
    }
  }
  return { doc, changed, instanceIds: ids, repeats };
}

function isFailure(v: Planned | Failure): v is Failure {
  return (v as Failure).ok === false;
}

/** Plan, write with `ifSha`, re-read and re-plan on SIDE_CONFLICT (bounded). */
async function writePlanned(
  action: string,
  first: Extract<Loaded, { ok: true }>,
  plan: (before: SongLyrics | null, t: SongLyricsTarget) => Planned | Failure
): Promise<{ ok: true; loaded: Extract<Loaded, { ok: true }>; planned: Planned; durable: string | null } | { ok: false; result: OperationResult }> {
  let loaded = first;
  for (let attempt = 0; ; attempt++) {
    const planned = plan(loaded.doc, loaded.target);
    if (isFailure(planned)) return { ok: false, result: refusal(action, planned) };
    if (!planned.changed) return { ok: true, loaded, planned, durable: null };
    // r2 (S6): pinned to the project and the arrangement the plan was made on, with no await before the write (the
    // core's `pluginData.put` does not check that the scope exists, so a stale write would leave an orphan file).
    const pinned = pinFailure(action, loaded);
    if (pinned) return { ok: false, result: pinned };
    const w = await writeCoreSongLyrics(loaded.read.arrangementId, planned.doc, loaded.sha);
    if (w.ok) {
      const fate = await awaitDurable(w.data.durable, LYRICS_DURABLE_WAIT_MS);
      return { ok: true, loaded, planned, durable: sideFateNote(fate) };
    }
    if (w.errorCode !== 'SIDE_CONFLICT' || attempt >= LYRICS_CONFLICT_RETRIES) {
      return { ok: false, result: engineRefusal(action, `The song lyrics were not written: ${w.error}`, w.errorCode, w.retryable === true) };
    }
    const again = await load(action);
    if (!again.ok) return again;
    loaded = again;
  }
}

/** r2 (S6): the refusal of a write whose project or arrangement is no longer the one it was planned on, or null. */
function pinFailure(action: string, loaded: Extract<Loaded, { ok: true }>): OperationResult | null {
  if (activeCoreDocument()?.state.id !== loaded.projectId) {
    return engineRefusal(action, 'The project changed while the write waited; nothing was written', 'PROJECT_CHANGED_WHILE_WAITING', false);
  }
  const which = coreProjectArrangementId();
  if (!which.ok || which.arrangementId !== loaded.read.arrangementId) {
    return refusal(action, { ok: false, reason: 'no-arrangement', detail: 'The arrangement is gone; nothing was written' });
  }
  const writer = currentSongLyricsPluginWriter();
  if (writer && writer.projectId !== null && writer.projectId !== loaded.projectId) {
    return engineRefusal(action, 'The project changed while the write waited; nothing was written', 'PROJECT_CHANGED_WHILE_WAITING', false);
  }
  return null;
}

async function registeredToolNames(): Promise<string[]> {
  try {
    const { ToolRegistry } = await import('../../services/tool-registry');
    return ToolRegistry.getInstance().listTools({ includeDeferred: true }).map((t) => t.name);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------------------------------------------

const lyricsGet: CoreLyricsToolHandler = async () => {
  const action = 'lyrics_get';
  const l = await load(action);
  if (!l.ok) return l.result;
  const view = songLyricsView(l.target, l.doc, songWriterTools(await registeredToolNames()));
  const written = view.sections.filter((s) => s.status !== 'empty').length;
  return {
    success: true,
    action,
    message: `${view.sections.length} section${view.sections.length === 1 ? '' : 's'} in song order, ${written} with words.`,
    changes: { ...view },
  };
};

const lyricsSetSection: CoreLyricsToolHandler = async (params) => {
  const action = 'lyrics_set_section';
  const writer = currentSongLyricsPluginWriter();
  const l = await load(action);
  if (!l.ok) return l.result;
  if (writer && writer.projectId !== null && writer.projectId !== l.projectId) {
    return engineRefusal(action, 'The project changed while the write waited; nothing was written', 'PROJECT_CHANGED_WHILE_WAITING', false);
  }
  let instanceId: string | undefined = typeof params.instanceId === 'string' && params.instanceId ? params.instanceId : undefined;
  if (!instanceId && typeof params.index === 'number') instanceId = l.target.placements[params.index]?.instanceId;
  if (!instanceId && typeof params.instance === 'string' && params.instance.trim()) {
    const found = findInstanceBySelector(
      params.instance.trim(),
      action,
      l.target.summary.instances.map((i) => ({ id: i.instanceId, label: i.label, sceneName: i.sceneName, index: i.index }))
    );
    if (!found.ok) return found.errorResult;
    instanceId = found.instanceId;
  }
  if (!instanceId) {
    const remediation = mkRemediation('unsupported_value', { reason: 'Name the section: instanceId, index or instance (e.g. "Verse (2)").', cli: GET_STEP.cli, mcp: GET_STEP.mcp });
    return { success: false, action, message: remediation.reason, error: 'missing_instance', remediation };
  }
  const id = instanceId;
  const patch = patchOfParams(params);
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) return refusal(action, { ok: false, reason: 'invalid-patch', detail: 'The patch must be an object' });
  const sectionPatch = patch as SongLyricsSectionPatch;
  const now = Date.now();
  const w = await writePlanned(action, l, (before, t) => {
    if (writer) {
      const denied = coreLyricsOwnershipFailure(writer.pluginId, before, id, sectionPatch);
      if (denied) return denied;
    }
    return planSection(before, t, id, sectionPatch, !writer && params.vary !== true, now);
  });
  if (!w.ok) return w.result;
  if (!w.planned.changed) return noChange(action, w.loaded.read.arrangementId);
  const ids = w.planned.instanceIds.length > 0 ? w.planned.instanceIds : [id];
  const change = { instanceIds: ids, ...(writer ? { byPluginId: writer.pluginId } : {}) };
  const view = songLyricsView(w.loaded.target, w.planned.doc, []);
  return {
    success: true,
    action,
    message: `Wrote ${ids.length === 1 ? 'the section' : `${ids.length} sections`}${w.planned.repeats.length > 0 ? ` (${w.planned.repeats.length} repeat${w.planned.repeats.length === 1 ? '' : 's'} linked)` : ''}.${w.durable ? ` ${w.durable}` : ''}`,
    events: [songLyricsChangedEvent(w.loaded.projectId, w.loaded.read.arrangementId, change, 'write')],
    changes: {
      arrangementId: w.loaded.read.arrangementId,
      instanceId: id,
      instanceIds: ids,
      repeats: w.planned.repeats,
      sections: view.sections.filter((s) => ids.includes(s.instanceId)),
    },
  };
};

const lyricsSetDescription: CoreLyricsToolHandler = async (params) => {
  const action = 'lyrics_set_description';
  const writer = currentSongLyricsPluginWriter();
  const description = params.description;
  if (typeof description !== 'string') return refusal(action, { ok: false, reason: 'invalid-patch', detail: 'The description must be a string' });
  const l = await load(action);
  if (!l.ok) return l.result;
  if (writer && writer.projectId !== null && writer.projectId !== l.projectId) {
    return engineRefusal(action, 'The project changed while the write waited; nothing was written', 'PROJECT_CHANGED_WHILE_WAITING', false);
  }
  const now = Date.now();
  const w = await writePlanned(action, l, (before, t) => {
    const r = applySongDescription(before, { arrangementId: t.arrangementId, now }, description);
    if (!r.ok) return { ok: false, reason: r.reason, detail: r.detail };
    return { doc: r.doc, changed: r.changed, instanceIds: [], description: true, repeats: [] };
  });
  if (!w.ok) return w.result;
  if (!w.planned.changed) return noChange(action, w.loaded.read.arrangementId);
  const change = { description: true, ...(writer ? { byPluginId: writer.pluginId } : {}) };
  return {
    success: true,
    action,
    message: `${w.planned.doc.description ? 'The song has its description.' : "The song's description is cleared."}${w.durable ? ` ${w.durable}` : ''}`,
    events: [songLyricsChangedEvent(w.loaded.projectId, w.loaded.read.arrangementId, change, 'write')],
    changes: { arrangementId: w.loaded.read.arrangementId, description: w.planned.doc.description },
  };
};

/**
 * S-639 B7: the legacy `lyrics_pin_takes` (lyrics-tools.ts) on the core arrangement, with the same envelopes: every
 * section whose take is known is pinned to it in ONE undoable batch; `no_change` when there is nothing to pin.
 */
const lyricsPinTakes: CoreLyricsToolHandler = async () => {
  const action = 'lyrics_pin_takes';
  const open = await openCoreArrangementStore(action);
  if (!open.ok) return open.result;
  const arrangement = open.store.load();
  const doc = activeCoreDocument()?.doc;
  if (!arrangement || !doc || activeCoreDocument()?.state.id !== open.projectId) {
    return refusal(action, { ok: false, reason: 'no-arrangement', detail: CORE_ARRANGEMENT_ABSENCE_WORDS.none });
  }
  const l = await readCoreSongLyrics(open.arrangementId);
  if (!l.ok) return engineRefusal(action, `The song lyrics could not be read: ${l.error}`, l.errorCode, l.retryable === true);
  const arrangementId = open.arrangementId;
  const plan = planSongLyricsTakePins(l.data.doc, arrangement, open.store.catalog());
  const changes = { arrangementId, pins: plan.pins, skipped: plan.skipped };
  if (plan.ops.length === 0) {
    const reason =
      plan.pins.length > 0
        ? 'Every section with a take is already pinned to it.'
        : 'No section has a take yet: render the vocals (Sing in each vocal scene) first.';
    const remediation = mkRemediation('unsupported_value', { reason, cli: GET_STEP.cli, mcp: GET_STEP.mcp });
    return { success: false, action, message: reason, error: 'no_change', remediation, changes: { ...changes, applied: 0 } };
  }
  const r = await open.store.apply(action, plan.ops, SONG_LYRICS_TAKES_LABEL);
  if (!r.ok) return r.refused;
  const applied = r.result.applied.length;
  if (applied === 0) {
    const reason = `No change: ${r.result.dropped.map((d) => d.reason).join('; ') || 'nothing applied'}.`;
    return { success: false, action, message: reason, error: 'no_change', remediation: mkRemediation('unsupported_value', { reason }), changes: { ...changes, applied } };
  }
  return {
    success: true,
    action,
    message: `Pinned ${applied} section${applied === 1 ? '' : 's'} to ${applied === 1 ? 'its take' : 'their takes'}.`,
    events: [makeDomainEvent('arrangement:edited', { projectId: open.projectId, arrangementId, label: SONG_LYRICS_TAKES_LABEL })],
    changes: { ...changes, applied, dropped: r.result.dropped.map((d) => ({ op: d.op.op, reason: d.reason })) },
    nextSteps: [GET_STEP],
  };
};

export const CORE_LYRICS_TOOL_HANDLERS: Readonly<Record<string, CoreLyricsToolHandler>> = {
  lyrics_get: lyricsGet,
  lyrics_set_section: lyricsSetSection,
  lyrics_set_description: lyricsSetDescription,
  lyrics_pin_takes: lyricsPinTakes,
};
