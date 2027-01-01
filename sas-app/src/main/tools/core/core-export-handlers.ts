/**
 * S-638 (D-499: "Signals & Sorcery must be able to operate 100% headless for 100% of functionality"): the bounce,
 * export, preview and scene-freeze tools on a project of the engine core. Tool = button, as on the legacy engine: the same
 * inputs, the same envelopes (`changes` keys, async jobs where the legacy tool is one, the same refusals in the same
 * words), the files the same format (core-scene-export.ts says how the recipes match and where they cannot).
 *
 *   - `export_audio`: a scene (or every track but `excludeTrackIds`) rendered and copied to the user's path, the
 *     scene's level applied on top (S-374), as an async job;
 *   - `export_track_audio`: one track of its own scene, as heard, as an async job;
 *   - `export_midi_bundle`: the scene's tracks' notes from the document, one SMF each, zipped;
 *   - `scene_freeze`: every track of a scene through the per-track freeze (track-freeze-service.ts forks to the core);
 *   - `sas_render_preview`, `sas_audition`: the core's render of a scene or a track, then (audition) the same analysis
 *     and verdict, the contract read from the document (the scene's key, the project tempo).
 * Nothing here reads or writes the music database. A destination inside the open package is refused by the registry
 * before this runs (core-package-guard.ts).
 */

import { diskSpaceMessage, isDiskFullText } from '../../../shared/disk-space-message';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { findCoreScene, findCoreTrack, type CoreDocument, type CoreScene } from '../../services/core-document';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import { findSceneBySelector, findTrackBySelector } from '../lib/prerequisites';
import { CoreExportError, coreExportScene } from '../../services/core-scene-export';

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;

const NOT_LOADED = 'The project document is not loaded yet.';

function notLoaded(action: string): OperationResult {
  return {
    success: false,
    action,
    message: NOT_LOADED,
    error: 'project_not_loaded',
    remediation: mkRemediation('no_project_bound', { reason: NOT_LOADED, fix: 'Wait for the project to finish opening, then retry.', retryable: true }),
  };
}

