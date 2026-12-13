/**
 * Drum-kit application — sampler ensure → re-root → assign → persist.
 *
 * Extracted from the PluginHost `setTrackDrumKit` mixin (plugin-host-mixins/
 * instrument.ts) so BOTH the host (drum panel / agent skills through the
 * plugin host) and the `dsl_set_drum_kit` ToolRegistry tool configure the
 * single-sound drum sampler through ONE implementation — same pattern as
 * `track-sound-read.ts` / `midi-clip-write-service.ts`. The mixin keeps ONLY
 * its host bookkeeping (ownership assert) and delegates the rest here.
 *
 * `reRootSamplePath` (the cross-machine sample-path repair) moved here with
 * it; the instrument mixin re-imports it for the multi-zone sampler path.
 */

import * as fsSync from 'fs';
import * as path from 'path';
import { PluginError } from '../../shared/types/plugin-sdk.types';
import type { EngineClient } from '../../audio-engine/engine-client';
import { getConsistentUserDataPath } from '../../shared/paths';
import { scheduleProjectSave } from './debounced-project-save';
import { ensureSampler } from './sampler-ensure';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

/**
 * Cross-machine re-root fallback for sample paths. A `.sasproj` restored on a
 * different machine — or a `user-samples/` backup restored to a new userData
 * dir — carries absolute paths under the ORIGINAL machine's data dir. If
 * `samplePath` is missing but lives under a `user-samples/` or `sample-packs/`
 * marker, re-anchor the suffix onto THIS machine's data root and use that when
 * it exists. The single choke point for both the drum-kit and sampler paths;
 * on no match it returns the original (the engine then degrades to silence).
 */
