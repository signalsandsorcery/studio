import { CORE_RECORDING_LATENCY_TOOL_HANDLERS } from './core-recording-latency-handlers';
import { coreStepLabel } from '../../services/core-step-labels';
import { CORE_RECORDING_CLIP_TOOL_HANDLERS } from './core-recording-clip-handlers';
import { CORE_RECORDING_READ_HANDLERS } from './core-recording-read-handlers';
import { CORE_PLANNING_READ_HANDLERS, type CorePlanningMetadata } from './core-planning-read-handlers';
import { CORE_COMPOSITION_HANDLERS } from './core-composition-handlers';
import { hasCoreMutationObserver, assertCoreMutationContinuation } from '../../services/core-mutation-evidence';
import { generateCoreTrack } from './core-generate-track-handler';
import { CORE_PROJECT_INTEGRITY_TOOL_HANDLERS } from './core-project-integrity-handlers';
/**
 * S-487 (L5 slice S4, doc 12 §2.4, §4): the agent tools' handlers on a project of the engine core.
 *
 * `ToolRegistry.execute` runs one of these INSTEAD of the tool's legacy handler when a core project is open and the
 * tool is classified `native` + `route: 'core'` (tool-core-classification.ts). The params are the legacy tool's
 * (the registry normalises them against its schema first), and the envelopes keep the legacy shapes where they can.
 *
 *   - Reads come from the S3 document store (`activeCoreDocument`), never the music DB or the engine's legacy lists.
 *   - Writes are intents (`submitCoreIntents` / `stepCore`, core-write-context.ts): one intent, or one
 *     `intent.batch` where the legacy code made a destructive two-step. Never the DB, never a project-state RPC.
 *   - Every write waits for the store to show its seq (read-your-writes), so the reply's `changes` and the next read
 *     agree.
 *   - Selectors resolve through the prerequisites helpers, which S3 routes to the document on core projects.
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { makeDomainEvent, type DomainEvent } from '../../../shared/types/domain-events';
import { activeCoreDocument, peekCoreDocumentStore } from '../../services/core-document-runtime';
import {
  TICKS_PER_QUARTER,
  coreScenes,
  coreTracks,
  findCoreScene,
  findCoreTrack,
  type CoreDocument,
  type CoreNote,
  type CoreScene,
} from '../../services/core-document';
import { randomUUID } from 'crypto';
import { META_REGISTRY, checkMetaValue } from '../../services/core-meta';
import { CORE_HISTORY_LIMIT_MAX, coreIntentClient, INTENT_SKIPPED, type CoreHistoryStep, type CoreIntent, type CoreWriteFailure } from '../../services/core-intents';
import { VIEW_MAY_LAG, currentCoreWrite, stepCore, submitCoreIntents, undoIsOwnWork } from '../../services/core-write-context';
import { takeBackNewTrack } from '../../services/core-step-take-back';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import { coreFailureResult, type CoreTargetKind } from '../lib/core-tool-result';
import { findSceneBySelector, findTrackBySelector } from '../lib/prerequisites';
import { dbToSlider, sliderToDb } from '../../../shared/utils/volume-conversion';
import { TRACK_LIST_UNOWNED, coreListUnownedTracks } from '../unowned-track-tools';
import { coreFreezeMarks } from '../../services/core-track-freeze';
import { CORE_APP_DATA_TOOL_HANDLERS } from './core-app-data-handlers';
import { CORE_LYRICS_TOOL_HANDLERS } from './core-lyrics-handlers';
import { CORE_ARRANGEMENT_TOOL_HANDLERS } from './core-arrangement-handlers';
import { CORE_ARRANGEMENT_EDIT_TOOL_HANDLERS } from './core-arrangement-edit-handlers';
import { CORE_SONG_PUBLISH_TOOL_HANDLERS } from './core-song-publish';
import { CORE_SONG_VISUALS_TOOL_HANDLERS } from './core-song-visuals';
import { CORE_SONG_TRANSITION_TOOL_HANDLERS } from './core-song-transitions';
import { CORE_TRANSPORT_TOOL_HANDLERS } from './core-transport-handlers';
import { CORE_EDITOR_TOOL_HANDLERS } from './core-editor-handlers';
import { CORE_API_GAP_TOOL_HANDLERS } from './core-api-gap-handlers';
import { CORE_SET_ASIDE_TOOL_HANDLERS } from './core-set-aside-handlers';
import { CORE_SAMPLE_TOOL_HANDLERS } from './core-sample-handlers';
import { CORE_CLIP_EDIT_TOOL_HANDLERS } from './core-clip-edit-handlers';
import { CORE_ANIMATE_TOOL_HANDLERS } from './core-animate-handlers';
import { CORE_UI_PARITY_TOOL_HANDLERS } from './core-ui-parity-handlers';
import { CORE_SCENE_COPY_TOOL_HANDLERS } from './core-scene-copy-handlers';
import { CORE_DECK_TOOL_HANDLERS } from './core-deck-handlers';
import { CORE_SCENE_LOOP_TOOL_HANDLERS } from './core-scene-loop-handlers';
import { CORE_PERF_DECK_TOOL_HANDLERS } from './core-perf-deck-handlers';
import { CORE_PLUGIN_PARAM_TOOL_HANDLERS } from './core-plugin-param-handlers';
import { CORE_FX_TOOL_HANDLERS } from './core-fx-tool-handlers';
import { CORE_INSTRUMENT_TOOL_HANDLERS } from './core-instrument-tool-handlers';
import { CORE_PRESET_TOOL_HANDLERS } from './core-preset-tool-handlers';
import { CORE_SOUND_HISTORY_TOOL_HANDLERS } from './core-sound-history-handlers';
import { CORE_FREEZE_TOOL_HANDLERS } from './core-freeze-handlers';
import { CORE_EXPORT_TOOL_HANDLERS } from './core-export-handlers';
import { CORE_PANEL_DUPLICATE_HANDLERS } from './core-panel-duplicate-handler';
import { CORE_TRACK_IMPORT_TOOL_HANDLERS } from './core-track-import-handlers';
import { CORE_PANEL_GROUP_TOOL_HANDLERS } from './core-panel-group-handlers';
import { CORE_TRANSITION_TOOL_HANDLERS } from './core-transition-handlers';
import { coreTransitionInspection } from '../../services/core-transitions';
import { CORE_TEXTURE_TOOL_HANDLERS } from './core-texture-handlers';
import { CORE_RISER_TOOL_HANDLERS } from './core-riser-handler';
import { CORE_ANCHOR_MIX_TOOL_HANDLERS } from './core-anchor-mix-handler';
import { CORE_GENERATION_TOOL_HANDLERS } from './core-generation-handlers';
import { CORE_REVISE_TOOL_HANDLERS } from './core-revise-handlers';
import { CORE_PLAN_APPLY_HANDLERS } from './core-plan-apply-handler';
import { CORE_ROLE_SAMPLE_TOOL_HANDLERS } from './core-track-role-sample-handlers';
import { CORE_ALT_TRACK_TOOL_HANDLERS } from './core-alt-track-handlers';
import { CORE_MIDI_TRANSFORM_TOOL_HANDLERS } from './core-midi-transform';
import { CORE_RENDER_TOOL_HANDLERS } from './core-render-handlers';
import { CORE_GOAL_TOOL_HANDLERS } from './core-goal-handlers';
import { coreTrackRole } from '../../services/core-meta';
import { TEMPO_MAX_BPM, TEMPO_MIN_BPM, isTempoInRange, tempoRangeDetails, tempoRangeMessage } from '../../../shared/constants/tempo-range';

export type CoreToolHandler = (params: Record<string, unknown>, metadata?: CorePlanningMetadata) => Promise<OperationResult>;

const NOT_LOADED = 'The project document is not loaded yet.';

/** The core's level bounds (`mix.setLevel` `levelDb`: −60..+6). */
const LEVEL_MIN_DB = -60;
const LEVEL_MAX_DB = 6;
const DEFAULT_SCENE_BARS = 4;
/** The legacy tools' contracts (tools/midi-clip-tools.ts), matched exactly (red team S6). */
const DEFAULT_VELOCITY = 96;
const WRITE_NOTE_CAP = 4000;
const READ_NOTE_PAYLOAD_CAP = 2000;

function notLoaded(action: string): OperationResult {
  return {
    success: false,
    action,
    message: NOT_LOADED,
    error: 'project_not_loaded',
    remediation: mkRemediation('no_project_bound', { reason: NOT_LOADED, fix: 'Wait for the project to finish opening, then retry.', retryable: true }),
  };
}

function invalid(action: string, error: string, fix: string): OperationResult {
  return { success: false, action, message: error, error, remediation: mkRemediation('validation_failed', { reason: error, fix, retryable: false }) };
}

function docOf(action: string): { doc: CoreDocument } | { fail: OperationResult } {
  const a = activeCoreDocument();
  return a ? { doc: a.doc } : { fail: notLoaded(action) };
}

/** A landed write: its seq, and whether the store showed it within the read-your-writes bound (red team B2). */
interface Landed {
  seq: number;
  caughtUp?: boolean;
}

function ok(action: string, message: string, changes: Record<string, unknown>, events: DomainEvent[] = [], w?: Landed): OperationResult {
  const lag = w?.caughtUp === false ? { viewMayLag: true, note: VIEW_MAY_LAG } : {};
  return {
    success: true,
    action,
    message,
    changes: { ...changes, ...(w !== undefined ? { coreSeq: w.seq } : {}), ...lag },
    ...(events.length > 0 ? { events } : {}),
  };
}

type Written = { ok: true; seq: number; changed: boolean; caughtUp: boolean; result: Record<string, string> };