function dependsOnOf(params: Record<string, unknown>): string[] | undefined {
  const d = params.dependsOn;
  return Array.isArray(d) && d.every((x) => typeof x === 'string') ? (d as string[]) : undefined;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function expandHome(raw: string): string {
  if (raw.startsWith('~/') || raw === '~') return path.join(os.homedir(), raw.slice(1));
  return raw;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The scene a selector names (the prerequisites helper, routed to the document), else loop-a's active one. */
async function resolveScene(
  action: string,
  selector: unknown,
  noActive: () => OperationResult
): Promise<{ ok: true; doc: CoreDocument; scene: CoreScene } | { ok: false; fail: OperationResult }> {
  const a = activeCoreDocument();
  if (!a) return { ok: false, fail: notLoaded(action) };
  const sel = str(selector);
  if (sel) {
    const found = await findSceneBySelector(sel, action);
    if (!found.ok) return { ok: false, fail: found.errorResult };
    const now = activeCoreDocument();
    const place = now ? findCoreScene(now.doc.project, found.sceneId) : null;
    if (!now || !place) return { ok: false, fail: { success: false, action, message: `Scene not found: ${sel}`, error: 'scene_not_found', remediation: mkRemediation('scene_not_found') } };
    return { ok: true, doc: now.doc, scene: place.scene };
  }
  const scene = coreExportScene(a.doc, null);
  return scene ? { ok: true, doc: a.doc, scene } : { ok: false, fail: noActive() };
}

async function resolveTrack(action: string, selector: unknown): Promise<{ ok: true; doc: CoreDocument; trackId: string; trackName: string } | { ok: false; fail: OperationResult }> {
  if (!activeCoreDocument()) return { ok: false, fail: notLoaded(action) };
  const sel = str(selector);
  if (!sel) {
    const remediation = mkRemediation('validation_failed', { reason: 'a track selector is required', fix: 'Pass track="<name or id>".', retryable: false });
    return { ok: false, fail: { success: false, action, message: 'a track selector is required', error: 'missing_track', remediation, suggestion: remediationToSuggestion(remediation) } };
  }
  const found = await findTrackBySelector(sel, action);
  if (!found.ok) return { ok: false, fail: found.errorResult };
  const now = activeCoreDocument();
  if (!now || !findCoreTrack(now.doc.project, found.trackId)) {
    return { ok: false, fail: { success: false, action, message: `Track not found: ${sel}`, error: 'track_not_found', remediation: mkRemediation('track_not_found') } };
  }
  return { ok: true, doc: now.doc, trackId: found.trackId, trackName: found.trackName };
}

/** S-821: a render's named notices (never a refusal) on the tool result: `warnings` (words) and `pluginNotices` (the core's). */
function renderNoticeChanges(r: { renderWarnings?: string[]; pluginNotices?: ReadonlyArray<{ slotId: string; ownerId: string | null; code: string | null; reason: string | null }> }): Record<string, unknown> {
  return r.renderWarnings && r.renderWarnings.length > 0 ? { warnings: [...r.renderWarnings], pluginNotices: (r.pluginNotices ?? []).map((n) => ({ ...n })) } : {};
}

/** S-821: the warnings' words after a result message (`. Note: ...`). */
function renderWarningsSuffix(warnings: readonly string[] | undefined): string {
  return warnings && warnings.length > 0 ? `. Note: ${warnings.map((w) => w.replace(/^[A-Z_]+: /, '')).join(' ')}` : '';
}

function writeFailure(msg: string, writable: string): string {
  if (isDiskFullText(msg)) return diskSpaceMessage('write this file');
  if (/ is open in another program, so it was not replaced\b/.test(msg)) return msg;
  if (/\bENOENT\b/.test(msg)) return 'The folder for this file is not there any more, so nothing was written. Choose another folder and export again.';
  // Windows words a refused write in the user's language; its number is 5 (on macOS and Linux 5 is another error).
  return /permission|EACCES/i.test(msg) || (process.platform === 'win32' && /os error 5\b/.test(msg))
    ? `Failed to write output file: ${msg}. Check that the destination is writable${writable}.`
    : `Failed to write output file: ${msg}. Check the output path and retry.`;
}

// ---------------------------------------------------------------------------------------------------------------
// export_audio
// ---------------------------------------------------------------------------------------------------------------

const exportAudio: Handler = async (params) => {
  const action = 'export_audio';
  const outputRaw = typeof params.output === 'string' ? params.output : '';
  const overwrite = params.overwrite === true;
  const excludeTrackIds = Array.isArray(params.excludeTrackIds) ? params.excludeTrackIds.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
  if (outputRaw.trim() === '') {
    return { success: false, action, message: 'export_audio requires an output path', error: 'missing output', suggestion: 'Pass output="~/Desktop/lofi.wav" (or any writable path).' };
  }
  const s = await resolveScene(action, params.sceneName, () => ({
    success: false,
    action,
    message: 'No active scene',
    error: 'No active scene',
    suggestion: 'Call scene_create or scene_activate first, or pass sceneName explicitly.',
    remediation: mkRemediation('no_active_scene', {
      reason: 'export_audio with no sceneName falls back to the active scene, but none is set.',
      fix: 'Either pass sceneName explicitly, or activate one of the project scenes first.',
      cli: 'sas scene list',
      mcp: { tool: 'scene_get_all', args: {} },
    }),
  }));
  if (!s.ok) return s.fail;
  const { scene } = s;
  const sceneName = scene.name;
  if (scene.tracks.length === 0) {
    return {
      success: false,
      action,
      message: `Scene '${sceneName}' has no tracks — would produce a silent WAV`,
      error: 'Scene has no tracks',
      suggestion: 'Add tracks with dsl_track_create, add_instrument, or compose_scene before exporting.',
      remediation: mkRemediation('validation_failed', {
        reason: `Scene "${sceneName}" is empty, so export_audio would produce a silent WAV.`,
        fix: `Add at least one track to "${sceneName}" before exporting.`,
        cli: `sas track create --scene-id "${scene.id}" --role kicks`,
        mcp: { tool: 'dsl_track_create', args: { sceneId: scene.id, role: 'kicks' } },
      }),
    };
  }
  const expanded = expandHome(outputRaw);
  const outputPath = expanded.toLowerCase().endsWith('.wav') ? expanded : `${expanded}.wav`;
  const parentDir = path.dirname(outputPath);
  if (!(await exists(parentDir))) {
    return {
      success: false,
      action,
      message: `Output directory does not exist: ${parentDir}`,
      error: 'Parent directory missing',
      suggestion: `Create the directory first (mkdir -p "${parentDir}") or choose a path whose parent exists.`,
    };
  }
  if (!overwrite && (await exists(outputPath))) {
    return { success: false, action, message: `Output file already exists: ${outputPath}`, error: 'File exists', suggestion: 'Pass overwrite=true to replace the existing file, or choose a different path.' };
  }
  const projectId = activeCoreDocument()?.state.id ?? '';
  const { startAsyncJob } = await import('../../services/async-job-helper');
  return startAsyncJob(
    {
      toolName: action,
      metadata: { projectId, sceneName, outputPath },
      etaSeconds: { min: 5, max: 60 },
      blockingDownstream: [],
      resultLabel: 'audio export',
      dependsOn: dependsOnOf(params),
    },
    async (reportProgress) => {
      try {
        const { coreExportSceneToFile, CoreExportFileError, refuseTakenName } = await import('../../services/core-scene-export');
        let r: Awaited<ReturnType<typeof coreExportSceneToFile>>;
        try {
          r = await coreExportSceneToFile(scene.id, outputPath, excludeTrackIds, reportProgress, overwrite ? undefined : () => refuseTakenName(outputPath));
        } catch (err: unknown) {
          if (err instanceof CoreExportFileError) {
            return {
              ok: false,
              error:
                err.code === 'write_failed'
                  ? writeFailure(err.message, ' (file permissions or disk quota)')
                  : `Exported, but the scene level (${err.levelDb} dB) could not be applied: ${err.message}`,
            };
          }
          throw err;
        }
        const fileSizeBytes = r.outputBytes;
        reportProgress(100, 'Export complete');
        return {
          ok: true,
          data: {
            success: true,
            action,
            message:
              `Exported '${sceneName}' to ${outputPath} (${r.durationSeconds.toFixed(1)}s, ${fileSizeBytes} bytes)` +
              (r.sampleRateNote ? `; ${r.sampleRateNote}` : '') +
              renderWarningsSuffix(r.renderWarnings),
            changes: {
              ...(r.levelDb !== 0 ? { levelDb: r.levelDb } : {}),
              sceneName,
              outputPath,
              durationSeconds: r.durationSeconds,
              fileSizeBytes,
              sampleRate: r.sampleRate,
              ...(r.sampleRateNote ? { sampleRateNote: r.sampleRateNote, requestedSampleRate: r.requestedSampleRate } : {}),
              ...(r.bitDepth !== undefined ? { bitDepth: r.bitDepth } : {}),
              loopBars: r.loopBars,
              timeSignature: `${r.meter.num}/${r.meter.den}`,
              excludedTrackIds: excludeTrackIds.length,
              ...(typeof r.peakDb === 'number' ? { peakDb: r.peakDb } : {}),
              ...renderNoticeChanges(r),
            },
          },
        };
      } catch (err: unknown) {
        return { ok: false, error: err instanceof CoreExportError && err.code === 'render_failed' ? err.message.replace(/^Render of .*? failed: /, 'Render failed: ') : `export_audio error: ${errorText(err)}` };
      }
    }
  );
};

// ---------------------------------------------------------------------------------------------------------------
// export_track_audio
// ---------------------------------------------------------------------------------------------------------------

const exportTrackAudio: Handler = async (params) => {
  const action = 'export_track_audio';
  const outputRaw = typeof params.output === 'string' ? params.output : '';
  const overwrite = params.overwrite === true;
  if (!outputRaw.trim()) {
    return { success: false, action, message: 'export_track_audio requires an output path', error: 'missing output', suggestion: 'Pass output="~/Desktop/bass.wav" (or any writable path).' };
  }
  const t = await resolveTrack(action, params.track);
  if (!t.ok) return t.fail;
  const place = findCoreTrack(t.doc.project, t.trackId);
  if (!place) return { success: false, action, message: `Track not found: ${t.trackName}`, error: 'track_not_found', remediation: mkRemediation('track_not_found') };
  const sceneName = place.scene.name;
  const expanded = expandHome(outputRaw.trim());
  const outputPath = expanded.toLowerCase().endsWith('.wav') ? expanded : `${expanded}.wav`;
  if (!path.isAbsolute(outputPath)) {
    return { success: false, action, message: 'Output path must be absolute', error: `relative path: ${outputPath}`, suggestion: 'Pass an absolute path (or ~/…), e.g. output="~/Desktop/bass.wav".' };
  }
  if ((await exists(outputPath)) && !overwrite) {
    return { success: false, action, message: `File already exists: ${outputPath}`, error: 'file exists', suggestion: 'Pass overwrite=true to replace it, or choose a different output path.' };
  }
  try {
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
  } catch (err: unknown) {
    const msg = errorText(err);
    return { success: false, action, message: `Cannot create output directory: ${msg}`, error: msg, suggestion: 'Choose a writable destination directory.' };
  }
  const { startAsyncJob } = await import('../../services/async-job-helper');
  return startAsyncJob(
    {
      toolName: action,
      metadata: { projectId: activeCoreDocument()?.state.id ?? '', track: t.trackName, sceneName, outputPath },
      etaSeconds: { min: 5, max: 60 },
      blockingDownstream: [],
      resultLabel: 'track bounce',
      dependsOn: dependsOnOf(params),
    },
    async (reportProgress) => {
      try {
        reportProgress(15, `Rendering "${t.trackName}"…`);
        const { coreExportTrack, refuseTakenName, writeExportBeside, WAITING_FOR_PLUGINS } = await import('../../services/core-scene-export');
        const b = await coreExportTrack(t.trackId, () => reportProgress(20, WAITING_FOR_PLUGINS));
        reportProgress(85, 'Copying WAV to output path…');
        try {
          await writeExportBeside(outputPath, (staged) => fs.copyFile(b.renderedPath, staged), overwrite ? undefined : () => refuseTakenName(outputPath));
        } catch (err: unknown) {
          return { ok: false, error: writeFailure(errorText(err), '') };
        }
        const stat = await fs.stat(outputPath);
        reportProgress(100, 'Bounce complete');
        const silent = typeof b.peakDb === 'number' && b.peakDb <= -90;
        return {
          ok: true,
          data: {
            success: true,
            action,
            message:
              `Bounced "${t.trackName}" to ${outputPath} (${b.durationSeconds.toFixed(1)}s)` +
              (silent ? ' — WARNING: the render is silent; the track may be muted, empty, or its scene inactive.' : '') +
              (b.sampleRateNote ? `; ${b.sampleRateNote}` : '') +
              renderWarningsSuffix(b.renderWarnings),
            changes: {
              track: t.trackName,
              trackId: t.trackId,
              sceneName,
              outputPath,
              durationSeconds: b.durationSeconds,
              fileSizeBytes: stat.size,
              sampleRate: b.sampleRate,
              ...(b.sampleRateNote ? { sampleRateNote: b.sampleRateNote, requestedSampleRate: b.requestedSampleRate } : {}),
              ...(typeof b.peakDb === 'number' ? { peakDb: b.peakDb } : {}),
              ...renderNoticeChanges(b),
            },
          },
        };
      } catch (err: unknown) {
        return { ok: false, error: `export_track_audio error: ${errorText(err)}` };
      }
    }
  );
};

// ---------------------------------------------------------------------------------------------------------------
// export_midi_bundle
// ---------------------------------------------------------------------------------------------------------------

const exportMidiBundle: Handler = async (params) => {
  const action = 'export_midi_bundle';
  const outputRaw = typeof params.output === 'string' ? params.output : '';
  const overwrite = params.overwrite === true;
  if (!outputRaw.trim()) {
    return { success: false, action, message: 'export_midi_bundle requires an output path', error: 'missing output', suggestion: 'Pass output="~/Desktop/verse-midi.zip" (or any writable path).' };
  }
  const s = await resolveScene(action, params.sceneName, () => {
    const remediation = mkRemediation('no_active_scene', { reason: 'No scene is active and no sceneName was given.' });
    return { success: false, action, message: 'No scene to export', error: 'no active scene', suggestion: remediationToSuggestion(remediation), remediation };
  });
  if (!s.ok) return s.fail;
  const { scene, doc } = s;
  const sceneName = scene.name;
  const expanded = expandHome(outputRaw.trim());
  const outputPath = expanded.toLowerCase().endsWith('.zip') ? expanded : `${expanded}.zip`;
  if (!path.isAbsolute(outputPath)) {
    return { success: false, action, message: 'Output path must be absolute', error: `relative path: ${outputPath}`, suggestion: 'Pass an absolute path (or ~/…), e.g. output="~/Desktop/verse-midi.zip".' };
  }
  if ((await exists(outputPath)) && !overwrite) {
    return { success: false, action, message: `File already exists: ${outputPath}`, error: 'file exists', suggestion: 'Pass overwrite=true to replace it, or choose a different output path.' };
  }
  try {
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
  } catch (err: unknown) {
    const msg = errorText(err);
    return { success: false, action, message: `Cannot create output directory: ${msg}`, error: msg, suggestion: 'Choose a writable destination directory.' };
  }
  if (scene.tracks.length === 0) {
    return {
      success: false,
      action,
      message: `Scene "${sceneName}" has no generator tracks to export`,
      error: 'no generator tracks',
      suggestion: 'MIDI export covers synth/drum/instrument tracks. Loop/stem audio tracks have no notes — export those with export_audio instead.',
    };
  }
  const { coreMidiBundleTracks, writeMidiBundleZip } = await import('../../services/core-scene-export');
  const bpm = doc.project.tempo;
  let bundle: Awaited<ReturnType<typeof coreMidiBundleTracks>>;
  try {
    bundle = await coreMidiBundleTracks(scene.tracks, scene, bpm);
  } catch (err: unknown) {
    const msg = errorText(err);
    return { success: false, action, message: `Failed to read the MIDI: ${msg}`, error: msg, suggestion: 'Retry in a moment; if it persists, reopen the project.' };
  }
  if (bundle.tracks.length === 0) {
    return { success: false, action, message: `No tracks in "${sceneName}" contain MIDI notes`, error: 'no MIDI data', suggestion: 'Generate some parts first (dsl_generate_midi / compose_scene), then re-export.' };
  }
  let fileSizeBytes: number;
  try {
    fileSizeBytes = await writeMidiBundleZip(outputPath, bundle.tracks, bpm, `${scene.meter.num}/${scene.meter.den}`);
  } catch (err: unknown) {
    const msg = errorText(err);
    if (/ is open in another program, so it was not replaced\b/.test(msg)) return { success: false, action, message: msg, error: msg, suggestion: 'Close the file in the other program, or choose a different output path.' };
    return { success: false, action, message: `Failed to write MIDI bundle: ${msg}`, error: msg, suggestion: 'Check that the destination is writable and retry.' };
  }
  const n = bundle.tracks.length;
  const k = bundle.skippedCount;
  return {
    success: true,
    action,
    message: `Exported ${n} MIDI track${n === 1 ? '' : 's'} from "${sceneName}" to ${outputPath}` + (k > 0 ? ` (${k} track${k === 1 ? '' : 's'} had no notes)` : ''),
    changes: {
      outputPath,
      sceneName,
      trackCount: n,
      skippedCount: k,
      fileSizeBytes,
      noteCount: bundle.tracks.reduce((m, t) => m + t.clips.reduce((c, x) => c + x.notes.length, 0), 0),
      bpm,
      timeSignature: `${scene.meter.num}/${scene.meter.den}`,
    },
  };
};

// ---------------------------------------------------------------------------------------------------------------
// scene_freeze
// ---------------------------------------------------------------------------------------------------------------

const sceneFreeze: Handler = async (params) => {
  const action = 'scene_freeze';
  if (!activeCoreDocument()) return notLoaded(action);
  const sel = str(params.scene);
  const found = await findSceneBySelector(sel, action);
  if (!found.ok) return found.errorResult;
  const now = activeCoreDocument();
  const place = now ? findCoreScene(now.doc.project, found.sceneId) : null;
  if (!now || !place) {
    const remediation = mkRemediation('scene_not_found', { reason: `Scene "${sel}" is not in this project.` });
    return { success: false, action, message: remediation.reason, error: 'scene_not_found', remediation, suggestion: remediationToSuggestion(remediation) };
  }
  const scene = place.scene;
  const sceneName = scene.name;
  if (scene.kind.type === 'transition') {
    const remediation = mkRemediation('unsupported_value', {
      reason: `"${sceneName}" is a TRANSITION scene — transition fades are live volume automation, and frozen stems would apply them twice. Freeze the source/target scenes instead.`,
    });
    return { success: false, action, message: remediation.reason, error: 'transition_unsupported', remediation, suggestion: remediationToSuggestion(remediation) };
  }
  const unfreeze = params.unfreeze === true;
  const [{ startAsyncJob }, { freezeSceneTracksByDbSceneId }, { freezeFailure }] = await Promise.all([
    import('../../services/async-job-helper'),
    import('../../services/track-freeze-service'),
    import('../track-freeze-tools'),
  ]);
  const members = scene.tracks.length;
  return startAsyncJob(
    {
      toolName: action,
      metadata: { projectId: now.state.id, sceneId: scene.id, sceneName, unfreeze },
      etaSeconds: { min: 5, max: 60 * members || 60 },
      blockingDownstream: ['play_scene'],
      resultLabel: unfreeze ? 'scene unfreeze' : 'scene freeze',
      dependsOn: dependsOnOf(params),
    },
    async (reportProgress) => {
      let batch: Awaited<ReturnType<typeof freezeSceneTracksByDbSceneId>>;
      try {
        batch = await freezeSceneTracksByDbSceneId(
          scene.id,
          unfreeze,
          (i, total, label) => {
            reportProgress(Math.round(((i + 0.5) / Math.max(total, 1)) * 100), `${unfreeze ? 'Unfreezing' : 'Freezing'} "${label}" (${i + 1}/${total})…`);
          },
          { force: params.force === true }
        );
      } catch (error: unknown) {
        return freezeFailure(error, `Scene ${unfreeze ? 'unfreeze' : 'freeze'} failed`);
      }
      reportProgress(100, 'Scene batch complete');
      if (!unfreeze && batch.failed.length === 0 && batch.done.length > 0) {
        const { autoBalanceScenesAfterFreeze } = await import('../../services/core-scene-match');
        await autoBalanceScenesAfterFreeze('agent');
      }
      const events = batch.done.map((d) =>
        unfreeze ? makeDomainEvent('track:unfrozen', { trackId: d.engineTrackId }) : makeDomainEvent('track:frozen', { trackId: d.engineTrackId, rendered: d.rendered })
      );
      const failed = batch.failed.map((f) => `${f.label}: ${f.error}`);
      const done = batch.done.map((d) => d.label);
      // S-821: what each stem's render named (a built-in passed through, a track's audio not heard), never a failure
      const warnings = batch.done.flatMap((d) => (d.warnings ?? []).map((w) => `${d.label}: ${w}`));
      const verb = unfreeze ? 'Unfroze' : 'Froze';
      const total = batch.done.length + batch.skipped.length + batch.failed.length;
      return {
        ok: true,
        data: {
          success: failed.length === 0,
          action,
          message:
            `${verb} ${done.length}/${total} track(s) in "${sceneName}"` +
            (batch.skipped.length > 0 ? ` (${batch.skipped.length} already in state)` : '') +
            (failed.length > 0 ? `; ${failed.length} FAILED: ${failed.join(' · ')}` : '.'),
          changes: { scene: sceneName, frozen: done, skipped: batch.skipped, failed, ...(warnings.length > 0 ? { warnings } : {}) },
          events,
        },
      };
    }
  );
};

// ---------------------------------------------------------------------------------------------------------------
// sas_render_preview, sas_audition
// ---------------------------------------------------------------------------------------------------------------

/** A track id or selector → the document's track id (the raw id first: the legacy tool took an engine id). */
async function previewTrack(action: string, raw: unknown): Promise<{ ok: true; trackId: string | undefined } | { ok: false; fail: OperationResult }> {
  const sel = str(raw);
  if (!sel) return { ok: true, trackId: undefined };
  const a = activeCoreDocument();
  if (a && findCoreTrack(a.doc.project, sel)) return { ok: true, trackId: sel };
  const t = await resolveTrack(action, sel);
  return t.ok ? { ok: true, trackId: t.trackId } : { ok: false, fail: t.fail };
}

function previewFailure(action: string, err: unknown): OperationResult {
  const msg = errorText(err);
  const code = err instanceof CoreExportError ? err.code : 'render_failed';
  return {
    success: false,
    action,
    message: msg,
    error: msg,
    ...(code === 'no_project' ? { remediation: mkRemediation('no_project_bound', { reason: msg, retryable: true }) } : {}),
    ...(code === 'scene_not_found' || code === 'empty_scene' ? { suggestion: 'Pass either sceneId or trackId.' } : {}),
  };
}

const renderPreview: Handler = async (params) => {
  const action = 'sas_render_preview';
  if (!activeCoreDocument()) return notLoaded(action);
  const tr = await previewTrack(action, params.trackId);
  if (!tr.ok) return tr.fail;
  let sceneId: string | undefined;
  if (str(params.sceneId)) {
    const s = await resolveScene(action, params.sceneId, () => notLoaded(action));
    if (!s.ok) return s.fail;
    sceneId = s.scene.id;
  }
  if (!sceneId && !tr.trackId) {
    return { success: false, action, message: 'getOrRender requires sceneId or trackId', error: 'getOrRender requires sceneId or trackId', suggestion: 'Pass either sceneId or trackId.' };
  }
  const { coreGetOrRenderPreview } = await import('../../services/core-scene-export');
  let p: Awaited<ReturnType<typeof coreGetOrRenderPreview>>;
  try {
    p = await coreGetOrRenderPreview({
      ...(tr.trackId ? { trackId: tr.trackId } : { sceneId }),
      refresh: params.refresh === true,
      ...(typeof params.bpm === 'number' ? { bpm: params.bpm } : {}),
      ...(typeof params.bars === 'number' ? { bars: params.bars } : {}),
    });
  } catch (err: unknown) {
    return previewFailure(action, err);
  }
  const what = params.sceneId ? `scene '${String(params.sceneId)}'` : `track '${String(params.trackId ?? 'unknown')}'`;
  return {
    success: true,
    action,
    message: `Previewed ${what}: ${p.summary}`,
    changes: {
      audio: {
        url: p.url,
        durationSeconds: p.durationSeconds,
        sampleRate: p.sampleRate,
        contentHash: p.contentHash,
        summary: p.summary,
        cacheHit: p.cacheHit,
        staleness: p.staleness,
        ...(p.warnings ? { warnings: p.warnings } : {}),
      },
      ...(params.sceneId ? { sceneId: params.sceneId } : {}),
      ...(params.trackId ? { trackId: params.trackId } : {}),
    },
  };
};

const audition: Handler = async (params) => {
  const action = 'sas_audition';
  const a = activeCoreDocument();
  if (!a) return notLoaded(action);
  const s = await resolveScene(action, params.sceneId, () => {
    const remediation = mkRemediation('no_active_scene');
    return { success: false, action, message: `Cannot sas audition: no active scene exists`, error: 'No active scene', remediation, suggestion: remediationToSuggestion(remediation) };
  });
  if (!s.ok) return s.fail;
  const tr = await previewTrack(action, params.trackId);
  if (!tr.ok) return tr.fail;
  const [{ coreGetOrRenderPreview }, { analyzeAudition, auditionReply, _internals }] = await Promise.all([
    import('../../services/core-scene-export'),
    import('../audition-tools'),
  ]);
  const analyses = _internals.normalizeAnalyses(params.analyses);
  let p: Awaited<ReturnType<typeof coreGetOrRenderPreview>>;
  try {
    p = await coreGetOrRenderPreview({ ...(tr.trackId ? { trackId: tr.trackId } : { sceneId: s.scene.id }), refresh: params.refresh === true });
  } catch (err: unknown) {
    const msg = errorText(err);
    return { success: false, action, message: `Render failed: ${msg}`, error: msg, remediation: mkRemediation('unknown', { retryable: false }) };
  }
  const analysis = await analyzeAudition(p.url, analyses);
  // The contract: the scene's key (none set: null, "could not check") and the project tempo, from the document.
  const doc = activeCoreDocument()?.doc ?? s.doc;
  const scene = findCoreScene(doc.project, p.sceneId)?.scene ?? s.scene;
  const reply = auditionReply(
    { url: p.url, contentHash: p.contentHash, durationSeconds: p.durationSeconds, cacheHit: p.cacheHit, summary: p.summary },
    analysis,
    { bpm: doc.project.tempo, key: scene.key?.tonic ?? null, mode: scene.key?.mode ?? null },
    scene.id,
    tr.trackId
  );
  // S-821: what the render named (a built-in passed through, a track's audio not heard) rides the verdict
  return p.warnings && p.warnings.length > 0 ? { ...reply, changes: { ...(reply.changes ?? {}), warnings: [...p.warnings] } } : reply;
};

export const CORE_EXPORT_TOOL_HANDLERS: Readonly<Record<string, Handler>> = {
  export_audio: exportAudio,
  export_track_audio: exportTrackAudio,
  export_midi_bundle: exportMidiBundle,
  scene_freeze: sceneFreeze,
  sas_render_preview: renderPreview,
  sas_audition: audition,
};