export function reRootSamplePath(samplePath: string): string {
  try {
    if (fsSync.existsSync(samplePath)) return samplePath;
  } catch {
    return samplePath;
  }
  // Stored paths are cross-machine data: a project written on Windows carries
  // backslash paths that must still re-root when restored on macOS (and vice
  // versa). Search a forward-slash copy unconditionally — not platform-gated —
  // and let path.join re-normalize the suffix for THIS machine.
  const searchPath = samplePath.replace(/\\/gu, '/');
  for (const marker of ['/user-samples/', '/sample-packs/']) {
    const idx = searchPath.indexOf(marker);
    if (idx === -1) continue;
    const candidate = path.join(
      getConsistentUserDataPath(),
      marker.replace(/\//gu, ''),
      searchPath.slice(idx + marker.length),
    );
    try {
      if (fsSync.existsSync(candidate)) return candidate;
    } catch {
      /* keep trying the next marker */
    }
  }
  return samplePath;
}

/** Minimal writer surface of PluginDataService needed for the restore key. */
export interface SceneDataWriter {
  set(scope: 'scene', scopeId: string | null, key: string, value: unknown): void;
}

export interface ApplyDrumKitParams {
  /** Engine connection (mixin passes `this.getEngine()`, tool the shared engine). */
  engine: EngineClient;
  /** Engine track ID, never a display name. */
  engineTrackId: string;
  /** ORIGINAL (possibly other-machine) sample path — re-rooted here before engine use. */
  samplePath: string;
  /** Current project id — scopes the tracks-row update + restore-key write. */
  projectId: string | null;
  /**
   * Scene-data writer for the restore key. The mixin passes its own
   * `this.dataService` instance (exact pre-extraction behavior — including
   * "null dataService ⇒ skip the key"); the tool omits this and supplies
   * `dataPluginId` instead.
   */
  dataService?: SceneDataWriter | null;
  /**
   * Plugin id the scene-data restore key is written under (the panel that
   * reads `track:<dbId>:samplePath` back on load) when no `dataService`
   * writer is provided — the tool passes the track row's `plugin_id`. When
   * neither is available the restore key is skipped.
   */
  dataPluginId?: string | null;
  /** Log prefix, e.g. `PluginHost:@sas/drums` or `dsl_set_drum_kit`. */
  logContext?: string;
  /**
   * True when REPLAYING an already-persisted sample (the drum panel re-arms
   * the sampler from its `track:<dbId>:samplePath` restore key on every scene
   * load — the sampler instance forgets its sound when projects reopen). A
   * restore is NOT a sound edit: it must not trip the freeze gate (the
   * 2026-07-27 bug — switching scenes auto-unfroze every frozen drum track),
   * and it skips re-persisting the DB row / restore key / project save whose
   * values it was itself loaded from.
   *
   * S-037 (Steve, D-025): a restore only RECONFIGURES an existing Sampler.
   * It never loads a plugin, and it is a no-op on a FROZEN track: the frozen
   * sound lives in the freeze snapshot, and a Sampler loaded onto a frozen
   * track lands ENABLED on top of the stem (yapyap, 2026-09-26).
   */
  restore?: boolean;
}

export interface ApplyDrumKitOutcome {
  /** Path actually handed to the engine (post re-root). */
  resolvedSamplePath: string;
  /** Sample basename now shown as the track's instrument name. */
  sampleName: string;
  /** tracks row id when one existed (undefined for engine-only orphans). */
  dbTrackId?: string;
  restoreKeyWritten: boolean;
  /**
   * Set when a RESTORE did nothing (S-037): the track is frozen, or it has no
   * Sampler (a re-arm never adds one).
   */
  skipped?: 'frozen' | 'no-sampler';
}

/**
 * Ensure the built-in single-sound sampler exists on the track, point it at
 * the (re-rooted) sample, reflect the sampler-as-instrument on the tracks
 * row, persist the panel restore key, and schedule a project save. Throws
 * `PluginError` (VALIDATION_ERROR / ENGINE_ERROR) — identical error surface
 * to the pre-extraction mixin so plugin callers see no change.
 */
export async function applyDrumKit(params: ApplyDrumKitParams): Promise<ApplyDrumKitOutcome> {
  const { engine, engineTrackId, samplePath, projectId, restore } = params;
  const logContext = params.logContext ?? 'DrumKitService';

  if (typeof samplePath !== 'string' || samplePath.length === 0) {
    throw new PluginError('VALIDATION_ERROR', 'samplePath is required');
  }

  // Freeze gate (§8.1 revision): swapping the drum kit is a sound edit —
  // lift the freeze first (or refuse when its original plugins are missing).
  // One guard here covers the drum panel AND the agent tool (both funnel
  // through this service). A `restore` replay is exempt: it changes nothing
  // the user hears, so the freeze must survive it.
  if (!restore) {
    const { autoUnfreezeForSoundEdit } = await import('./track-freeze-service');
    await autoUnfreezeForSoundEdit(engineTrackId, 'set the drum kit');
  }

  // Sampler ensure (S-037): find the built-in Sampler; a user edit loads one at
  // the instrument slot (index 0) when a SUCCESSFUL read lists none. A failed
  // read throws ENGINE_ERROR (it used to read as "absent" and stacked a second
  // Sampler). A restore never loads and skips frozen tracks.
  const ensured = await ensureSampler(engine, {
    engineTrackId,
    projectId,
    restore: restore === true,
    logContext,
    label: 'drum sampler',
  });
  if (ensured.kind === 'skipped') {
    const skippedName = samplePath.split(/[\\/]/).pop() ?? 'drum-sample';
    return { resolvedSamplePath: samplePath, sampleName: skippedName, restoreKeyWritten: false, skipped: ensured.reason };
  }
  const samplerIndex = ensured.index;

  // Hat interplay: open-hat tracks honor note-off (openEnded=false) so the
  // interplay-computed MIDI duration audibly chokes the ring at the next hat
  // hit; every other drum role keeps ring-to-sample-end one-shot playback.
  // Derived from the CURRENT tracks.role on every apply — deliberately BEFORE
  // the restore early-return below, because the scene-load re-arm
  // (restore:true) is exactly what keeps the choke alive across reopen.
  const openEnded = true;
  if (projectId) {
    try {
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('drum-kit-service: the music DB rows');
    } catch (err: unknown) {
      console.warn(`[${logContext}] openEnded role lookup failed (defaulting to true):`, err);
    }
  }

  const resolvedSamplePath = reRootSamplePath(samplePath);
  const setRes = await engine.setSamplerSingleSound(engineTrackId, samplerIndex, resolvedSamplePath, openEnded);
  if (!setRes.ok) {
    throw new PluginError(
      'ENGINE_ERROR',
      `Failed to configure drum sampler: ${setRes.error ?? 'Unknown error'}`
    );
  }

  // Reflect the sampler-as-instrument on the tracks row so the panel
  // can show a meaningful instrument name (the sample file basename)
  // and downstream features (export, save) recognize the track as
  // having a custom instrument loaded.
  //
  // Also write the panel's restore key — `track:<dbId>:samplePath` scene
  // data — from THIS single choke point so the same persistence happens
  // whether the kit was set from the UI panel (DrumGeneratorPanel) or an
  // agent tool (generate_drums / shuffle_drum_sample / dsl_set_drum_kit).
  // The agent paths used to call setTrackDrumKit WITHOUT writing this key,
  // so an agent-built kit had no scene-data row; the cross-machine re-root
  // repair on load only runs for tracks that have the key, so such a track
  // went silent after a move/pack relocation. Persisting here makes the
  // asymmetry impossible to reintroduce — every caller persists identically.
  const sampleName = samplePath.split(/[\\/]/).pop() ?? 'drum-sample';
  let dbTrackId: string | undefined;
  const restoreKeyWritten = false;
  if (restore) {
    // Replay of already-persisted state: the row values and restore key are
    // exactly what this call was loaded from, and a project save here would
    // dirty the document on every scene switch. Engine re-arm only.
    console.log(`[${logContext}] setTrackDrumKit (restore): track ${engineTrackId} → ${samplePath}`);
    return { resolvedSamplePath, sampleName, dbTrackId, restoreKeyWritten };
  }
  try {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('drum-kit-service: the music DB rows');
  } catch (err: unknown) {
    console.warn(`[${logContext}] Failed to persist drum kit (non-fatal):`, err);
  }

  scheduleProjectSave(engine);
  console.log(`[${logContext}] setTrackDrumKit: track ${engineTrackId} → ${samplePath}`);

  return { resolvedSamplePath, sampleName, dbTrackId, restoreKeyWritten };
}
