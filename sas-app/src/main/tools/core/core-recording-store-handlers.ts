/**
 * S-866 A1+A2 (ADR 0010 S-866 amendment sections 9-11): the recording tools on a core project, over the core's
 * recording store. Served only under the store-recording lab switch (store-recording-lab.ts); off, the registry
 * answers the preview's words (D-714). Each `recStore.*` method gets its tool (the rule "each is mirrored in the sas
 * CLI": the CLI runs every registry tool).
 *
 * - `recording_start` / `recording_stop`: a store take (no outputDir); the stop names the session and its chunks, and
 *   points at `recording_attach` (never `dsl_sample_add`, which would import a loose copy with no provenance).
 * - `recording_attach`: `recStore.attach` of one chunk onto a track; the session is retired and its audio deleted once
 *   every chunk of a stopped take this process recorded is attached (core-recording-store.ts).
 * - `recording_store_status` / `recording_sessions`: `recStore.status`, `recStore.inventory` / `recStore.readSession`
 *   (one session's answer adds its chunks, each attached in the open project or not, and the take's time when known).
 * - `recording_tracks`: the open project's tracks with the recorded clips each holds (the freeze warning, the picker).
 * - `recording_session_retire`: `recStore.retireSession` / `recStore.retireChunks`, with the chunks to discard.
 * - `recording_audio_delete`: `recStore.deleteAudio`, the only path that removes recorded audio.
 * - `recording_store_resolve`: `recStore.resolve{kind, ...}`, the headless way out of every blocked state (D-499).
 */
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { recordingGapOf, recordingGapWords } from '../../../shared/recording-gap';
import { mkRemediation } from '../../services/next-steps-engine';
import { getSharedEngine } from '../../../audio-engine/engine-client';
import type { RecStoreMethod } from '../../../audio-engine/engine-mixins/audio';
import { assertCoreOperationCurrent } from '../../services/core-operation-guard';
import { getCurrentCoreProject } from '../../services/core-project-state';
import { attachStoreChunk, liveStoreSession, noInputRefusal, passesOf, reserveStoreStart, startStoreTake, stopStoreTake, storeTakeTiming, type StoreChunk } from '../../services/core-recording-store';
import { coreTracks, type CoreDocument, type CoreTrackPlace } from '../../services/core-document';
import { NOT_AN_INPUT, inputOpenFailure, rememberInputDevice } from '../../services/input-device-requirements';
import { recordingMonitoringResult } from './core-recording-monitoring-handlers';
import { CORE_RECORDING_READ_HANDLERS } from './core-recording-read-handlers';

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;

const SID = /^[0-9a-f]{32}$/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function invalid(action: string, message: string): OperationResult {
  return {
    success: false,
    action,
    message,
    error: 'INVALID_PARAMS',
    remediation: mkRemediation('validation_failed', { reason: message, fix: 'Correct the arguments using the tool schema, then retry.', retryable: false }),
  };
}

function engineFailure(action: string, r: { error?: string; errorCode?: string; retryable?: boolean; details?: unknown }): OperationResult {
  const details = r.details !== null && typeof r.details === 'object' ? (r.details as Record<string, unknown>) : {};
  const why = typeof details.why === 'string' ? details.why : undefined;
  return {
    success: false,
    action,
    message: `${r.error ?? 'The engine refused'}${why ? ` (${why})` : ''}`,
    error: r.errorCode ?? 'ENGINE_ERROR',
    ...(why ? { details: { why } } : {}),
    // D-872: an input that is missing or will not open is the user's device to fix, not the engine.
    remediation: mkRemediation(r.errorCode === 'NO_INPUT_DEVICE' || r.errorCode === 'INPUT_DEVICE_UNAVAILABLE' ? 'audio_device_unavailable' : 'engine_unreachable', {
      reason: r.error ?? 'The engine refused',
      retryable: r.retryable === true,
      ...(why === 'storeFull' ? { fix: 'Retire finished sessions (recording_sessions, then recording_session_retire and recording_audio_delete).' } : {}),
      ...(why === 'storeBlocked' ? { fix: 'Read recording_store_status, then recording_store_resolve with kind "retry".' } : {}),
    }),
  };
}

