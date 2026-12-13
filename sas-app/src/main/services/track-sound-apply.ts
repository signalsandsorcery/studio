
import { getPluginIndexSafe, getInstrumentPluginIndexSafe } from '../../audio-engine/plugin-utils';
import type { EngineClient } from '../../audio-engine/engine-client';
import type { InstrumentZone } from '../../shared/types/plugin-sdk.types';
import { PluginDataService } from './plugin-data-service';
import { scheduleProjectSave } from './debounced-project-save';
import type { SoundFamily } from '../tools/lib/track-sound-context';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

export interface ApplySoundContext {
  projectId: string;
  /** tracks.id — used for scene-data keys and the preset_state write. */
  dbId: string;
  /** DB scene UUID — the scope_id for the drum samplePath scene-data write. */
  sceneId: string;
  /** Owning plugin id — namespaces the drum samplePath scene-data write. */
  pluginId: string;
  /** Human label (preset / sample / instrument name); stamped into preset_state for synths. */
  label: string;
}

/**
 * Typed failure codes (additive; most failures carry only `error`).
 *   - 'chain_unreadable': the track's plugin chain could not be read, so
 *     nothing was loaded (S-037 / S-039: an unread chain is never "empty").
 */
export type ApplyErrorCode = 'chain_unreadable';

export type ApplyResult = { ok: true } | { ok: false; error: string; code?: ApplyErrorCode };

/**
 * Find an existing built-in Sampler on the track, or load one at the head of
 * the chain. S-037: only a SUCCESSFUL read that lists no Sampler may load one.
 * A failed (or timed-out) read is an error: it used to read as "absent" and
 * stacked a second Sampler on the track.
 */
async function ensureSampler(
  engine: EngineClient,
  engineTrackId: string,
): Promise<{ ok: true; index: number } | { ok: false; error: string; code?: ApplyErrorCode }> {
  const search = await getPluginIndexSafe(engine, engineTrackId, 'Sampler');
  if (search.found) return { ok: true, index: search.pluginIndex };
  if (search.readFailed) {
    return {
      ok: false,
      code: 'chain_unreadable',
      error: `${search.error ?? 'Could not read the plugin chain'}; not creating a Sampler on an unknown chain`,
    };
  }
  const load = await engine.loadBuiltInPlugin(engineTrackId, 'sampler', 0);
  if (!load.ok || !load.data) {
    return { ok: false, error: `Failed to load sampler: ${load.error ?? 'unknown'}` };
  }
  return { ok: true, index: load.data.index };
}

/**
 * Resolve the DB-recorded instrument plugin id for a track, if any. Returns
 * null for default Surge XT tracks (which leave the column NULL) and for the
 * sampler markers (those are not loadable engine plugin ids).
 */
function readInstrumentPluginId(_dbId: string): string | null {
  try {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('track-sound-apply: the music DB rows');
  } catch {
    return null;
  }
}

async function applySynth(
  engine: EngineClient,
  engineTrackId: string,
  descriptor: unknown,
  ctx: ApplySoundContext,
): Promise<ApplyResult> {
  const d = descriptor as { state?: unknown; stateType?: unknown } | null;
  const state = d?.state;
  if (typeof state !== 'string' || state.length === 0) {
    return { ok: false, error: 'Synth sound descriptor is missing a `state` blob.' };
  }
  // Two serializations share this path: Surge XT presets are ValueTree-wrapped
  // (setPluginState); third-party instrument patches are the plugin's own raw
  // getStateInformation format (setRawPluginState). The descriptor carries the
  // discriminator so we restore through the matching setter. Absent ⇒ valuetree
  // (legacy entries — all Surge).
  const stateType: 'raw' | 'valuetree' = d?.stateType === 'raw' ? 'raw' : 'valuetree';

  // Target the track's ACTUAL instrument (Surge XT, u-he Diva, …), not a
  // hardcoded Surge XT. Hardcoding silently no-opped — or loaded a second
  // Surge XT — on third-party-instrument tracks, so applying a preset from
  // history did nothing for them.
  let search = await getInstrumentPluginIndexSafe(engine, engineTrackId);
  if (!search.found && search.readFailed) {
    // S-039 (the synth twin of D-025's Sampler rule): a FAILED or timed-out
    // read is not "no instrument". Loading one here stacked a second synth on
    // a track that already had one (loadPlugin always inserts). Refuse loudly
    // and leave the chain untouched.
    const error =
      `${search.error ?? 'Could not read the plugin chain'}; not loading an instrument on an unknown chain ` +
      '(the track may already have one). Nothing was changed.';
    console.error(`[track-sound-apply] synth apply refused on track ${engineTrackId}: ${error}`);
    return { ok: false, code: 'chain_unreadable', error };
  }
  if (!search.found) {
    // No instrument loaded yet: load the track's real instrument (falling
    // back to Surge XT only when the track has no custom instrument id), then
    // re-resolve. Loading the real plugin avoids stranding a stray Surge XT on
    // a third-party-instrument track.
    const instrumentPluginId = readInstrumentPluginId(ctx.dbId) ?? 'Surge XT';
    const load = await engine.loadPlugin(engineTrackId, instrumentPluginId);
    if (!load.ok) return { ok: false, error: `Failed to load instrument '${instrumentPluginId}': ${load.error ?? 'unknown'}` };
    search = await getInstrumentPluginIndexSafe(engine, engineTrackId);
    if (!search.found) return { ok: false, error: `Instrument '${instrumentPluginId}' loaded but not visible — engine plugin index appears stale.` };
  }

  // Direct engine write: drop the cached parameter table so a later relative
  // (morph) write latches on THIS sound rather than the one being replaced.
  const { invalidateParamCache } = await import('./plugin-host-mixins/instrument');
  invalidateParamCache(engineTrackId);

  const set = stateType === 'raw'
    ? await engine.setRawPluginState(engineTrackId, search.pluginIndex, state)
    : await engine.setPluginState(engineTrackId, search.pluginIndex, state);
  if (!set.ok) return { ok: false, error: `Instrument rejected the preset state: ${set.error ?? 'unknown'}` };

  // tracks.preset_state was the retired music DB's (D-672): the binding service binds no project and saved nothing.

  scheduleProjectSave(engine);
  return { ok: true };
}