/** Submit, or the mapped refusal. */
async function write(action: string, intents: readonly CoreIntent[], target: CoreTargetKind): Promise<Written | { ok: false; fail: OperationResult; failure: CoreWriteFailure }> {
  const r = await submitCoreIntents(intents);
  if (!r.ok) return { ok: false, fail: coreFailureResult(action, r as CoreWriteFailure, target), failure: r as CoreWriteFailure };
  return { ok: true, seq: r.data.seq, changed: r.data.changed, caughtUp: r.data.caughtUp, result: r.data.result };
}

/** A refusal that says the document the handler read was stale: re-read it and build the write again (once). */
function staleRead(f: CoreWriteFailure): boolean {
  const kind = typeof f.details === 'object' && f.details !== null ? (f.details as Record<string, unknown>).kind : undefined;
  return f.errorCode === 'SEQ_CONFLICT' || (f.errorCode === 'NOT_FOUND' && kind === 'note');
}

/** Re-read the snapshot (and drop the clip cache) before a rebuild. */
async function rereadDocument(): Promise<void> {
  const store = peekCoreDocumentStore();
  if (store?.getDocument()) await store.resync();
}

/**
 * What a builder read and what it would send. `fingerprint` is the part of the document the write depends on (the
 * notes it replaces, the track order it permutes); `describe` says how it changed for the agent (re-read NS2).
 */
/** How often one call reads the song before it gives up on writers that never stop. */
const READS = 5;

type Built<M> = { intents: CoreIntent[]; meta: M; fingerprint?: string; describe?: (was: string, now: string) => string } | { fail: OperationResult };

/**
 * A read-then-write (red team S4, re-read NS2): build the intents from the document held now and send them with
 * `baseSeq` = that document's seq (or the caller's own `baseSeq`), so a concurrent edit is refused (`SEQ_CONFLICT`),
 * never merged. A stale read (SEQ_CONFLICT, or a note the remove list named that is gone) is read again, up to
 * {@link READS} reads in all (a panel saves its settings in several writes in a row):
 *   - when the part this write depends on is unchanged (the conflict was elsewhere in the document), it rebuilds and
 *     sends again;
 *   - when it changed, the write is refused `concurrent_mutation_rejected` with the other edit described: a
 *     detected concurrent edit is never overwritten;
 *   - a caller's own `baseSeq` (it read the document itself) is never rebuilt: its conflict is reported.
 */