async function store(action: string, method: RecStoreMethod, params: Record<string, unknown>, message: (d: Record<string, unknown>) => string): Promise<OperationResult> {
  const engine = await getSharedEngine();
  if (action === 'recording_audio_delete' || action === 'recording_session_retire') {
    try {
      assertCoreOperationCurrent();
    } catch {
      return { success: false, action, error: 'RECORDING_PROJECT_CHANGED', message: 'The recording project changed. Nothing was sent.' };
    }
  }
  const r = await engine.recStoreCall<Record<string, unknown>>(method, params);
  if (!r.ok) return engineFailure(action, r);
  const data = r.data ?? {};
  return { success: true, action, message: message(data), changes: data };
}

function sidOf(params: Record<string, unknown>): string | null {
  return typeof params.sessionId === 'string' && SID.test(params.sessionId) ? params.sessionId : null;
}

function chunkList(v: unknown): number[] | null {
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((n) => Number.isSafeInteger(n) && (n as number) >= 1)) return null;
  return v as number[];
}

const recording_start: Handler = async (params) => {
  const action = 'recording_start';
  const project = getCurrentCoreProject();
  if (!project) return { success: false, action, message: 'No core project is open.', error: 'NO_PROJECT', remediation: mkRemediation('no_project_bound') };
  if (params.deviceId !== undefined && typeof params.deviceId !== 'string') return invalid(action, 'deviceId must be a string.');
  const admission = reserveStoreStart(project.id);
  const denied = () => engineFailure(action, { errorCode: 'RECORDING_START_UNAVAILABLE', error: 'Recording start unavailable or superseded.', retryable: false });
  if (!admission) return denied();
  try {
    const { isTransitionRenderInProgress, describeActiveRender, getActiveRenderKind } = await import('../../services/transition-render-lock');
    if (isTransitionRenderInProgress()) {
      return { success: false, action, message: `${describeActiveRender(getActiveRenderKind())}: recording can start once it finishes`, error: 'TRANSITION_RENDER_IN_PROGRESS', remediation: mkRemediation('engine_unreachable', { retryable: true }) };
    }
    if (!admission.current()) return denied();
    const engine = await getSharedEngine();
    let sampleRate = 48000;
    if (!admission.current()) return denied();
    const sr = await engine.getEngineSampleRate();
    if (sr.ok && sr.data && sr.data.sampleRate > 0) sampleRate = sr.data.sampleRate;
    const deviceId = typeof params.deviceId === 'string' ? params.deviceId : '';
    if (!admission.current()) return denied();
    const r = await startStoreTake(project.id, deviceId, { channels: 1, bitDepth: 16, sampleRate }, admission);
    if (!r.ok || !r.data) return engineFailure(action, r);
    return {
      success: true,
      action,
      message: `Recording started (${sampleRate} Hz) into the recording store, session ${r.data.sessionId}`,
      changes: { sessionId: r.data.sessionId, sampleRate, deviceId: deviceId || 'platform-default' },
    };
  } finally {
    admission.release();
  }
};

/** How long a stop waits for the engine to have written the take, and how often it asks. */
const TAKE_WRITTEN_MS = 5_000;
const ASK_AGAIN_MS = 100;

/** The stopped take as the store has it, once it is written; `written: false`: not within the time. Null: the store does not know it. */
async function takeOnceWritten(sid: string): Promise<{ written: boolean; chunks: number; durationMs: number | null; projectId: unknown } | null> {
  const engine = await getSharedEngine();
  for (const until = Date.now() + TAKE_WRITTEN_MS; ; await new Promise((next) => setTimeout(next, ASK_AGAIN_MS))) {
    const r = await engine.recStoreCall<Record<string, unknown>>('recStore.readSession', { sid });
    if (!r.ok || typeof r.data?.state !== 'string') return null;
    const { state, lastChunkIndex, projectId } = r.data;
    const frames = (r.data.timing as { frames?: unknown } | null | undefined)?.frames, rate = (r.data.snapshot as { rate?: unknown } | undefined)?.rate;
    const written = state === 'stopped';
    if (written || Date.now() >= until) {
      return {
        written, projectId, chunks: typeof lastChunkIndex === 'number' ? lastChunkIndex : 0,
        durationMs: typeof frames === 'number' && typeof rate === 'number' && rate > 0 ? Math.round((frames / rate) * 1000) : null,
      };
    }
  }
}