async function applyDrum(
  engine: EngineClient,
  engineTrackId: string,
  descriptor: unknown,
  ctx: ApplySoundContext,
): Promise<ApplyResult> {
  const samplePath =
    typeof descriptor === 'string' ? descriptor : (descriptor as { samplePath?: unknown } | null)?.samplePath;
  if (typeof samplePath !== 'string' || samplePath.length === 0) {
    return { ok: false, error: 'Drum sound descriptor is missing a sample path.' };
  }

  const sampler = await ensureSampler(engine, engineTrackId);
  if (!sampler.ok) return sampler;

  // Hat interplay: open-hat tracks honor note-off (openEnded=false) so the
  // computed ring length audibly chokes — same derivation as applyDrumKit.
  const openEnded = true;
  try {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('track-sound-apply: the music DB rows');
  } catch (err: unknown) {
    console.warn('[track-sound-apply] openEnded role lookup failed (defaulting to true):', err);
  }

  const set = await engine.setSamplerSingleSound(engineTrackId, sampler.index, samplePath, openEnded);
  if (!set.ok) return { ok: false, error: `Failed to configure drum sampler: ${set.error ?? 'unknown'}` };

  // Dual-key: the drum panel re-applies the kit from this scene-data key on
  // every reload. Without it the next debounced reload reverts the sound.
  try {
    const pds = new PluginDataService(ctx.pluginId, ctx.projectId);
    pds.set('scene', ctx.sceneId, `track:${ctx.dbId}:samplePath`, samplePath);
  } catch (err: unknown) {
    console.warn('[track-sound-apply] Persisting drum samplePath scene-data failed (non-fatal):', err);
  }

  // Reflect the sampler-as-instrument on the tracks row (mirrors setTrackDrumKit).
  try {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('track-sound-apply: the music DB rows');
  } catch (err: unknown) {
    console.warn('[track-sound-apply] Persisting drum kit reflection failed (non-fatal):', err);
  }

  scheduleProjectSave(engine);
  return { ok: true };
}

async function applyInstrument(
  engine: EngineClient,
  engineTrackId: string,
  descriptor: unknown,
  _ctx: ApplySoundContext,
): Promise<ApplyResult> {
  const d = descriptor as { displayName?: unknown; zones?: unknown } | null;
  const zones = d?.zones;
  if (!Array.isArray(zones) || zones.length === 0) {
    return { ok: false, error: 'Instrument sound descriptor is missing zones.' };
  }

  const sampler = await ensureSampler(engine, engineTrackId);
  if (!sampler.ok) return sampler;

  const set = await engine.setSamplerMultiZone(
    engineTrackId,
    sampler.index,
    (zones as InstrumentZone[]).map((z) => ({
      samplePath: z.samplePath,
      rootKey: z.rootKey,
      minKey: z.minKey,
      maxKey: z.maxKey,
      openEnded: z.openEnded,
    })),
  );
  if (!set.ok) return { ok: false, error: `Failed to configure instrument sampler: ${set.error ?? 'unknown'}` };
  try {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('track-sound-apply: the music DB rows');
  } catch (err: unknown) {
    console.warn('[track-sound-apply] Persisting instrument reflection failed (non-fatal):', err);
  }

  scheduleProjectSave(engine);
  return { ok: true };
}

/**
 * Apply a per-family sound descriptor to a track. The descriptor must match the
 * family's stored shape (see module doc). Returns a structured ok/error the tool
 * maps to an `engine_unreachable` / `unsupported_value` remediation.
 */
export async function applySoundDescriptor(
  engine: EngineClient,
  engineTrackId: string,
  family: SoundFamily,
  descriptor: unknown,
  ctx: ApplySoundContext,
): Promise<ApplyResult> {
  switch (family) {
    case 'synth':
      return applySynth(engine, engineTrackId, descriptor, ctx);
    case 'drum':
      return applyDrum(engine, engineTrackId, descriptor, ctx);
    case 'instrument':
      return applyInstrument(engine, engineTrackId, descriptor, ctx);
    default:
      return { ok: false, error: `Unsupported sound family: ${String(family)}` };
  }
}