async function writeFromDocument<M>(
  action: string,
  target: CoreTargetKind,
  build: (doc: CoreDocument) => Promise<Built<M>>,
  callerBaseSeq?: number
): Promise<(Written & { meta: M }) | { ok: true; noop: true; meta: M } | { ok: false; fail: OperationResult; failure?: CoreWriteFailure }> {
  let first: string | undefined;
  for (let attempt = 0; ; attempt++) {
    const d = docOf(action);
    if ('fail' in d) return { ok: false, fail: d.fail };
    const b = await build(d.doc);
    assertCoreMutationContinuation();
    if ('fail' in b) return { ok: false, fail: b.fail };
    if (attempt === 0) first = b.fingerprint;
    else if (b.fingerprint !== first) {
      const what = b.describe && first !== undefined && b.fingerprint !== undefined ? b.describe(first, b.fingerprint) : 'what this call read changed';
      const reason = `Another edit landed while this call ran: ${what}. Nothing was written.`;
      return {
        ok: false,
        fail: {
          success: false,
          action,
          message: `'${action}' refused: ${reason}`,
          error: 'concurrent_mutation_rejected',
          remediation: mkRemediation('concurrent_mutation_rejected', { reason, fix: 'Re-read it, then decide whether to apply your change on top of the other edit.', retryable: true }),
        },
      };
    }
    if (b.intents.length === 0) return { ok: true, noop: true, meta: b.meta };
    const base = attempt === 0 && callerBaseSeq !== undefined ? callerBaseSeq : d.doc.seq;
    // S-504 r3 (N3): the held document's seq goes with its open's epoch (an agent's own baseSeq has none to pair).
    const ownRead = !(attempt === 0 && callerBaseSeq !== undefined);
    const r = await submitCoreIntents(b.intents, { baseSeq: base, ...(ownRead ? { baseEpoch: d.doc.openEpoch } : {}) });
    if (r.ok) return { ok: true, seq: r.data.seq, changed: r.data.changed, caughtUp: r.data.caughtUp, result: r.data.result, meta: b.meta };
    const failure = r as CoreWriteFailure;
    // A stale read is a refusal: nothing was written, so a job (whose outcomes are kept) may read again as well.
    if (attempt >= READS - 1 || callerBaseSeq !== undefined || !staleRead(failure)) {
      return { ok: false, fail: coreFailureResult(action, failure, target), failure };
    }
    await rereadDocument();
  }
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

function sceneSummary(s: CoreScene, deckId: string): Record<string, unknown> {
  return {
    id: s.id,
    name: s.name,
    deck: deckId,
    bars: s.lengthBars,
    timeSignature: `${s.meter.num}/${s.meter.den}`,
    trackCount: s.tracks.length,
    muted: s.muted,
    kind: s.kind.type,
  };
}

function trackSummary(doc: CoreDocument, trackId: string): Record<string, unknown> | null {
  const place = findCoreTrack(doc.project, trackId);
  if (!place) return null;
  const t = place.track;
  return {
    id: t.id,
    name: t.name,
    role: coreTrackRole(t),
    sceneId: place.scene.id,
    sceneName: place.scene.name,
    muted: t.muted,
    soloed: t.soloed,
    volumeDb: t.levelDb,
    volume: dbToSlider(t.levelDb),
    pan: t.pan,
    busId: t.busId,
    clipId: t.clipId,
    plugins: t.chain.length,
  };
}

/**
 * Track summaries with each track's freeze mark (`frozen`, `stale`, `staleReasons`): what every track list answers,
 * for every track whoever made it. A list with nothing frozen costs no read.
 */
async function trackSummaries(doc: CoreDocument, trackIds: readonly string[]): Promise<Array<Record<string, unknown>>> {
  const marks = await coreFreezeMarks(doc);
  const out: Array<Record<string, unknown>> = [];
  for (const id of trackIds) {
    const summary = trackSummary(doc, id);
    if (summary) out.push({ ...summary, ...(marks.get(id) ?? { frozen: false, stale: false, staleReasons: [] }) });
  }
  return out;
}

function parseMeter(ts: string): { num: number; den: number } | null {
  const m = /^(\d+)\/(\d+)$/.exec(ts.trim());
  if (!m) return null;
  return { num: Number(m[1]), den: Number(m[2]) };
}

/** The active loop-a scene, else the first one. */
function focusScene(doc: CoreDocument): CoreScene | null {
  const active = doc.session.decks['loop-a'].activeSceneId;
  const all = coreScenes(doc.project);
  return all.find((s) => s.scene.id === active)?.scene ?? all[0]?.scene ?? null;
}

// ---------------------------------------------------------------------------------------------------------------
// Scenes
// ---------------------------------------------------------------------------------------------------------------

const sceneCreate: CoreToolHandler = async (params) => {
  const action = 'scene_create';
  const d = docOf(action);
  if ('fail' in d) return d.fail;
  const name = str(params.name);
  if (!name) return invalid(action, 'name is required', 'Pass a scene name.');
  if (Array.isArray(params.dependsOn) && params.dependsOn.length > 0) {
    return invalid(action, 'dependsOn is not available on core projects', 'Create the scene once its dependencies finished.');
  }
  const bars = params.barLength === undefined ? DEFAULT_SCENE_BARS : Number(params.barLength);
  const focus = focusScene(d.doc);
  const meter = typeof params.timeSignature === 'string' ? parseMeter(params.timeSignature) : (focus?.meter ?? d.doc.project.meter);
  if (!meter) return invalid(action, `timeSignature must be "N/D", got ${String(params.timeSignature)}`, 'Pass e.g. "4/4".');
  // Red team S3: the app mints the scene's id, so a create whose fate is unknown (a timeout, a link drop) or that the
  // core already applied (`ID_IN_USE` on a replay) is recognised by that id instead of creating a second scene.
  const sceneId = randomUUID();
  // S-658 follow-up: the scene's colour is D23's `meta['app.color']`, carried in the inserted scene itself (as a
  // track.insert carries its `app.owner`).
  const color = typeof params.color === 'string' && params.color.trim() !== '' ? params.color.trim() : null;
  if (color) {
    const c = checkMetaValue(META_REGISTRY.scene.color, color);
    if (!c.ok) return invalid(action, `color: ${c.error}`, 'Pass a colour such as "#ff8800".');
  }
  const scene = { id: sceneId, name, lengthBars: bars, meter, levelDb: 0, muted: false, buses: [], tracks: [], ...(color ? { meta: { [META_REGISTRY.scene.color]: color } } : {}) };
  const changes = { sceneId, name, barLength: bars, timeSignature: `${meter.num}/${meter.den}`, ...(color ? { color } : {}) };
  const events = [makeDomainEvent('scene:created', { sceneId, name })];
  // Re-read N11: the append index comes from the document read now, sent with its baseSeq (a concurrent scene
  // insert or delete re-reads and rebuilds once, never an out-of-range index).
  const w = await writeFromDocument<null>(action, 'scene', async (doc) => {
    const loopA = doc.project.decks.find((x) => x.id === 'loop-a');
    return { intents: [{ command: 'scene.insert', params: { deckId: 'loop-a', index: loopA?.scenes.length ?? 0, clips: [], scene } }], meta: null };
  });
  if (!w.ok) {
    const code = w.failure?.errorCode;
    if (!hasCoreMutationObserver() && (code === 'ID_IN_USE' || code === 'UNCERTAIN' || code === 'RPC_TIMEOUT')) {
      await rereadDocument();
      const held = activeCoreDocument()?.doc;
      if (held && findCoreScene(held.project, sceneId)) {
        // N2: the create's own seq is not known here, so no coreSeq is claimed (and none is added to coreSeqs).
        return ok(action, `Scene '${name}' is in the project (the create had already applied)`, { ...changes, alreadyApplied: true }, events);
      }
    }
    return w.fail;
  }
  return ok(action, `Created scene '${name}' (${bars} bars, ${meter.num}/${meter.den})`, changes, events, 'noop' in w ? undefined : w);
};

async function resolveScene(
  action: string,
  selector: unknown
): Promise<{ ok: true; doc: CoreDocument; scene: CoreScene } | { ok: false; fail: OperationResult }> {
  const d = docOf(action);
  if ('fail' in d) return { ok: false, fail: d.fail };
  const sel = str(selector);
  let sceneId: string | undefined;
  if (sel) {
    const found = await findSceneBySelector(sel, action);
    if (!found.ok) return { ok: false, fail: found.errorResult };
    sceneId = found.sceneId;
  } else {
    sceneId = focusScene(d.doc)?.id;
  }
  const place = sceneId ? findCoreScene(d.doc.project, sceneId) : null;
  if (!place) {
    return {
      ok: false,
      fail: {
        success: false,
        action,
        message: `Scene not found: ${sel ?? '(active scene)'}`,
        error: 'scene_not_found',
        remediation: mkRemediation('scene_not_found'),
      },
    };
  }
  return { ok: true, doc: d.doc, scene: place.scene };
}

const sceneDelete: CoreToolHandler = async (params) => {
  const action = 'scene_delete';
  const s = await resolveScene(action, params.sceneId);
  if (!s.ok) return s.fail;
  // S-658 follow-up (v1's rule, scene-service deleteSceneWithEngine): the scene deck A plays is stopped first, so its
  // audio never outlives the scene. A stop of a deck that is not playing changes nothing.
  if (s.doc.session.decks['loop-a'].activeSceneId === s.scene.id) {
    try {
      const { coreDeckStop } = await import('../../services/core-deck-play');
      const stopped = await coreDeckStop('loop-a');
      if (!stopped.success) console.warn(`[scene_delete] deck A did not stop before the delete: ${stopped.error ?? 'unknown'}`);
    } catch (err: unknown) {
      // Best effort, as v1's: the delete goes on (the core's own refusals, e.g. SCENE_IN_USE, still answer).
      console.warn(`[scene_delete] deck A did not stop before the delete: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const w = await write(action, [{ command: 'scene.remove', params: { sceneId: s.scene.id } }], 'scene');
  if (!w.ok) return w.fail;
  return ok(action, `Deleted scene '${s.scene.name}'`, { sceneId: s.scene.id, name: s.scene.name }, [makeDomainEvent('scene:deleted', { sceneId: s.scene.id })], w);
};

const sceneRename: CoreToolHandler = async (params) => {
  const action = 'scene_rename';
  const newName = str(params.newName);
  if (!newName) return invalid(action, 'newName is required', 'Pass the new scene name.');
  const s = await resolveScene(action, params.sceneId);
  if (!s.ok) return s.fail;
  const w = await write(action, [{ command: 'scene.rename', params: { sceneId: s.scene.id, name: newName } }], 'scene');
  if (!w.ok) return w.fail;
  return ok(
    action,
    `Renamed scene '${s.scene.name}' → '${newName}'`,
    { sceneId: s.scene.id, oldName: s.scene.name, newName },
    [makeDomainEvent('scene:renamed', { sceneId: s.scene.id, oldName: s.scene.name, newName })],
    w
  );
};

const sceneSetBars: CoreToolHandler = async (params) => {
  const action = 'scene_set_bars';
  const bars = Number(params.barLength);
  if (!Number.isInteger(bars) || bars < 1) return invalid(action, `barLength must be a positive integer, got ${String(params.barLength)}`, 'Pass 2, 4, 8 or 16.');
  const s = await resolveScene(action, params.sceneId);
  if (!s.ok) return s.fail;
  const sceneId = s.scene.id;
  const name = s.scene.name;
  let previous = s.scene.lengthBars;
  // A scene may change length at any time. Its tracks and notes are kept (the engine cuts what is past the end when it
  // plays), and its chords are cleared in the same step, so one undo brings back the length and the chords.
  let cleared = false;
  const w = await writeFromDocument<null>(action, 'scene', async (doc) => {
    const scene = findCoreScene(doc.project, sceneId)?.scene;
    if (!scene) return { fail: { success: false, action, message: `Scene not found: ${name}`, error: 'scene_not_found', remediation: mkRemediation('scene_not_found') } };
    previous = scene.lengthBars;
    cleared = scene.lengthBars !== bars && scene.chords.segments.length > 0;
    return {
      intents: [{ command: 'scene.setLength', params: { sceneId, bars } }],
      meta: null,
      fingerprint: `${scene.lengthBars}:${scene.chords.segments.length}`,
      describe: (was: string, now: string): string => `scene '${name}' went from ${was.split(':')[0]} to ${now.split(':')[0]} bars, ${now.split(':')[1]} chord(s)`,
    };
  });
  if (!w.ok) return w.fail;
  return ok(
    action,
    `Scene '${name}' is ${bars} bars${cleared ? '. Its chords were cleared for the new length; undo brings them back' : ''}`,
    { sceneId, barLength: bars, previous, chordProgressionCleared: cleared },
    [makeDomainEvent('scene:bars-changed', { sceneId, bars, ...(cleared ? { chordsCleared: true } : {}) })],
    'noop' in w ? undefined : w
  );
};

const sceneSetTimeSignature: CoreToolHandler = async (params) => {
  const action = 'scene_set_time_signature';
  const meter = typeof params.timeSignature === 'string' ? parseMeter(params.timeSignature) : null;
  if (!meter) return invalid(action, `timeSignature must be "N/D", got ${String(params.timeSignature)}`, 'Pass e.g. "3/4".');
  const s = await resolveScene(action, params.sceneId);
  if (!s.ok) return s.fail;
  const sceneId = s.scene.id;
  const name = s.scene.name;
  // The lock check reads the document; baseSeq makes the write refuse if a track arrived since (red team S4).
  const w = await writeFromDocument<null>(action, 'scene', async (doc) => {
    const scene = findCoreScene(doc.project, sceneId)?.scene;
    if (!scene) return { fail: { success: false, action, message: `Scene not found: ${name}`, error: 'scene_not_found', remediation: mkRemediation('scene_not_found') } };
    if (scene.tracks.length > 0 && (scene.meter.num !== meter.num || scene.meter.den !== meter.den)) {
      return { fail: invalid(action, `Scene '${name}' has tracks: its time signature is locked`, 'Set the time signature on an empty scene.') };
    }
    return {
      intents: [{ command: 'scene.setMeter', params: { sceneId, num: meter.num, den: meter.den } }],
      meta: null,
      fingerprint: `${scene.tracks.length}:${scene.meter.num}/${scene.meter.den}`,
      describe: (was: string, now: string): string => `scene '${name}' went from ${was.split(':')[0]} to ${now.split(':')[0]} track(s), meter ${now.split(':')[1]}`,
    };
  });
  if (!w.ok) return w.fail;
  const timeSignature = `${meter.num}/${meter.den}`;
  return ok(action, `Scene '${name}' is in ${timeSignature}`, { sceneId, timeSignature }, [makeDomainEvent('scene:time-signature-changed', { sceneId, timeSignature })], 'noop' in w ? undefined : w);
};

const sceneSetMute: CoreToolHandler = async (params) => {
  const action = 'scene_set_mute';
  if (typeof params.mute !== 'boolean') return invalid(action, 'mute must be true or false', 'Pass mute=true or mute=false.');
  const s = await resolveScene(action, params.sceneId);
  if (!s.ok) return s.fail;
  const w = await write(action, [{ command: 'mix.setMute', params: { strip: s.scene.id, muted: params.mute } }], 'scene');
  if (!w.ok) return w.fail;
  return ok(action, `Scene '${s.scene.name}' ${params.mute ? 'muted' : 'unmuted'}`, { sceneId: s.scene.id, muted: params.mute }, [makeDomainEvent('scene:mute-changed', { sceneId: s.scene.id, muted: params.mute })], w);
};

const sceneGetAll: CoreToolHandler = async () => {
  const action = 'scene_get_all';
  const d = docOf(action);
  if ('fail' in d) return d.fail;
  const scenes = coreScenes(d.doc.project).map((p) => sceneSummary(p.scene, p.deckId));
  return ok(action, `${scenes.length} scene(s)`, { scenes, activeSceneId: d.doc.session.decks['loop-a'].activeSceneId, seq: d.doc.seq });
};

const sceneGetTracks: CoreToolHandler = async (params) => {
  const action = 'scene_get_tracks';
  const s = await resolveScene(action, params.sceneId);
  if (!s.ok) return s.fail;
  const tracks = await trackSummaries(s.doc, s.scene.tracks.map((t) => t.id));
  return ok(action, `${tracks.length} track(s) in '${s.scene.name}'`, { sceneId: s.scene.id, sceneName: s.scene.name, tracks });
};

const sceneGetBars: CoreToolHandler = async (params) => {
  const action = 'scene_get_bars';
  const s = await resolveScene(action, params.sceneId);
  if (!s.ok) return s.fail;
  return ok(action, `'${s.scene.name}' is ${s.scene.lengthBars} bars`, { sceneId: s.scene.id, bars: s.scene.lengthBars, timeSignature: `${s.scene.meter.num}/${s.scene.meter.den}` });
};

const sceneFindByName: CoreToolHandler = async (params) => {
  const action = 'scene_find_by_name';
  const name = str(params.name);
  if (!name) return invalid(action, 'name is required', 'Pass a scene name or part of one.');
  const s = await resolveScene(action, name);
  if (!s.ok) return s.fail;
  const place = findCoreScene(s.doc.project, s.scene.id);
  return ok(action, `Found scene '${s.scene.name}'`, { scene: sceneSummary(s.scene, place?.deckId ?? 'loop-a') });
};

// ---------------------------------------------------------------------------------------------------------------
// Tracks and mix
// ---------------------------------------------------------------------------------------------------------------

async function resolveTrack(
  action: string,
  selector: unknown
): Promise<{ ok: true; doc: CoreDocument; trackId: string; trackName: string } | { ok: false; fail: OperationResult }> {
  const d = docOf(action);
  if ('fail' in d) return { ok: false, fail: d.fail };
  const sel = str(selector);
  if (!sel) return { ok: false, fail: invalid(action, 'a track selector is required', 'Pass the track name or id.') };
  const found = await findTrackBySelector(sel, action);
  if (!found.ok) return { ok: false, fail: found.errorResult };
  const a = activeCoreDocument();
  if (!a || !findCoreTrack(a.doc.project, found.trackId)) {
    return { ok: false, fail: { success: false, action, message: `Track not found: ${sel}`, error: 'track_not_found', remediation: mkRemediation('track_not_found') } };
  }
  return { ok: true, doc: a.doc, trackId: found.trackId, trackName: found.trackName };
}

const listTracks: CoreToolHandler = async () => {
  const action = 'dsl_list_tracks';
  const d = docOf(action);
  if ('fail' in d) return d.fail;
  const tracks = await trackSummaries(d.doc, coreTracks(d.doc.project).map((p) => p.track.id));
  return ok(action, `${tracks.length} track(s)`, { tracks, count: tracks.length });
};

const trackDelete: CoreToolHandler = async (params) => {
  const action = 'dsl_track_delete';
  const t = await resolveTrack(action, params.trackId);
  if (!t.ok) return t.fail;
  const sceneId = findCoreTrack(t.doc.project, t.trackId)?.scene.id;
  const back = await takeBackNewTrack(t.trackId);
  const w = back ? { ok: true as const, ...back, changed: true, result: {} } : await write(action, [{ command: 'track.remove', params: { trackId: t.trackId } }], 'track');
  if (!w.ok) return w.fail;
  return ok(action, `Deleted track '${t.trackName}'`, { trackId: t.trackId, trackName: t.trackName }, [makeDomainEvent('track:deleted', { trackId: t.trackId, ...(sceneId ? { sceneId } : {}) })], w);
};

const trackMute: CoreToolHandler = async (params) => {
  const action = 'dsl_track_mute';
  if (typeof params.mute !== 'boolean') return invalid(action, 'mute must be true or false', 'Pass mute=true or mute=false.');
  const t = await resolveTrack(action, params.trackId);
  if (!t.ok) return t.fail;
  const w = await write(action, [{ command: 'mix.setMute', params: { strip: t.trackId, muted: params.mute } }], 'track');
  if (!w.ok) return w.fail;
  return ok(action, `'${t.trackName}' ${params.mute ? 'muted' : 'unmuted'}`, { trackId: t.trackId, trackName: t.trackName, muted: params.mute }, [makeDomainEvent('track:mute-changed', { trackId: t.trackId, muted: params.mute })], w);
};

const trackSolo: CoreToolHandler = async (params) => {
  const action = 'dsl_track_solo';
  if (typeof params.solo !== 'boolean') return invalid(action, 'solo must be true or false', 'Pass solo=true or solo=false.');
  const t = await resolveTrack(action, params.trackId);
  if (!t.ok) return t.fail;
  const w = await write(action, [{ command: 'mix.setSolo', params: { strip: t.trackId, soloed: params.solo } }], 'track');
  if (!w.ok) return w.fail;
  return ok(action, `'${t.trackName}' solo ${params.solo ? 'on' : 'off'}`, { trackId: t.trackId, trackName: t.trackName, soloed: params.solo }, [makeDomainEvent('track:solo-changed', { trackId: t.trackId, soloed: params.solo })], w);
};

const trackVolume: CoreToolHandler = async (params) => {
  const action = 'dsl_track_volume';
  const volume = Number(params.volume);
  if (!Number.isFinite(volume) || volume < 0 || volume > 1) {
    return invalid(action, `volume must be a number in [0, 1] — got ${String(params.volume)}`, 'Use a normalized fader value, e.g. 0.5 for half-volume, 1.0 for unity.');
  }
  const t = await resolveTrack(action, params.trackId);
  if (!t.ok) return t.fail;
  const raw = sliderToDb(volume);
  const levelDb = Number.isFinite(raw) ? Math.min(LEVEL_MAX_DB, Math.max(LEVEL_MIN_DB, raw)) : LEVEL_MIN_DB;
  const w = await write(action, [{ command: 'mix.setLevel', params: { strip: t.trackId, levelDb } }], 'track');
  if (!w.ok) return w.fail;
  return ok(
    action,
    `'${t.trackName}' volume → ${(volume * 100).toFixed(0)}% (${levelDb.toFixed(1)} dB)`,
    { trackName: t.trackName, trackId: t.trackId, volume, volumeDb: levelDb, persisted: true },
    [makeDomainEvent('track:volume-changed', { trackId: t.trackId, volume })],
    w
  );
};

const trackPan: CoreToolHandler = async (params) => {
  const action = 'dsl_track_pan';
  const pan = Number(params.pan);
  if (!Number.isFinite(pan) || pan < -1 || pan > 1) return invalid(action, `pan must be a number in [-1, 1] — got ${String(params.pan)}`, 'Use -1 (left) to 1 (right), 0 = centre.');
  const t = await resolveTrack(action, params.trackId);
  if (!t.ok) return t.fail;
  const w = await write(action, [{ command: 'mix.setPan', params: { strip: t.trackId, pan } }], 'track');
  if (!w.ok) return w.fail;
  return ok(action, `'${t.trackName}' pan → ${pan}`, { trackId: t.trackId, trackName: t.trackName, pan, persisted: true }, [makeDomainEvent('track:pan-changed', { trackId: t.trackId, pan })], w);
};

const trackRename: CoreToolHandler = async (params) => {
  const action = 'dsl_track_rename';
  const name = str(params.name);
  if (!name) return invalid(action, 'name is required', 'Pass the new track name.');
  const t = await resolveTrack(action, params.trackId);
  if (!t.ok) return t.fail;
  const w = await write(action, [{ command: 'track.rename', params: { trackId: t.trackId, name } }], 'track');
  if (!w.ok) return w.fail;
  return ok(action, `Renamed '${t.trackName}' → '${name}'`, { trackId: t.trackId, oldName: t.trackName, newName: name }, [makeDomainEvent('track:renamed', { trackId: t.trackId, displayName: name })], w);
};

/**
 * `track_reorder`, the legacy contract (tools/track-operations.ts; red team S7): 2+ selectors; a PARTIAL list is fine:
 * the named tracks go first in the given order, the unnamed ones keep their relative order below. Every named track
 * must be in one scene. On a core project this is the document's track order (what plays and renders), not only the
 * panel rows. One `intent.batch` of `track.move`s (one seq, one undo step), sent with `baseSeq` (red team S4).
 */
const trackReorder: CoreToolHandler = async (params) => {
  const action = 'track_reorder';
  const sels = Array.isArray(params.tracks) ? params.tracks.filter((s): s is string => typeof s === 'string' && s.trim() !== '') : [];
  if (sels.length < 2) {
    return {
      success: false,
      action,
      message: 'track_reorder needs at least two track selectors',
      error: 'too few tracks',
      suggestion: 'Pass tracks=["Kick","Snare",…] — the desired top-to-bottom order.',
    };
  }
  const ids: string[] = [];
  for (const sel of sels) {
    const t = await resolveTrack(action, sel);
    if (!t.ok) return t.fail;
    if (ids.includes(t.trackId)) return invalid(action, `'${sel}' is named twice`, 'Name each track once.');
    ids.push(t.trackId);
  }
  const w = await writeFromDocument<{ sceneId: string; sceneName: string; order: string[] }>(action, 'track', async (doc) => {
    const places = ids.map((id) => findCoreTrack(doc.project, id));
    const scene = places[0]?.scene;
    if (!scene || places.some((p) => !p || p.scene.id !== scene.id)) {
      return { fail: { ...invalid(action, 'The named tracks live in different scenes — row order is per scene.', 'Reorder the tracks of one scene at a time.'), remediation: mkRemediation('unsupported_value', { reason: 'The named tracks live in different scenes — row order is per scene.', fix: 'Reorder the tracks of one scene at a time.' }) } };
    }
    const current = scene.tracks.map((t) => t.id);
    const order = [...ids, ...current.filter((id) => !ids.includes(id))];
    const meta = { sceneId: scene.id, sceneName: scene.name, order };
    if (order.every((id, i) => id === current[i])) return { intents: [], meta };
    // Moves applied in turn: placing order[i] at index i, in order, yields `order` whatever the moves before it did
    // (`track.move`'s index is the position once the track has left its old place, command.rs).
    // S-509 F1: `busId` is a REQUIRED key of `track.move` (command.rs `o.opt_uuid("busId")`: a uuid or null, never
    // absent), so a track outside a bus sends `busId: null` (it stays outside); an absent key is INVALID_PARAMS.
    const intents: CoreIntent[] = order.map((id, index) => {
      const t = scene.tracks.find((x) => x.id === id);
      return { command: 'track.move', params: { trackId: id, sceneId: scene.id, index, busId: t?.busId ?? null } };
    });
    const fingerprint = current.join(',');
    return { intents, meta, fingerprint, describe: (): string => `the tracks of '${scene.name}' were added, removed or reordered` };
  });
  if (!w.ok) return w.fail;
  const changes = { sceneId: w.meta.sceneId, panels: [], order: w.meta.order };
  if ('noop' in w) return ok(action, 'The tracks are already in that order', changes);
  return ok(action, `Reordered '${w.meta.sceneName}': ${ids.length} named track(s) first (the project's track order)`, changes, [], w);
};

// ---------------------------------------------------------------------------------------------------------------
// Tempo
// ---------------------------------------------------------------------------------------------------------------

const setTempo: CoreToolHandler = async (params) => {
  const action = 'transport_set_tempo'; // the legacy tool's action name, kept
  const bpm = Number(params.bpm);
  // One range, one message (shared/constants/tempo-range.ts; the core refuses the same as TEMPO_OUT_OF_RANGE).
  if (!isTempoInRange(bpm)) {
    return {
      success: false,
      action,
      message: tempoRangeMessage(params.bpm),
      error: 'BPM out of range',
      errorDetails: tempoRangeDetails(params.bpm),
      remediation: mkRemediation('unsupported_value', {
        reason: `A project's tempo is ${TEMPO_MIN_BPM}–${TEMPO_MAX_BPM} BPM.`,
        fix: `Choose a BPM from ${TEMPO_MIN_BPM} to ${TEMPO_MAX_BPM} (for a faster feel, halve it and write double-time parts).`,
        retryable: false,
      }),
    };
  }
  const d = docOf(action);
  if ('fail' in d) return d.fail;
  const oldTempo = d.doc.project.tempo;
  const w = await write(action, [{ command: 'project.setTempo', params: { bpm } }], 'project');
  if (!w.ok) return w.fail;
  return ok(action, `Set tempo to ${bpm} BPM`, { old_tempo: oldTempo, new_tempo: bpm, bpm }, [makeDomainEvent('bpm:changed', { bpm })], w);
};

const getTempoInfo: CoreToolHandler = async () => {
  const action = 'dsl_get_tempo_info';
  const d = docOf(action);
  if ('fail' in d) return d.fail;
  const focus = focusScene(d.doc);
  const meter = focus?.meter ?? d.doc.project.meter;
  return ok(action, `${d.doc.project.tempo} BPM, ${meter.num}/${meter.den}`, {
    bpm: d.doc.project.tempo,
    timeSignature: `${meter.num}/${meter.den}`,
    numerator: meter.num,
    denominator: meter.den,
  });
};

// ---------------------------------------------------------------------------------------------------------------
// MIDI
// ---------------------------------------------------------------------------------------------------------------

/** Ticks → quarter-note beats (the legacy tools' unit). */
function beats(ticks: number): number {
  return ticks / TICKS_PER_QUARTER;
}

function noteOrder(a: CoreNote, b: CoreNote): number {
  return a.start - b.start || a.pitch - b.pitch || a.dur - b.dur || a.vel - b.vel;
}

const midiReadNotes: CoreToolHandler = async (params) => {
  const action = 'midi_read_notes';
  const t = await resolveTrack(action, params.track);
  if (!t.ok) return t.fail;
  const place = findCoreTrack(t.doc.project, t.trackId);
  const store = peekCoreDocumentStore();
  if (!place || !store) return notLoaded(action);
  // Re-read NS2: the seq these notes were read at; pass it back as midi_write_notes' baseSeq.
  const seq = t.doc.seq;
  const r = await store.getClips([place.track.clipId]);
  // Re-read N1: like legacy, a failed read degrades to no notes (success) rather than an error.
  const read = r.ok ? r.data : [];
  // The legacy read's shape (tools/midi-clip-tools.ts; red team S6): channel 0 (the core keeps none), bars from the
  // note extent, the payload truncated past 2,000 notes while noteCount stays exact.
  const notes = [...(read[0]?.notes ?? [])].sort(noteOrder).map((n) => ({
    pitch: n.pitch,
    startBeat: beats(n.start),
    durationBeats: beats(n.dur),
    velocity: n.vel,
    channel: 0,
  }));
  const bpm = t.doc.project.tempo;
  const noteCount = notes.length;
  if (noteCount === 0) {
    return ok(action, `"${t.trackName}" has no MIDI notes yet`, { track: t.trackName, trackId: t.trackId, bpm, clips: [], noteCount: 0, bars: 0, seq, ...(r.ok ? {} : { readError: r.error }) });
  }
  const maxBeat = notes.reduce((m, n) => Math.max(m, n.startBeat + n.durationBeats), 0);
  const bars = Math.ceil(maxBeat / 4);
  const qnPerBar = (4 * place.scene.meter.num) / place.scene.meter.den;
  const endTime = (place.scene.lengthBars * qnPerBar * 60) / bpm;
  const truncated = noteCount > READ_NOTE_PAYLOAD_CAP;
  return ok(
    action,
    truncated
      ? `Read ${noteCount} notes (${bars} bars) from "${t.trackName}" — payload truncated to the first ${READ_NOTE_PAYLOAD_CAP} notes`
      : `Read ${noteCount} notes (${bars} bars) from "${t.trackName}"`,
    {
      track: t.trackName,
      trackId: t.trackId,
      bpm,
      clips: [{ startTime: 0, endTime, notes: truncated ? notes.slice(0, READ_NOTE_PAYLOAD_CAP) : notes }],
      noteCount,
      bars,
      seq,
      ...(truncated ? { truncated: true } : {}),
    }
  );
};

interface NoteViolation {
  index: number;
  problems: string[];
}

/**
 * `midi_write_notes`, the legacy contract (tools/midi-clip-tools.ts; red team S6): every violation listed (pitch
 * 0–127, velocity 1–127 default 96, startBeat ≥ 0, durationBeats > 0, channel 0–15, at most 4,000 notes, every note
 * ending within bars × beats-per-bar + 1 beat); `cleared` is true when `notes: []` erased the track. `bars` defaults to
 * the scene's length; the core's clip always spans its scene, so a different `bars` only bounds the check
 * (`barsIgnored`). The channel is checked and not kept (the core holds none).
 *
 * The write is a FULL replace as ONE `clip.editNotes` (the notes read now out, the new ones in), sent with `baseSeq`
 * so another actor's note cannot be merged in. On a stale read it reads again: when the clip's notes
 * are unchanged it sends again, when they changed it refuses with the change described (re-read NS2). An agent that
 * read the notes itself passes `baseSeq` (`midi_read_notes`' `seq`): its conflict is reported, never rebuilt.
 */
/** Re-read NS2: a `baseSeq` the agent took from its own read (`midi_read_notes`' `seq`); its conflict is reported. */
function callerBaseSeq(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined;
}

const midiWriteNotes: CoreToolHandler = async (params) => {
  const action = 'midi_write_notes';
  const rawNotes = params.notes;
  // Legacy order (re-read N1): the track resolves first, then the notes are checked.
  const t = await resolveTrack(action, params.track);
  if (!t.ok) return t.fail;
  if (!Array.isArray(rawNotes)) {
    const remediation = mkRemediation('validation_failed', {
      reason: '`notes` must be an array of note objects ([] clears the track).',
      fix: 'Pass notes=[{ pitch, startBeat, durationBeats, velocity? }, …].',
    });
    return { success: false, action, message: 'notes must be an array', error: 'Invalid notes parameter', remediation, suggestion: remediationToSuggestion(remediation) };
  }
  const place = findCoreTrack(t.doc.project, t.trackId);
  if (!place) return notLoaded(action);
  const violations: NoteViolation[] = [];
  if (rawNotes.length > WRITE_NOTE_CAP) violations.push({ index: -1, problems: [`note count ${rawNotes.length} exceeds the cap of ${WRITE_NOTE_CAP}`] });
  const barViolations: NoteViolation[] = [];
  const sceneBars = place.scene.lengthBars;
  let bars = sceneBars;
  if (params.bars !== undefined && params.bars !== null) {
    if (typeof params.bars !== 'number' || !Number.isInteger(params.bars) || params.bars <= 0) {
      barViolations.push({ index: -1, problems: [`bars must be a positive integer when provided (got ${JSON.stringify(params.bars)})`] });
    } else if (params.bars > sceneBars) {
      // Re-read N1: legacy extended the clip; a core clip always spans its scene, so a note past it would never play.
      // S-560 (trial2 re-read): a new length clears the scene's chords, so the hint never sends the agent to scene_set_bars.
      barViolations.push({ index: -1, problems: [`bars ${params.bars} exceeds the scene's ${sceneBars} bars: on this project the clip spans its scene; write within the scene's ${sceneBars} bars`] });
    } else bars = params.bars;
  }
  // Re-read N1: the bound is the scene's own meter (legacy assumed 4/4); the message names both.
  const qnPerBar = (4 * place.scene.meter.num) / place.scene.meter.den;
  const beatCapacity = bars * qnPerBar;
  const capacity = beatCapacity + 1;
  const add: CoreNote[] = [];
  const ends: Array<{ index: number; end: number }> = [];
  rawNotes.forEach((raw: unknown, i: number) => {
    if (typeof raw !== 'object' || raw === null) {
      violations.push({ index: i, problems: ['not an object'] });
      return;
    }
    const n = raw as Record<string, unknown>;
    const problems: string[] = [];
    const { pitch, startBeat, durationBeats, velocity, channel } = n;
    if (typeof pitch !== 'number' || !Number.isInteger(pitch) || pitch < 0 || pitch > 127) problems.push(`pitch must be an integer 0-127 (got ${JSON.stringify(pitch)})`);
    if (typeof startBeat !== 'number' || !Number.isFinite(startBeat) || startBeat < 0) problems.push(`startBeat must be >= 0 (got ${JSON.stringify(startBeat)})`);
    if (typeof durationBeats !== 'number' || !Number.isFinite(durationBeats) || durationBeats <= 0) problems.push(`durationBeats must be > 0 (got ${JSON.stringify(durationBeats)})`);
    if (velocity !== undefined && velocity !== null && (typeof velocity !== 'number' || !Number.isInteger(velocity) || velocity < 1 || velocity > 127)) {
      problems.push(`velocity must be an integer 1-127 when provided (got ${JSON.stringify(velocity)})`);
    }
    if (channel !== undefined && channel !== null && (typeof channel !== 'number' || !Number.isInteger(channel) || channel < 0 || channel > 15)) {
      problems.push(`channel must be an integer 0-15 when provided (got ${JSON.stringify(channel)})`);
    }
    if (problems.length > 0) {
      violations.push({ index: i, problems });
      return;
    }
    ends.push({ index: i, end: (startBeat as number) + (durationBeats as number) });
    add.push({
      start: Math.round((startBeat as number) * TICKS_PER_QUARTER),
      dur: Math.max(1, Math.round((durationBeats as number) * TICKS_PER_QUARTER)),
      pitch: pitch as number,
      vel: typeof velocity === 'number' ? velocity : DEFAULT_VELOCITY,
    });
  });
  // Legacy order (re-read N1): the cap, the per-note checks, `bars`, then the note-end fit.
  violations.push(...barViolations);
  for (const e of ends) {
    if (e.end > capacity) {
      violations.push({
        index: e.index,
        problems: [`note end ${e.end} beats exceeds the clip capacity of ${bars} bars (${beatCapacity} beats in ${place.scene.meter.num}/${place.scene.meter.den}, +1 beat tolerance)`],
      });
    }
  }
  if (violations.length > 0) {
    const listing = violations.map((v) => (v.index >= 0 ? `note[${v.index}]: ${v.problems.join('; ')}` : v.problems.join('; '))).join(' | ');
    const remediation = mkRemediation('validation_failed', {
      reason: `Invalid MIDI note list — ${listing}`,
      fix: `Fix every listed note (pitch int 0-127, velocity int 1-127, startBeat >= 0, durationBeats > 0, ends within bars × ${qnPerBar} beats) and resend the COMPLETE list.`,
    });
    return {
      success: false,
      action,
      message: `MIDI validation failed for ${violations.length} entr${violations.length === 1 ? 'y' : 'ies'}`,
      error: 'Invalid MIDI notes',
      remediation,
      suggestion: remediationToSuggestion(remediation),
      changes: { violations, bars },
    };
  }
  add.sort(noteOrder);
  const clipId = place.track.clipId;
  const trackId = t.trackId;
  // S-677 / D-527: notes on a converted freeze that cannot be fully restored would lift it: refused before the write
  {
    const { isCoreTrackFrozen, unrestorableEditRefusal } = await import('../../services/core-track-freeze');
    const refusal = isCoreTrackFrozen(place.track) ? unrestorableEditRefusal(place.track, 'write MIDI') : null;
    if (refusal) {
      const remediation = mkRemediation('validation_failed', { reason: refusal.message, fix: refusal.remediation });
      return { success: false, action, message: refusal.message, error: 'freeze_unrestorable', remediation, suggestion: remediationToSuggestion(remediation), changes: { trackId, plugins: refusal.plugins } };
    }
  }
  const w = await writeFromDocument<{ removed: number }>(action, 'clip', async (doc) => {
    if (!findCoreTrack(doc.project, trackId)) return { fail: { success: false, action, message: `Track not found: ${t.trackName}`, error: 'track_not_found', remediation: mkRemediation('track_not_found') } };
    const store = peekCoreDocumentStore();
    if (!store) return { fail: notLoaded(action) };
    const current = await store.getClips([clipId]);
    if (!current.ok) return { fail: coreFailureResult(action, { ok: false, errorCode: current.errorCode, error: current.error, retryable: false }, 'clip') };
    const remove = [...(current.data[0]?.notes ?? [])].sort(noteOrder);
    // Re-read NS2: what this replace depends on is the notes it removes; a change to them is never overwritten.
    const fingerprint = JSON.stringify(remove);
    const describe = (was: string, now: string): string =>
      `the notes on '${t.trackName}' changed (${(JSON.parse(was) as unknown[]).length} → ${(JSON.parse(now) as unknown[]).length} notes); re-read them with midi_read_notes`;
    if (remove.length === 0 && add.length === 0) return { intents: [], meta: { removed: 0 }, fingerprint, describe };
    return { intents: [{ command: 'clip.editNotes', params: { clipId, remove, add } }], meta: { removed: remove.length }, fingerprint, describe };
  }, callerBaseSeq(params.baseSeq));
  if (!w.ok) return w.fail;
  // S-578 (doc 12 R14): a frozen track's notes changed: lift its freeze now, so the edit is audible (one undo step
  // with the edit; a track that is not frozen, or a write that changed nothing, is left alone).
  let lifted = false;
  let liftWarning: string | null = null;
  if (!('noop' in w) && w.changed) {
    try {
      const { liftCoreFreezeAfterEdit } = await import('../../services/core-track-freeze');
      lifted = await liftCoreFreezeAfterEdit(trackId, 'write MIDI');
    } catch (err: unknown) {
      // The notes landed: a failed lift is a warning on the reply, never a failed write (mgmt review).
      liftWarning = err instanceof Error ? err.message : String(err);
    }
  }
  const cleared = add.length === 0;
  const changes = {
    ...(lifted ? { unfrozen: true } : {}),
    ...(liftWarning ? { freezeWarning: liftWarning } : {}),
    track: t.trackName,
    trackId,
    notesWritten: add.length,
    bars,
    bpm: t.doc.project.tempo,
    cleared,
    ...(bars !== place.scene.lengthBars ? { barsIgnored: bars } : {}),
  };
  return ok(
    action,
    cleared ? `Cleared all MIDI on "${t.trackName}"` : `Wrote ${add.length} notes (${bars} bars) to "${t.trackName}" — previous MIDI replaced`,
    changes,
    [makeDomainEvent('track:midi-written', { trackId, clipId, noteCount: add.length })],
    'noop' in w ? undefined : w
  );
};

// ---------------------------------------------------------------------------------------------------------------
// Undo (one linear stack over every actor, ADR 0006 Q10)
// ---------------------------------------------------------------------------------------------------------------

/** mgmt ruling on red team S2: inside an agent run the newest step is the run's own open plan. */
export const IN_RUN_UNDO_REFUSAL = 'undo is available to the user after the run; make the inverse edit instead';

function stepHandler(undo: boolean): CoreToolHandler {
  const action = undo ? 'user_undo' : 'user_redo';
  return async (): Promise<OperationResult> => {
    const d = docOf(action);
    if ('fail' in d) return d.fail;
    if (undoIsOwnWork()) {
      return {
        success: false,
        action,
        message: `'${action}' refused inside an agent run: ${IN_RUN_UNDO_REFUSAL}`,
        error: 'undo_in_run',
        remediation: mkRemediation('unsupported_value', { reason: IN_RUN_UNDO_REFUSAL, fix: 'Make the inverse edit with the tool that made the change.', retryable: false }),
      };
    }
    // Asked to undo, a turn means what was there when it was asked. The musician may have worked on meanwhile, and that
    // is the newest step now: it is theirs. The undo holds for the state that was looked at, so nothing slips in between.
    const askedAt = undo ? currentCoreWrite()?.asked?.at : undefined;
    let base: Parameters<typeof stepCore>[1];
    if (askedAt !== undefined) {
      const seen = await coreIntentClient().history(1);
      if (!seen.ok) return coreFailureResult(action, seen as CoreWriteFailure);
      const [top] = seen.data.undo;
      if (top?.entries.some(({ at }) => at !== null && at > askedAt)) {
        const newer = coreStepLabel({ steps: top.seqs ?? top.entries.map(({ seq }) => seq) });
        return {
          success: false,
          action,
          message: `Nothing was undone: '${newer}' was changed after this was asked, and Undo would take that back. Tell the musician; they can press Undo.`,
          error: 'changed_since_asked',
        };
      }
      if (seen.data.openEpoch !== undefined) base = { seq: seen.data.seq, openEpoch: seen.data.openEpoch };
    }
    const r = await stepCore(undo, base);
    if (!r.ok) return coreFailureResult(action, r as CoreWriteFailure);
    const label = coreStepLabel(r.data);
    // N10: the depths are the store's only once it shows the step; otherwise they are left out.
    const after = r.data.caughtUp ? activeCoreDocument()?.doc : undefined;
    return ok(
      action,
      `${undo ? 'Undid' : 'Redid'}: ${label}`,
      {
        label,
        steps: r.data.steps,
        ...(after ? { canUndo: after.undo.depth > 0, canRedo: after.undo.redoDepth > 0 } : {}),
      },
      [makeDomainEvent('undo:applied', { direction: undo ? 'undo' : 'redo', label })],
      r.data
    );
  };
}

// ---------------------------------------------------------------------------------------------------------------
// S4's own reads (doc 12 §4: project_document_read, project_intent_log)
// ---------------------------------------------------------------------------------------------------------------

/** N9: the most document bytes one read returns whole. */
const DOCUMENT_READ_MAX_BYTES = 256 * 1024;

const documentRead: CoreToolHandler = async (params) => {
  const action = 'project_document_read';
  const d = docOf(action);
  if ('fail' in d) return d.fail;
  const path = str(params.path);
  const head = { seq: d.doc.seq, committed: d.doc.committed, mode: d.doc.mode, readOnly: d.doc.readOnly, undo: d.doc.undo };
  if (!path) {
    // N9: the whole document only on request, and bounded (it goes into a model's context): else a summary.
    const summary = {
      ...head,
      project: { id: d.doc.project.id, name: d.doc.project.name, tempo: d.doc.project.tempo, meter: d.doc.project.meter },
      scenes: coreScenes(d.doc.project).map((p) => ({ ...sceneSummary(p.scene, p.deckId), trackIds: p.scene.tracks.map((t) => t.id) })),
      session: d.doc.session,
    };
    if (params.full !== true) return ok(action, `Project '${d.doc.project.name}' at seq ${d.doc.seq} (summary; full=true or a path for more)`, summary);
    const bytes = JSON.stringify(d.doc.project).length;
    if (bytes > DOCUMENT_READ_MAX_BYTES) {
      return ok(action, `The document is ${bytes} bytes (over ${DOCUMENT_READ_MAX_BYTES}): the summary instead; read scenes or tracks by path`, { ...summary, truncated: true, bytes });
    }
    return ok(action, `Project '${d.doc.project.name}' at seq ${d.doc.seq}`, { ...head, project: d.doc.project, session: d.doc.session });
  }
  const m = /^(scene|track|clip):(.+)$/.exec(path);
  if (!m) return invalid(action, `path must be scene:<id>, track:<id> or clip:<id>, got ${path}`, 'Omit path to read the whole document.');
  const [, kind, id] = m as unknown as [string, string, string];
  if (kind === 'scene') {
    const s = findCoreScene(d.doc.project, id);
    return s ? ok(action, `Scene '${s.scene.name}'`, { ...head, scene: s.scene, deckId: s.deckId }) : { ...invalid(action, `no scene ${id}`, 'List the scenes with scene_get_all.'), error: 'scene_not_found' };
  }
  if (kind === 'track') {
    const t = findCoreTrack(d.doc.project, id);
    return t ? ok(action, `Track '${t.track.name}'`, { ...head, track: t.track, sceneId: t.scene.id }) : { ...invalid(action, `no track ${id}`, 'List the tracks with dsl_list_tracks.'), error: 'track_not_found' };
  }
  const store = peekCoreDocumentStore();
  if (!store) return notLoaded(action);
  const r = await store.getClips([id]);
  if (!r.ok) return coreFailureResult(action, { ok: false, errorCode: r.errorCode, error: r.error, retryable: false }, 'clip');
  return ok(action, `Clip ${id}: ${r.data[0]?.notes.length ?? 0} note(s)`, { ...head, clip: r.data[0], ticksPerQuarter: TICKS_PER_QUARTER });
};

/** `intent.log`'s page bound (`LOG_PAGE_MAX`). */
const LOG_LIMIT_MAX = 1000;

const intentLog: CoreToolHandler = async (params) => {
  const action = 'project_intent_log';
  const d = docOf(action);
  if ('fail' in d) return d.fail;
  const fromSeq = params.fromSeq === undefined ? Math.max(1, d.doc.seq - 49) : Math.max(1, Math.floor(Number(params.fromSeq)));
  const limit = params.limit === undefined ? 50 : Math.floor(Number(params.limit));
  if (!Number.isFinite(fromSeq) || !Number.isFinite(limit) || limit < 1 || limit > LOG_LIMIT_MAX) {
    return invalid(action, `limit must be 1..${LOG_LIMIT_MAX}`, 'Pass a smaller limit.');
  }
  const r = await coreIntentClient().log(fromSeq, limit);
  if (!r.ok) return coreFailureResult(action, r as CoreWriteFailure);
  // S-516 (N-c R2): the open's placeholders (`intent.skipped`) are listed, never as undo targets.
  const setAsideCount = r.data.entries.filter((e) => e.command === INTENT_SKIPPED).length;
  return ok(action, `${r.data.entries.length} intent(s) from seq ${fromSeq}${setAsideCount > 0 ? ` (${setAsideCount} set aside at open)` : ''}`, {
    entries: r.data.entries,
    firstSeq: r.data.firstSeq,
    lastSeq: r.data.lastSeq,
    seq: d.doc.seq,
    setAsideCount,
  });
};


// ---------------------------------------------------------------------------------------------------------------
// P4a (S-871, D-679 "Undo only for now"): sas_history_list / sas_inspect_history over the core's one undo history
// ---------------------------------------------------------------------------------------------------------------

/** The legacy tools' default page (history-tools.ts / inspect-tools.ts). */
const HISTORY_DEFAULT_LIMIT = 10;

/** What the history reads tell the agent about the other history tools on core projects (D-679). */
export const CORE_HISTORY_NOTE =
  'Projects made with the new engine have one undo history: user_undo undoes history[0], user_redo redoes redo[0]. Named checkpoints are not available yet.';

function historyItem(step: CoreHistoryStep, kind: 'undo' | 'redo', position: number): Record<string, unknown> {
  const newest = step.entries[0];
  const commands = [...new Set(step.entries.flatMap((e) => (e.memberCommands && e.memberCommands.length > 0 ? e.memberCommands : [e.command])))];
  const head = commands[0] ?? 'change';
  const name = step.size > 1 ? `${head} (+${step.size - 1} more)` : head;
  return {
    id: `${kind}:${step.id}`,
    kind,
    position,
    stepId: step.id,
    name,
    created_at: newest?.at != null ? new Date(newest.at).toISOString() : null,
    created_by: newest?.actor ?? null,
    size: step.size,
    commands,
    ...(step.seqs ? { seqs: step.seqs } : {}),
    entries: step.entries,
    entriesComplete: step.entriesComplete,
  };
}

function historyRead(action: 'sas_history_list' | 'sas_inspect_history'): CoreToolHandler {
  return async (params) => {
    const d = docOf(action);
    if ('fail' in d) return d.fail;
    const asked = params.limit === undefined ? HISTORY_DEFAULT_LIMIT : Number(params.limit);
    if (!Number.isFinite(asked) || Math.floor(asked) < 1) return invalid(action, 'limit must be a positive number', 'Omit limit for the newest 10 steps.');
    const limit = Math.min(Math.floor(asked), CORE_HISTORY_LIMIT_MAX);
    const r = await coreIntentClient().history(limit);
    if (!r.ok) return coreFailureResult(action, r as CoreWriteFailure);
    const v = r.data;
    const history = v.undo.map((s, i) => historyItem(s, 'undo', i));
    const redo = v.redo.map((s, i) => historyItem(s, 'redo', i));
    return ok(action, `${v.undoDepth} undo step(s), ${v.redoDepth} redo step(s)${history.length < v.undoDepth ? ` (newest ${history.length} listed)` : ''}`, {
      source: 'intent.history',
      history,
      redo,
      undoDepth: v.undoDepth,
      redoDepth: v.redoDepth,
      undoMore: v.undoMore,
      redoMore: v.redoMore,
      seq: v.seq,
      ...(limit < asked ? { limitClamped: CORE_HISTORY_LIMIT_MAX } : {}),
      note: CORE_HISTORY_NOTE,
    });
  };
}


// ---------------------------------------------------------------------------------------------------------------
// Inspect (S3 serves sas_inspect_project; the scene, track and summary reads are S4's, from the same document)
// ---------------------------------------------------------------------------------------------------------------

function chordList(scene: CoreScene): string[] {
  return scene.chords.segments.map((c) => `${c.root}:${c.quality}`);
}

const inspectScene: CoreToolHandler = async (params) => {
  const action = 'sas_inspect_scene';
  const s = await resolveScene(action, params.current === true ? undefined : params.sceneId);
  if (!s.ok) return s.fail;
  const place = findCoreScene(s.doc.project, s.scene.id);
  const tracks = await trackSummaries(s.doc, s.scene.tracks.map((t) => t.id));
  const transition = s.scene.kind.type === 'transition' ? await coreTransitionInspection(s.doc, s.scene) : undefined;
  return ok(action, `Scene '${s.scene.name}': ${tracks.length} track(s)`, {
    scene: { ...sceneSummary(s.scene, place?.deckId ?? 'loop-a'), levelDb: s.scene.levelDb, active: s.doc.session.decks['loop-a'].activeSceneId === s.scene.id },
    tracks,
    musical_context: {
      tempo: s.doc.project.tempo,
      timeSignature: `${s.scene.meter.num}/${s.scene.meter.den}`,
      bars: s.scene.lengthBars,
      key: s.scene.key ? `${s.scene.key.tonic} ${s.scene.key.mode}` : null,
      chords: chordList(s.scene),
    },
    ...(transition ? { transition } : {}),
  });
};

const inspectTrack: CoreToolHandler = async (params) => {
  const action = 'sas_inspect_track';
  const t = await resolveTrack(action, params.trackId);
  if (!t.ok) return t.fail;
  const place = findCoreTrack(t.doc.project, t.trackId);
  if (!place) return notLoaded(action);
  const plugins = place.track.chain.map((slot, index) => ({ index, id: slot.id, type: slot.type, enabled: slot.enabled }));
  const clips = [{ id: place.track.clipId, kind: 'midi' }, ...place.track.audioClips.map((c) => ({ id: c.id, kind: 'audio', source: c.source, startFrames: c.startFrames, lengthFrames: c.lengthFrames }))];
  return ok(action, `Track '${t.trackName}'`, { track: (await trackSummaries(t.doc, [t.trackId]))[0] ?? null, plugins, clips });
};

const inspectProjectSummary: CoreToolHandler = async () => {
  const action = 'sas_inspect_project_summary';
  const d = docOf(action);
  if ('fail' in d) return d.fail;
  const scenes = coreScenes(d.doc.project).map((p, position) => ({
    ...sceneSummary(p.scene, p.deckId),
    position,
    key: p.scene.key ? `${p.scene.key.tonic} ${p.scene.key.mode}` : null,
    chords: chordList(p.scene),
    roles: [...new Set(p.scene.tracks.map((t) => coreTrackRole(t)).filter((r): r is string => typeof r === 'string'))],
  }));
  return ok(action, `${scenes.length} scene(s)`, { scenes });
};

/** The core handler of every `route: 'core'` tool (the guard test checks it against the ledger both ways). */
/** #585: the tracks no composer panel shows (no owner, or a missing or disabled one), for the "Other tracks" section. */
const listUnowned: CoreToolHandler = async (params) => {
  const d = docOf(TRACK_LIST_UNOWNED);
  if ('fail' in d) return d.fail;
  return coreListUnownedTracks(params, d.doc);
};

export const CORE_TOOL_HANDLERS: Readonly<Record<string, CoreToolHandler>> = {
  ...CORE_PLANNING_READ_HANDLERS,
  scene_create: sceneCreate,
  scene_delete: sceneDelete,
  scene_rename: sceneRename,
  scene_set_bars: sceneSetBars,
  scene_set_time_signature: sceneSetTimeSignature,
  scene_set_mute: sceneSetMute,
  scene_get_all: sceneGetAll,
  scene_get_tracks: sceneGetTracks,
  scene_get_bars: sceneGetBars,
  scene_find_by_name: sceneFindByName,
  dsl_list_tracks: listTracks,
  track_list_unowned: listUnowned,
  dsl_track_delete: trackDelete,
  dsl_track_mute: trackMute,
  dsl_track_solo: trackSolo,
  dsl_track_volume: trackVolume,
  dsl_track_pan: trackPan,
  dsl_track_rename: trackRename,
  track_reorder: trackReorder,
  dsl_set_tempo: setTempo,
  dsl_get_tempo_info: getTempoInfo,
  midi_read_notes: midiReadNotes,
  midi_write_notes: midiWriteNotes,
  user_undo: stepHandler(true),
  user_redo: stepHandler(false),
  sas_inspect_scene: inspectScene,
  sas_inspect_track: inspectTrack,
  sas_inspect_project_summary: inspectProjectSummary,
  project_document_read: documentRead,
  project_intent_log: intentLog,
  // P4a (S-871, D-679): the history reads over intent.history
  sas_history_list: historyRead('sas_history_list'),
  sas_inspect_history: historyRead('sas_inspect_history'),
  // S-496 (S6): chords, key, genre and the journal.
  ...CORE_APP_DATA_TOOL_HANDLERS,
  // S-502 (S7): the song lyrics on the arrangement's side file.
  ...CORE_LYRICS_TOOL_HANDLERS,
  // S-502 r2: undo / redo of an existing arrangement with D12 batch ids.
  ...CORE_ARRANGEMENT_TOOL_HANDLERS,
  // S-636 (D-499): the arrangement edit tools, the scene level, the cloud draft feedback / remix
  ...CORE_ARRANGEMENT_EDIT_TOOL_HANDLERS,
  // S-652: the goal ledger's fourteen tools (core-goal-handlers.ts)
  ...CORE_GOAL_TOOL_HANDLERS,
  // S-522: the arrangement transport, its export, the test tone and the output pair
  ...CORE_TRANSPORT_TOOL_HANDLERS,
  // The transitions between the arrangement's scenes
  ...CORE_SONG_TRANSITION_TOOL_HANDLERS,
  ...CORE_SONG_PUBLISH_TOOL_HANDLERS,
  ...CORE_SONG_VISUALS_TOOL_HANDLERS,
  // S-536: the plugin editor windows (the core's C++-parity editor wire)
  ...CORE_EDITOR_TOOL_HANDLERS,
  // Trial 1 r3: the deck tools on the core's deck wire (core-deck-play.ts)
  ...CORE_DECK_TOOL_HANDLERS,
  // S-651: scene loop ranges, owned by the core (core-scene-loop-handlers.ts)
  ...CORE_SCENE_LOOP_TOOL_HANDLERS,
  // S-642 (D-499): deck B, its queue, deck A's load, the transport tools and the deck reads (core-perf-deck-handlers.ts)
  ...CORE_PERF_DECK_TOOL_HANDLERS,
  // S-631 (D-497): an External's parameters (core-plugin-param-handlers.ts)
  ...CORE_PLUGIN_PARAM_TOOL_HANDLERS,
  // S-639 B1: a track's effects by description (core-fx-tool-handlers.ts)
  ...CORE_FX_TOOL_HANDLERS,
  // S-639 B2: tracks and instruments (core-instrument-tool-handlers.ts)
  ...CORE_INSTRUMENT_TOOL_HANDLERS,
  ...CORE_PRESET_TOOL_HANDLERS,
  // S-657 (D-499): a track's sound history through the owning panel (core-sound-history-handlers.ts)
  ...CORE_SOUND_HISTORY_TOOL_HANDLERS,
  // The words and settings of a panel's row, as the panel keeps them (core-panel-group-handlers.ts)
  ...CORE_PANEL_GROUP_TOOL_HANDLERS,
  // S-572 (D-475): Save / Save As, a track's effects, a panel bus's effects (core-api-gap-handlers.ts)
  ...CORE_API_GAP_TOOL_HANDLERS,
  ...CORE_SET_ASIDE_TOOL_HANDLERS,
  // S-573 (D-475): the contract submit, a panel's add-track, the kit picker, scene_add_track, the bus strip
  ...CORE_UI_PARITY_TOOL_HANDLERS,
  // S-649: scene_duplicate (scene.duplicate, last in its deck) and scene_move_track (one track.move)
  ...CORE_SCENE_COPY_TOOL_HANDLERS,
  // S-577 (D-475): the loops panel's add, the preview, sample/audio track lists + delete, placing audio on a track
  ...CORE_SAMPLE_TOOL_HANDLERS,
  // S-637 (D-499): the audio-clip edits, the fit and the sample edit (scratch), sample-track update, audio-track delete
  ...CORE_CLIP_EDIT_TOOL_HANDLERS,
  // S-578: track_freeze / track_unfreeze (one render, ONE track.freezeSwap; the record in the document)
  ...CORE_FREEZE_TOOL_HANDLERS,
  // S-592: dsl_animate_* (the Animate panel's own host calls; core-animate-handlers.ts)
  ...CORE_ANIMATE_TOOL_HANDLERS,
  // S-638 (D-499): the bounce, export, preview and scene-freeze tools (core-export-handlers.ts)
  ...CORE_EXPORT_TOOL_HANDLERS,
  // D-499: the panels' Copy button (the owning panel's duplicateTrack; core-panel-duplicate-handler.ts)
  ...CORE_PANEL_DUPLICATE_HANDLERS,
  // J2 (S-871): a track copied from another scene (the core's track.copyToScene, one undo step; core-track-import-handlers.ts)
  ...CORE_TRACK_IMPORT_TOOL_HANDLERS,
  // J3 (S-871): transition scenes and the Transition Designer's crossfades / fades (core-transition-handlers.ts)
  ...CORE_TRANSITION_TOOL_HANDLERS,
  // J7 (S-871): a Lyria texture with the document's musical context, saved machine-level (core-texture-handlers.ts)
  ...CORE_TEXTURE_TOOL_HANDLERS,
  // S-639 B4: dsl_place_riser (the loops panel's createSampleTrack, then its setAudioOffsetSamples)
  ...CORE_RISER_TOOL_HANDLERS,
  // S-639 B4: anchor_mix (the core's scene.renderOnly of the anchor, then one mix.setLevel batch)
  ...CORE_ANCHOR_MIX_TOOL_HANDLERS,
  // S-643: the render cache, the per-scene mastering config and the measurements (core-render-handlers.ts)
  ...CORE_RENDER_TOOL_HANDLERS,
  // S-639 B5: dsl_midi_stutter / dsl_midi_reverse (their one handler body; core-midi-transform.ts)
  ...CORE_MIDI_TRANSFORM_TOOL_HANDLERS,
  ...CORE_GENERATION_TOOL_HANDLERS,
  generate_track: generateCoreTrack,
  ...CORE_COMPOSITION_HANDLERS,
  // S-639 B6: revise_track / revise_scene (one core workflow job, one undo step; core-revise-handlers.ts), a track's
  // role through its panel's setTrackRole and a sample by description through the loops panel's add
  // (core-track-role-sample-handlers.ts)
  ...CORE_REVISE_TOOL_HANDLERS,
  // J4 (S-871): sas_apply_plan, the steps through the registry as ONE undo step (core-plan-apply-handler.ts)
  ...CORE_PLAN_APPLY_HANDLERS,
  ...CORE_ROLE_SAMPLE_TOOL_HANDLERS,
  // track_alternatives over the document's alt groups
  ...CORE_ALT_TRACK_TOOL_HANDLERS,
  // S-903 (review MED-1): the input level and input monitoring are refused in the preview (isPreviewRecordingTool)
  audio_list_input_devices: CORE_RECORDING_READ_HANDLERS.audio_list_input_devices,
  audio_get_device_capabilities: CORE_RECORDING_READ_HANDLERS.audio_get_device_capabilities,
  ...CORE_RECORDING_CLIP_TOOL_HANDLERS,
  ...CORE_RECORDING_LATENCY_TOOL_HANDLERS,
  // S-871 P4b: project_dependencies from the document
  ...CORE_PROJECT_INTEGRITY_TOOL_HANDLERS,
};