const recording_stop: Handler = async () => {
  const action = 'recording_stop';
  const sid = liveStoreSession();
  const r = await stopStoreTake();
  if (!r.ok || !r.data) return engineFailure(action, r);
  const raw = r.sessionId ?? sid;
  const sessionId = typeof raw === 'string' && SID.test(raw) ? raw : null;
  const { chunkIndex, durationMs, sampleRate } = r.data;
  // Asked before the wait: a take that is put on its track meanwhile is forgotten here.
  const gap = recordingGapOf(r.data), passes = gap && sessionId ? passesOf(sessionId) : [];
  // Only a tool waits here: its next call reads or attaches the take. The page's Stop is answered at once.
  const take = sessionId ? await takeOnceWritten(sessionId) : null;
  const chunks = take?.written ? take.chunks : Number.isSafeInteger(chunkIndex) && chunkIndex >= 0 ? chunkIndex : null;
  // The engine's reply is the length of the last chunk; the store has the whole take's.
  const ms = take?.durationMs ?? (Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : null);
  const count = chunks === null ? 'Chunk count unknown' : chunks === 0 ? 'No chunks reported' : `Reported chunks: ${chunks}`;
  const result: OperationResult = {
    success: true,
    action,
    message: `Recording stopped${ms === null ? '' : ' (' + ms + ' ms)'}. ${count}. ${gap && sampleRate > 0 ? `${recordingGapWords(gap, sampleRate, passes)} ` : ''}${take && !take.written
      ? `The take is still being written after ${TAKE_WRITTEN_MS / 1000} seconds: ask recording_sessions with sessionId ${sessionId} until its state is "stopped", then attach it.`
      : 'Review the recording store for available audio.'}`,
    changes: { sessionId, chunks, durationMs: ms, ...(take ? { finished: take.written } : {}), ...gap },
    nextSteps: [{
      description: 'Review recording sessions and available chunks',
      cli: sessionId ? `sas run recording_sessions -p sessionId=${sessionId}` : 'sas run recording_sessions',
      mcp: { tool: 'recording_sessions', args: sessionId ? { sessionId } : {} },
      priority: 'primary',
    }],
  };
  const open = getCurrentCoreProject()?.id;
  if (sessionId && (!sid || sid === sessionId) && chunks !== null && chunks > 0 && open !== undefined &&
      (take?.written ? take.projectId === open : r.confirmedChunk?.index === chunks && r.confirmedChunk.projectId === open)) {
    result.nextSteps?.push({
      description: 'Choose a track for the confirmed final chunk after reviewing the take',
      cli: `sas run recording_attach -p sessionId=${sessionId} -p chunkIndex=${chunks} -p trackId=<trackId>`,
      mcp: { tool: 'recording_attach', args: { sessionId, chunkIndex: chunks } },
      priority: 'secondary',
    });
  }
  return result;
};

const recording_attach: Handler = async (params) => {
  const action = 'recording_attach';
  const sessionId = sidOf(params);
  if (!sessionId) return invalid(action, 'sessionId (32 hex characters) is required.');
  const chunkIndex = params.chunkIndex;
  if (typeof chunkIndex !== 'number' || !Number.isSafeInteger(chunkIndex) || chunkIndex < 1) return invalid(action, 'chunkIndex (an integer from 1) is required.');
  if (typeof params.trackId !== 'string' || !UUID.test(params.trackId)) return invalid(action, 'trackId (a track uuid) is required.');
  const startFrames = params.startFrames ?? 0;
  if (typeof startFrames !== 'number' || !Number.isSafeInteger(startFrames) || startFrames < 0) return invalid(action, 'startFrames must be a non-negative integer.');
  if (params.crossProject !== undefined && typeof params.crossProject !== 'boolean') return invalid(action, 'crossProject must be a boolean.');
  const chunk: StoreChunk = { sessionId, chunkIndex, filePath: '', sampleRate: 0, channels: 1, durationMs: 0 };
  const r = await attachStoreChunk(chunk, params.trackId, startFrames, params.crossProject === true);
  if (!r.ok && !r.uncertain) return engineFailure(action, { error: r.error, errorCode: r.errorCode ?? 'ATTACH_FAILED', retryable: r.retryable, details: r.why ? { why: r.why } : undefined });
  if (!r.ok) {
    return {
      success: false,
      action,
      message: r.error,
      error: r.errorCode ?? 'ATTACH_FAILED',
      remediation: mkRemediation('engine_unreachable', { reason: r.error, retryable: r.retryable === true, ...(r.uncertain ? { fix: 'Read the track (or recording_sessions) before attaching again: it may have landed.' } : {}) }),
    };
  }
  return { success: true, action, message: `Chunk ${chunkIndex} of session ${sessionId} attached as clip ${r.clipId}`, changes: { sessionId, chunkIndex, trackId: params.trackId, clipId: r.clipId } };
};

/**
 * The open project's document, as main hands it over (tool-registry.ts sets it before routing here). A seam: these
 * handlers never import the document runtime, whose import chain reaches the DB (the no-SQLite pin).
 */
let projectSource: () => CoreDocument['project'] | null = () => null;

export function setRecordingProjectSource(source: () => CoreDocument['project'] | null): void {
  projectSource = source;
}

/** The open project's tracks outside transition scenes (null: no document). */
function docTracks(): CoreTrackPlace[] | null {
  const project = projectSource();
  return project ? coreTracks(project).filter((t) => t.scene.kind.type !== 'transition') : null;
}

const recording_tracks: Handler = async () => {
  const action = 'recording_tracks';
  const places = docTracks();
  if (!places) return { success: false, action, message: 'The project document is not loaded yet.', error: 'NO_PROJECT', remediation: mkRemediation('no_project_bound', { retryable: true }) };
  const tracks = places.map(({ track, scene }) => ({
    trackId: track.id,
    name: track.name,
    sceneId: scene.id,
    sceneName: scene.name,
    plugins: track.chain.length,
    recordedClips: track.audioClips.filter((c) => c.provenance).length,
  }));
  const clips = tracks.reduce((n, t) => n + t.recordedClips, 0);
  return { success: true, action, message: `${tracks.length} track(s), ${clips} recorded clip(s)`, changes: { tracks } };
};

/** Where each chunk of `sid` is attached in the open project (chunk index → the track). */
function attachedChunks(sid: string): Map<number, { trackId: string; trackName: string }> {
  const out = new Map<number, { trackId: string; trackName: string }>();
  for (const { track } of docTracks() ?? []) {
    for (const c of track.audioClips) if (c.provenance?.sid === sid) out.set(c.provenance.chunkIndex, { trackId: track.id, trackName: track.name });
  }
  return out;
}

const recording_store_status: Handler = async () =>
  store('recording_store_status', 'recStore.status', {}, (d) => `Recording store: ${typeof d.state === 'string' ? d.state : 'unknown'}`);

const recording_sessions: Handler = async (params) => {
  const action = 'recording_sessions';
  if (params.sessionId !== undefined) {
    const sid = sidOf(params);
    if (!sid) return invalid(action, 'sessionId must be 32 hex characters.');
    const r = await store(action, 'recStore.readSession', { sid }, () => `Session ${sid}`);
    if (!r.success || !r.changes) return r;
    const last = r.changes.lastChunkIndex;
    const placed = attachedChunks(sid);
    const chunks = Array.from({ length: typeof last === 'number' && Number.isSafeInteger(last) && last > 0 ? last : 0 }, (_, i) => {
      const at = placed.get(i + 1);
      return at ? { chunkIndex: i + 1, attached: true, ...at } : { chunkIndex: i + 1, attached: false };
    });
    return { ...r, changes: { ...r.changes, chunks, ...(storeTakeTiming(sid) ?? {}) } };
  }
  if (params.cursor !== undefined && typeof params.cursor !== 'string') return invalid(action, 'cursor must be a string.');
  return store(action, 'recStore.inventory', params.cursor !== undefined ? { cursor: params.cursor } : {}, (d) => `${Array.isArray(d.sessions) ? d.sessions.length : 0} session(s) in the recording store`);
};

const recording_session_retire: Handler = async (params) => {
  const action = 'recording_session_retire';
  const sid = sidOf(params);
  if (!sid) return invalid(action, 'sessionId (32 hex characters) is required.');
  const discard = chunkList(params.discard);
  if (discard === null) return invalid(action, 'discard must be a list of chunk indexes (from 1).');
  if (params.chunks !== undefined) {
    const chunks = chunkList(params.chunks);
    if (chunks === null || chunks.length === 0) return invalid(action, 'chunks must be a non-empty list of chunk indexes (from 1).');
    return store(action, 'recStore.retireChunks', { sid, chunks, discard }, (d) => `Retired chunks ${chunks.join(', ')} of ${sid}${d.complete === true ? ' (session complete)' : ''}`);
  }
  return store(action, 'recStore.retireSession', { sid, discard }, (d) => `Session ${sid} retired: ${String(d.kept ?? 0)} kept, ${String(d.discarded ?? 0)} discarded`);
};

const recording_audio_delete: Handler = async (params) => {
  const action = 'recording_audio_delete';
  const sid = sidOf(params);
  if (!sid) return invalid(action, 'sessionId (32 hex characters) is required.');
  return store(action, 'recStore.deleteAudio', { sid }, () => `The recorded audio of session ${sid} was deleted`);
};

const RESOLVE_KINDS = new Set(['retry', 'compact', 'abandonIntent', 'acceptHashMismatch']);

const recording_store_resolve: Handler = async (params) => {
  const action = 'recording_store_resolve';
  const kind = params.kind;
  if (typeof kind !== 'string' || !RESOLVE_KINDS.has(kind)) return invalid(action, `kind must be one of ${[...RESOLVE_KINDS].join(', ')}.`);
  const p: Record<string, unknown> = { kind };
  if (params.sessionId !== undefined) {
    const sid = sidOf(params);
    if (!sid) return invalid(action, 'sessionId must be 32 hex characters.');
    p.sid = sid;
  }
  for (const k of ['chunkIndex'] as const) if (params[k] !== undefined) p[k] = params[k];
  if (params.operationId !== undefined) p.operationId = params.operationId;
  return store(action, 'recStore.resolve', p, () => `Resolved (${kind})`);
};

/**
 * #575: choose the input on the store path (the Settings → Audio door's twin, D-499): ALSA's null device is not an
 * input; an input the core cannot open says which, why and what to check (D-872); on success the choice is kept and the
 * Recorder told, as the Settings door does, so an agent's choice gives the Recorder its record button too.
 */
const audio_set_input_device: Handler = async (params) => {
  const action = 'audio_set_input_device';
  const deviceId = typeof params.deviceId === 'string' ? params.deviceId : '';
  if (!deviceId) return invalid(action, 'deviceId (an id from audio_list_input_devices) is required.');
  if (NOT_AN_INPUT.has(deviceId)) {
    return invalid(action, `“${deviceId}” is not an audio input (it records silence). Choose one from audio_list_input_devices.`);
  }
  const engine = await getSharedEngine();
  const r = await engine.setAudioInputDevice(deviceId);
  if (!r.ok) {
    const unavailable = inputOpenFailure(r.error, deviceId);
    return engineFailure(action, unavailable ? { ...unavailable, retryable: true } : { error: r.error, errorCode: r.errorCode, retryable: r.retryable });
  }
  rememberInputDevice(deviceId);
  return { success: true, action, message: `Input set to ${deviceId}`, changes: { deviceId, switched: true } };
};

/**
 * #575: Settings' input meter on the store path: the core's metering (core-recording-monitoring), with ALSA's null
 * device refused and an input that cannot open said as the device's problem (D-872).
 */
async function monitoring(action: 'input_monitoring_start' | 'input_monitoring_stop', params: Record<string, unknown>): Promise<OperationResult> {
  if (action === 'input_monitoring_start' && typeof params.deviceId === 'string' && NOT_AN_INPUT.has(params.deviceId)) {
    return invalid(action, `“${params.deviceId}” is not an audio input (it records silence). Choose one from audio_list_input_devices.`);
  }
  // #591 census (D-872): no input at all is refused up front in the user's words, as a take is (NO_INPUT_DEVICE),
  // never left to the engine's internal error
  if (action === 'input_monitoring_start' && (typeof params.deviceId !== 'string' || params.deviceId === '')) {
    const none = await noInputRefusal(await getSharedEngine());
    if (none) return engineFailure(action, none);
  }
  const r = await recordingMonitoringResult(action, params);
  if (r.success) return r;
  const unavailable = inputOpenFailure(r.message, typeof params.deviceId === 'string' ? params.deviceId : '');
  return unavailable ? engineFailure(action, { ...unavailable, retryable: true }) : r;
}
const input_monitoring_start: Handler = (params) => monitoring('input_monitoring_start', params);
const input_monitoring_stop: Handler = (params) => monitoring('input_monitoring_stop', params);

/** Served only under the store-recording lab switch (tool-registry.ts consults it after CORE_TOOL_HANDLERS). */
export const CORE_STORE_RECORDING_TOOL_HANDLERS: Readonly<Record<string, Handler>> = {
  recording_start,
  recording_stop,
  recording_attach,
  recording_store_status,
  recording_sessions,
  recording_tracks,
  recording_session_retire,
  recording_audio_delete,
  recording_store_resolve,
  audio_set_input_device,
  input_monitoring_start,
  input_monitoring_stop,
  recording_get_input_level: CORE_RECORDING_READ_HANDLERS.recording_get_input_level!,
};
