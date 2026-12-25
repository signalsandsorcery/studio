/**
 * S-866 A1+A2 (ADR 0010 S-866 amendment section 14): recording on core projects goes to the core's recording store.
 *
 * - A take starts with `audio.startRecording{store:true}` (no `outputDir`); its chunks arrive as the usual
 *   `recording.chunkFinalized` events, each file under `<recBase>/audio/<sessionId>/`. This module remembers which
 *   file is which session's chunk, for the take this process started.
 * - A chunk becomes a clip through `recStore.attach` (the core imports the chunk into the package, inserts the clip with
 *   its provenance and answers once that is durable). A lost reply is never replayed: `recStore.readIntent` says what
 *   happened to the operation.
 * - A stopped session whose every chunk is attached is retired and its audio deleted (the clips hold the audio now).
 *   A chunk that was never attached is never discarded here: the session stays in the store, listed by
 *   `recording_sessions`, until a user or agent retires it (`recording_session_retire`).
 *
 * The app keeps no ledger and no file of its own (D-674): the store is the record. Only the core's `recStore.deleteAudio`
 * removes anything under `recordings/` (section 1 rule 6).
 */
import { diskSpaceMessage, NO_SPACE_WHY } from '../../shared/disk-space-message';
import path from 'path';
import { captureCoreOperationGuard } from './core-operation-guard';
import { getCurrentCoreProject, onCoreProjectMoved, onCoreProjectStateChanged } from './core-project-state';
import { randomUUID } from 'crypto';
import { DomainEventBus } from './domain-event-bus';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { inputOpenFailure, noInputDeviceMessage, offeredInputDevices } from './input-device-requirements';
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import { getSharedEngine, peekSharedEngine, onSharedEngineEvent, type EngineEvent } from '../../audio-engine/engine-client';
import { followTakes } from '../../audio-engine/input-use';
import type { RecStoreMethod } from '../../audio-engine/engine-mixins/audio';
import { recordingEnded } from './recording-cut-notice';
import type { RecordedPass } from '../../shared/recording-gap';
import { currentCoreWrite } from './core-write-store';
import { TAKE_KEPT, TAKE_NO_MORE_CHANGES, TAKE_NOT_WRITTEN } from '../../shared/take-refused';

/** A chunk of a store take this process started, as its `recording.chunkFinalized` told it. */
export interface StoreChunk {
  sessionId: string;
  chunkIndex: number;
  filePath: string;
  sampleRate: number;
  channels: number;
  durationMs: number;
  /** Its frames in the whole recording, when the engine says them. */
  start?: number;
  end?: number;
}

interface StoreSession {
  sessionId: string;
  /** The core project (`core:<path>`) the take was started in. */
  projectId: string;
  chunks: Map<number, StoreChunk>;
  attached: Set<number>;
  stopped: boolean;
  settling: boolean;
  /** When the take started (ms since the epoch) and, once stopped, how long it ran: the store's record holds neither. */
  startedAt: number;
  durationMs: number | null;
}

/** What an attach did: the clip id, or why not (`uncertain`: the outcome is unknown, check the track). */
export type StoreAttachResult =
  | { ok: true; clipId: string }
  | { ok: false; error: string; errorCode?: string; retryable?: boolean; uncertain: boolean; why?: string };

/** The attach's wait: the core answers once the outcome is durable, after the import (bounded by 300 s in the core). */
export const ATTACH_TIMEOUT_MS = 330_000;
/** How long a lost attach reply is read back by `readIntent` while the operation is still in flight. */
export const INTENT_POLL_MS = 500;
export const INTENT_POLL_MAX = 20;

const sessions = new Map<string, StoreSession>();
const byPath = new Map<string, StoreChunk>();
let live: string | null = null;
let unsubscribe: (() => void) | null = null;

function record(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function noteChunk(event: EngineEvent): void {
  if (event.eventName !== 'recording.chunkFinalized') return;
  const p = event.params;
  const filePath = typeof p.filePath === 'string' ? p.filePath : '';
  const chunkIndex = p.chunkIndex;
  if (!filePath || typeof chunkIndex !== 'number' || !Number.isSafeInteger(chunkIndex) || chunkIndex < 1) return;
  const s = sessions.get(path.basename(path.dirname(filePath)));
  if (!s) return; // not a store take of this process (a legacy outputDir take, or another client's)
  const chunk: StoreChunk = {
    sessionId: s.sessionId,
    chunkIndex,
    filePath,
    sampleRate: typeof p.sampleRate === 'number' ? p.sampleRate : 0,
    channels: typeof p.channels === 'number' ? p.channels : 1,
    durationMs: typeof p.durationMs === 'number' ? p.durationMs : 0,
    ...(typeof p.recorderSampleStart === 'number' && typeof p.recorderSampleEnd === 'number' ? { start: p.recorderSampleStart, end: p.recorderSampleEnd } : {}),
  };
  s.chunks.set(chunkIndex, chunk);
  byPath.set(path.resolve(filePath), chunk);
}

/**
 * The engine ended the live take by itself. Whoever started it, also a tool with no Recorder open, it is over: Stop
 * settles it here, and a panel's own Stop joins that one. Otherwise closing Studio asks about a take that no longer runs.
 */
function noteEnd(event: EngineEvent): void {
  const ended = recordingEnded(event);
  if (!ended) return;
  // A moment later: a start that the engine has answered in the same breath is taken in first.
  setImmediate(() => {
    if (!live) return;
    if (!ended.empty && path.basename(path.dirname(String(event.params?.filePath))) !== live) return; // an earlier take's file
    void stopStoreTake().catch(() => undefined);
  });
}

function listen(): void {
  if (!unsubscribe) unsubscribe = onSharedEngineEvent((event) => { noteChunk(event); noteEnd(event); });
}

/** The live store take's session id, or null. */
export function liveStoreSession(): string | null {
  return live;
}

/** How long a take waits for a store that is still opening, and how often it looks (#575). */
export const STORE_OPEN_WAIT_MS = 10_000;
const STORE_OPEN_POLL_MS = 250;
let storeWait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Test seam: the wait between looks (null restores the timer). */
export function _setStoreOpenWaitForTesting(wait: ((ms: number) => Promise<void>) | null): void {
  storeWait = wait ?? ((ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)));
}
function whyOf(details: unknown): string | undefined {
  const why = details !== null && typeof details === 'object' ? (details as Record<string, unknown>).why : undefined;
  return typeof why === 'string' ? why : undefined;
}

/** Start a store take for `projectId`; its session id. Throws the engine's refusal as an Error with `code`. */
/**
 * D-872: no real input at all (the platform default asked for, or Settings' meter started) is refused before the
 * engine is asked, with the remedy: `NO_INPUT_DEVICE`. A list the engine could not give is not a refusal (null: the
 * call then reports its own open failure).
 */
export async function noInputRefusal(
  engine: { listInputDevices(): Promise<BridgeResult<{ devices: Array<{ deviceId: string }> }>> }
): Promise<{ ok: false; error: string; errorCode: 'NO_INPUT_DEVICE'; retryable: true } | null> {
  let devices: Array<{ deviceId: string }> | null = null;
  try {
    const list = await engine.listInputDevices();
    devices = list.ok && list.data && Array.isArray(list.data.devices) ? list.data.devices : null;
  } catch {
    devices = null;
  }
  if (devices && offeredInputDevices(devices, () => true).length === 0) {
    return { ok: false, error: noInputDeviceMessage(), errorCode: 'NO_INPUT_DEVICE', retryable: true };
  }
  return null;
}

type StorePeer = ReturnType<Awaited<ReturnType<typeof getSharedEngine>>['captureStoreRecordingPeer']>;
interface StoreAdmission {
  projectId: string;
  current(): boolean;
  release(): void;
}
let pendingAdmission: StoreAdmission | undefined;
let quitReservation: object | undefined;
let projectChange: object | undefined;

/** Unlike Quit, a project switch must not cancel a recording lookup. */
export function reserveRecordingProjectChange(): (() => void) | undefined {
  if (projectChange || quitReservation || pendingAdmission || starting || startUncertain || live) return;
  const owner = {};
  projectChange = owner;
  return () => {
    if (projectChange === owner) projectChange = undefined;
  };
}

/** Claim idle before any irreversible shutdown step. A delayed lookup never gets to start afterwards. */
export function reserveRecordingQuit(): (() => void) | undefined {
  if (quitReservation || starting || startUncertain || live) return;
  const owner = {};
  quitReservation = owner;
  pendingAdmission?.release();
  return () => {
    if (quitReservation === owner) quitReservation = undefined;
  };
}

/** Both entry points reserve before their first await. A move followed by a move back still cancels the old intent. */
export function reserveStoreStart(projectId: string): StoreAdmission | undefined {
  if (projectChange || quitReservation || pendingAdmission || starting || startUncertain || live || getCurrentCoreProject()?.id !== projectId) return;
  const check = captureCoreOperationGuard('The recording project changed during preparation.');
  try { check(); } catch { return; }
  let valid = true;
  const invalidate = () => { valid = false; };
  const offState = onCoreProjectStateChanged(invalidate);
  const offMove = onCoreProjectMoved(invalidate);
  const admission: StoreAdmission = {
    projectId,
    current() {
      if (!valid || pendingAdmission !== admission) return false;
      try { check(); return true; } catch { return false; }
    },
    release() {
      if (pendingAdmission !== admission) return;
      pendingAdmission = undefined;
      invalidate();
      offState();
      offMove();
    },
  };
  pendingAdmission = admission;
  return admission;
}

type StartRequest = {
  /** The panel that records; none for a tool. */
  panel?: string;
  admission?: StoreAdmission;
  peer?: StorePeer;
  cancelled: boolean;
  sent: boolean;
  result?: Promise<BridgeResult<{ sessionId: string }>>;
};
let starting: StartRequest | undefined;
let startUncertain: StartRequest | undefined;
let activeStart: StartRequest | undefined;

/** Why no take began, in the musician's words where the engine's name its own parts. */
function notStarted(r: { error?: string; details?: unknown }): string {
  const { need, free } = (r.details ?? {}) as { need?: number; free?: number };
  switch (whyOf(r.details)) {
    case 'noSpace': return diskSpaceMessage('record', need, free);
    case 'storeFull': return 'There are too many recorded takes. Discard some under "Recorded takes" in the Recorder, then record again.';
    case 'storeBlocked': return 'The place for recordings could not be opened. Check the disk, then record again.';
    default: return r.error ?? 'startRecording failed';
  }
}

export async function startStoreTake(
  projectId: string,
  deviceId: string,
  opts: { channels?: number; bitDepth?: 16 | 24 | 32; sampleRate?: number },
  admission?: StoreAdmission,
  panel?: string,
): Promise<BridgeResult<{ sessionId: string }>> {
  if (projectChange || quitReservation || admission !== pendingAdmission || (admission && (admission.projectId !== projectId || !admission.current()))) {
    return { ok: false, errorCode: 'RECORDING_START_CANCELLED', error: 'Recording start is no longer current.' };
  }
  if (startUncertain) return { ok: false, errorCode: 'RECORDING_START_UNCERTAIN', error: 'Check the current recording before starting another take.' };
  if (starting) return { ok: false, errorCode: 'RECORDING_START_PENDING', error: 'A recording is already starting.' };
  const request: StartRequest = { panel, admission, sent: false, cancelled: false };
  starting = request;
  request.result = Promise.resolve().then(() => startOwnedTake(request, projectId, deviceId, opts)).finally(() => {
    if (starting === request) {
      startUncertain = request.sent ? request : undefined;
      starting = undefined;
      publishRecordingState();
    }
  });
  publishRecordingState();
  return request.result;
}

async function startOwnedTake(
  request: StartRequest,
  projectId: string,
  deviceId: string,
  opts: { channels?: number; bitDepth?: 16 | 24 | 32; sampleRate?: number }
): Promise<BridgeResult<{ sessionId: string }>> {
  const cancelled = { ok: false, errorCode: 'RECORDING_START_CANCELLED', error: 'Recording cancelled before start.' };
  if (request.cancelled || request.admission?.current() === false) return cancelled;
  listen();
  const engine = await getSharedEngine();
  if (request.cancelled || request.admission?.current() === false) return cancelled;
  if (!deviceId) {
    const none = await noInputRefusal(engine);
    if (none) return none;
  }
  // #575: the store opens a moment after the project (state `opening`): a take asked for in that moment (Record
  // pressed right away) waits for it, up to STORE_OPEN_WAIT_MS, instead of failing. A store blocked for any other
  // reason refuses at once, as before.
  const peer = engine.captureStoreRecordingPeer(() => peekSharedEngine() === engine &&
    (starting === request || activeStart === request || startUncertain === request),
    () => !request.cancelled && request.admission?.current() !== false);
  request.peer = peer;
  const send = async () => {
    request.sent = true;
    const reply = await peer.startStoreRecording(deviceId, opts);
    // A definite refusal allows another attempt. Never repeat an unanswered start.
    if (!reply.ok && (whyOf(reply.details) === 'storeBlocked' || reply.errorCode === 'RECORDING_REFUSED' || reply.errorCode === 'RECORDING_UNSENT' ||
      inputOpenFailure(reply.error, deviceId))) request.sent = false;
    return reply;
  };
  if (request.cancelled || request.admission?.current() === false) return cancelled;
  let r = await send();
  for (const until = Date.now() + STORE_OPEN_WAIT_MS; !r.ok && whyOf(r.details) === 'storeBlocked' && Date.now() < until; ) {
    const st = await engine.recStoreCall<{ state?: unknown }>('recStore.status', {});
    if (!st.ok || st.data?.state !== 'opening') break;
    if (request.cancelled || request.admission?.current() === false) return cancelled;
    await storeWait(STORE_OPEN_POLL_MS);
    if (request.cancelled || request.admission?.current() === false) return cancelled;
    r = await send();
  }
  if (!r.ok) {
    const unavailable = inputOpenFailure(r.error, deviceId);
    if (unavailable) return { ok: false, ...unavailable, retryable: true };
    return { ok: false, error: notStarted(r), errorCode: r.errorCode, retryable: r.retryable, details: r.details };
  }
  const sid = r.data?.sessionId;
  if (typeof sid !== 'string' || !/^[0-9a-f]{32}$/.test(sid)) {
    return { ok: false, error: 'the engine started a take but named no store session', errorCode: 'INVALID_ENGINE_RESPONSE' };
  }
  sessions.set(sid, { sessionId: sid, projectId, chunks: new Map(), attached: new Set(), stopped: false, settling: false, startedAt: Date.now(), durationMs: null });
  live = sid;
  activeStart = request;
  stoppedPanelTake = undefined;
  request.sent = false;
  return { ok: true, data: { sessionId: sid } };
}

type StopResult = Awaited<ReturnType<Awaited<ReturnType<typeof getSharedEngine>>['stopRecording']>> & {
  sessionId?: string;
  confirmedChunk?: { projectId: string; index: number };
};
const pendingStops = new WeakMap<StoreSession, Promise<StopResult>>();

// A trusted main-process control may only Stop the confirmed take it displayed.
// Do not expose a renderer token, restart a missing peer, or resend after a lost reply.
const recoveryStops = new WeakMap<StoreSession | StartRequest, Promise<StopResult>>();
export function captureStoreStop(): (() => Promise<StopResult>) | undefined {
  const owner = live ? sessions.get(live) : undefined;
  const request = activeStart;
  if (!owner || !request?.peer || starting || startUncertain || recoveryStops.has(owner)) return;
  return () => {
    if (starting || startUncertain || activeStart !== request ||
        live !== owner.sessionId || sessions.get(owner.sessionId) !== owner) {
      return Promise.resolve({ ok: false, errorCode: 'RECORDING_STOP_SUPERSEDED', error: 'The active take changed.' });
    }
    return recoveryStops.get(owner) ?? stopStoreTake();
  };
}

type RecordingState = { phase: 'starting' | 'stopping' | 'idle' | 'unknown' } |
  { phase: 'live'; stop: () => Promise<{ ok: boolean }> };
const recordingObservers = new Set<() => void>();
function publishRecordingState(): void {
  for (const notify of [...recordingObservers]) {
    try { notify(); } catch { /* A stale menu must never prevent a recording operation. */ }
  }
}

export const recordingControl = {
  read(): RecordingState {
    if (starting) return { phase: 'starting' };
    if (startUncertain) return { phase: 'unknown' };
    if (!live) return { phase: 'idle' };
    const owner = sessions.get(live);
    if (owner && pendingStops.has(owner)) return { phase: 'stopping' };
    const stop = captureStoreStop();
    return stop ? { phase: 'live', stop } : { phase: 'unknown' };
  },
  watch(refresh: () => void): () => void {
    recordingObservers.add(refresh);
    return () => { recordingObservers.delete(refresh); };
  },
};

followTakes(recordingControl);

/** A panel is about to be turned off: its recording ends while the panel can still be told of the last chunk. */
export async function stopTakeOfPanel(panel: string): Promise<void> {
  if ((starting ?? activeStart)?.panel === panel) await stopStoreTake();
}

/** Reserve the take before engine lookup so concurrent callers share one stop. */
export function stopStoreTake(): Promise<StopResult> {
  const request = starting;
  if (!request && pendingAdmission && !live && !startUncertain) {
    pendingAdmission.release();
    return Promise.resolve({ ok: false, errorCode: 'RECORDING_START_CANCELLED', error: 'Recording cancelled before start.' });
  }
  if (request?.result) {
    request.cancelled = true;
    return request.result.then(result => {
      if (!result.ok || !result.data) return { ok: false, error: result.error, errorCode: result.errorCode };
      if (live !== result.data.sessionId) return { ok: false, errorCode: 'RECORDING_STOP_SUPERSEDED', error: 'The active take changed.' };
      return stopStoreTake();
    });
  }
  const owner = live ? sessions.get(live) : undefined;
  const identity = owner ?? startUncertain;
  if (!identity) return stopOwnedTake(undefined).finally(publishRecordingState);
  // The tool, Recorder and native menu share a single write even after its promise
  // settles. Without a session ID the original Start request still owns recovery.
  const prior = recoveryStops.get(identity);
  if (prior) return prior;
  const job = Promise.resolve().then(() => {
    if (!owner && startUncertain !== identity) {
      return { ok: false as const, errorCode: 'RECORDING_STOP_SUPERSEDED', error: 'The recording request changed.' };
    }
    return stopOwnedTake(owner);
  }).then(result => {
    // Only a definite pre-write refusal permits another explicit attempt.
    if (!result.ok && result.errorCode === 'RECORDING_UNSENT') recoveryStops.delete(identity);
    return result;
  }).finally(() => {
    if (owner) pendingStops.delete(owner);
    publishRecordingState();
  });
  if (owner) pendingStops.set(owner, job);
  recoveryStops.set(identity, job);
  publishRecordingState();
  return job;
}

async function stopOwnedTake(owner: StoreSession | undefined): Promise<StopResult> {
  // A replacement can reuse an ID. Only the original session object owns this reply.
  const original = owner ? activeStart : startUncertain;
  const current = () => owner ? live === owner.sessionId && sessions.get(owner.sessionId) === owner && activeStart === original
    : live === null && startUncertain === original;
  const superseded = (): StopResult => ({
    ok: false, errorCode: 'RECORDING_STOP_SUPERSEDED',
    error: 'The current take changed while stopping. Check the active recording before trying again.',
  });
  if (!current()) return superseded();
  // Only an explicit recovery with no local take or unresolved start can acquire a link.
  const engine = original ? original.peer : await getSharedEngine();
  if (!engine || !current()) return superseded();
  const r = await engine.stopRecording();
  if (!current()) return superseded();
  if (!owner && (r.ok || r.errorCode === 'NOT_RECORDING')) startUncertain = undefined;
  if (!owner) return r;
  if (r.ok || r.errorCode === 'NOT_RECORDING') {
    owner.stopped = true;
    owner.durationMs = ranFor(owner, r.ok ? r.data : undefined);
    live = null;
    activeStart = undefined;
    if (original?.panel) tellPanelTakeStopped(original.panel, r);
    void settle(owner);
    if (r.ok) emitStoreTakeStopped(owner.durationMs);
  }
  // A count alone cannot establish an attachable file. Use the original session's
  // observed event, never the global path map (which can outlive that session).
  const final = r.ok && r.data ? owner.chunks.get(r.data.chunkIndex) : undefined;
  const confirmed = final && final.filePath === r.data?.finalChunkPath && !owner.attached.has(final.chunkIndex);
  return { ...r, sessionId: owner.sessionId,
    ...(confirmed ? { confirmedChunk: { projectId: owner.projectId, index: final.chunkIndex } } : {}) };
}

/** How long the whole take ran: a stop answers with its last part only, the parts before it told theirs. */
function ranFor(session: StoreSession, last: { chunkIndex?: number; durationMs: number } | undefined): number | null {
  const before = [...session.chunks.values()].filter(chunk => chunk.chunkIndex !== last?.chunkIndex);
  if (!last && before.length === 0) return null;
  return before.reduce((sum, chunk) => sum + chunk.durationMs, last?.durationMs ?? 0);
}

/** The last take of a panel, until the next start: how its Stop was answered. */
let stoppedPanelTake: { panel: string; result: StopResult } | undefined;
const stoppedListeners = new Set<(panel: string) => void>();

/**
 * A panel's take is over, whoever stopped it: the panel itself, the menu, the question at a closed window or a tool.
 * The panel must hear of it, or it goes on counting and never places what was played.
 */
function tellPanelTakeStopped(panel: string, result: StopResult): void {
  stoppedPanelTake = { panel, result: result.ok ? result : { ok: true, data: { finalChunkPath: '', durationMs: 0, chunkIndex: 0, sampleRate: 0, channels: 1 } } };
  for (const tell of [...stoppedListeners]) {
    try { tell(panel); } catch (err) { console.warn('[CoreRecordingStore] a listener for a stopped take threw:', err); }
  }
}

export function onPanelTakeStopped(listener: (panel: string) => void): () => void {
  stoppedListeners.add(listener);
  return () => { stoppedListeners.delete(listener); };
}

/** Stop as a panel asks for it: when its take is already stopped, the answer that stop had. */
export function stopTakeForPanel(panel: string | undefined): Promise<StopResult> {
  const over = stoppedPanelTake;
  if (over && over.panel === panel && !live && !starting && !startUncertain) return Promise.resolve(over.result);
  return stopStoreTake();
}

function emitStoreTakeStopped(durationMs: number | null): void {
  try {
    DomainEventBus.getInstance().emit(makeDomainEvent('recording:stopped', durationMs !== null ? { durationMs } : {}));
  } catch {
    // no bus (tests without one): the list still reads on its own refresh
  }
}

/** The takes of a recording of this process, as far as their frames are known; for a recording over a loop, one for each pass. */
export function passesOf(sessionId: string): RecordedPass[] {
  return [...(sessions.get(sessionId)?.chunks.values() ?? [])].flatMap(({ chunkIndex, start, end }) =>
    (start !== undefined && end !== undefined ? [{ number: chunkIndex, start, end }] : []));
}

/** When a take this process recorded started and how long it ran (null: recorded before this process started). */
export function storeTakeTiming(sid: string): { startedAt: number; durationMs: number | null } | null {
  const s = sessions.get(sid);
  return s ? { startedAt: s.startedAt, durationMs: s.durationMs } : null;
}

/** The store chunk a file is, when it is one of this process's store takes. */
export function storeChunkFor(filePath: string): StoreChunk | null {
  return byPath.get(path.resolve(filePath)) ?? null;
}

async function call<T>(method: RecStoreMethod, params: Record<string, unknown>, timeoutMs?: number): Promise<BridgeResult<T>> {
  const engine = await getSharedEngine();
  return engine.recStoreCall<T>(method, params, timeoutMs);
}

/** The attach was sent and the song's drive went away before it was written: the clip may be on its track. */
const PENDING = 'ATTACH_PENDING';

/** Every change is refused until the project is saved elsewhere or opened again, whatever an engine says of trying again. */
const NO_CHANGES = 'READ_ONLY';

/** Why a take is not on its track, as the person who sang it reads it. The code goes beside it. */
function refusedWords(code: string): string {
  switch (code) {
    case NO_CHANGES:
      return TAKE_NO_MORE_CHANGES;
    case 'ATTACH_OTHER_PROJECT':
      return 'This take was recorded in another project.';
    case NO_SPACE_WHY:
      return `${diskSpaceMessage('add the take to the project')} ${TAKE_KEPT}`;
    case 'ATTACH_ALREADY_CLAIMED':
      return 'This take is on a track already.';
    case 'IMPORT_FAILED':
      return TAKE_NOT_WRITTEN;
    default:
      return `The take could not be added to the track. ${TAKE_KEPT} Try to add it from there.`;
  }
}

/** A folder that may not be written is opened again by a person, so the take can go in then, whatever the engine expects. */
const mayTryAgain = (retryable: unknown, details: unknown): boolean => retryable === true || record(details)?.cause === 'notAllowed';

/** An attach outcome (`inserted` / `refused` / `abandoned`) as a result. */
function outcome(o: unknown, clipId: string): StoreAttachResult | null {
  const r = record(o);
  if (!r) return null;
  if (r.kind === 'inserted') return { ok: true, clipId: typeof r.clipId === 'string' ? r.clipId : clipId };
  if (r.kind === 'refused') {
    const code = typeof r.code === 'string' ? r.code : 'ATTACH_REFUSED';
    console.warn(`[CoreRecordingStore] attach refused: ${code}${typeof r.reason === 'string' ? ` (${r.reason})` : ''}`);
    return { ok: false, error: refusedWords(code), errorCode: code, retryable: code !== NO_CHANGES && mayTryAgain(r.retryable, r.details), uncertain: false };
  }
  if (r.kind === 'abandoned') {
    return { ok: false, error: `the attach was abandoned (${typeof r.why === 'string' ? r.why : 'unknown'})`, errorCode: 'ATTACH_ABANDONED', retryable: true, uncertain: false };
  }
  return null;
}

/** A lost attach reply: read the operation back (never replay it). */
async function readBack(operationId: string, clipId: string): Promise<StoreAttachResult> {
  for (let i = 0; i < INTENT_POLL_MAX; i++) {
    const r = await call<Record<string, unknown>>('recStore.readIntent', { operationId });
    if (r.ok && r.data) {
      if (r.data.state === 'done') {
        const done = outcome(r.data.outcome, clipId);
        if (done) return done;
      }
      if (r.data.state !== 'inFlight') break;
    } else if (r.errorCode === 'NOT_FOUND') {
      // Not in this core process: never sent, or the core restarted (its reconcile at the next open settles it).
      break;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, INTENT_POLL_MS));
  }
  return { ok: false, error: `the attach's outcome is not known yet (operation ${operationId}): check the track, or read it with recording_sessions`, errorCode: 'ATTACH_UNKNOWN', uncertain: true };
}

/**
 * Attach a store chunk as a clip on `trackId` at `startFrames` (frames at the chunk's rate). Once the session is
 * stopped and every chunk is attached, the session is retired and its audio deleted.
 */
export async function attachStoreChunk(chunk: StoreChunk, trackId: string, startFrames: number, crossProject = false): Promise<StoreAttachResult> {
  // The store's id grammar: 1 to 64 bytes of [A-Za-z0-9_-] (rec-store refuses anything else, so a colon here made
  // every attach fail with storeRefused). `app-` keeps the app's own operations recognisable.
  const operationId = `app-${randomUUID()}`;
  const clipId = randomUUID();
  const group = currentCoreWrite()?.group;
  const r = await call<Record<string, unknown>>(
    'recStore.attach',
    {
      operationId,
      sid: chunk.sessionId,
      chunkIndex: chunk.chunkIndex,
      clipId,
      target: { trackId, startFrames: Math.max(0, Math.round(startFrames)) },
      ...(crossProject ? { crossProject: true } : {}),
      // The clip belongs to the step that made its track. An engine that does not know the field ignores it.
      ...(group !== undefined ? { group } : {}),
    },
    ATTACH_TIMEOUT_MS
  );
  let result: StoreAttachResult;
  if (r.ok) {
    result = outcome(r.data?.outcome, clipId) ?? { ok: false, error: 'the engine answered the attach with no outcome', errorCode: 'INVALID_ENGINE_RESPONSE', uncertain: true };
  } else if (r.errorCode === undefined || r.errorCode === 'RPC_TIMEOUT' || r.errorCode === 'UNCERTAIN') {
    // The transport lost the reply (an engine refusal always carries its code): it may have applied.
    result = await readBack(operationId, clipId);
  } else if (r.errorCode === PENDING) {
    result = { ok: false, error: "The project's disk went away while the take was being added. Connect it again, then look at the track before you add the take once more.", errorCode: PENDING, retryable: false, uncertain: true };
  } else if (r.errorCode === NO_CHANGES || r.errorCode === 'ATTACH_OTHER_PROJECT' || r.errorCode === 'IMPORT_FAILED') {
    console.warn(`[CoreRecordingStore] attach refused: ${r.errorCode} (${r.error})`);
    result = { ok: false, error: refusedWords(r.errorCode), errorCode: r.errorCode, retryable: r.errorCode === 'IMPORT_FAILED' && mayTryAgain(r.retryable, r.details), uncertain: false };
  } else {
    const why = record(r.details)?.why;
    result = { ok: false, error: r.error ?? 'the attach failed', errorCode: r.errorCode, retryable: r.retryable, uncertain: false, ...(typeof why === 'string' ? { why } : {}) };
  }
  if (result.ok) {
    const s = sessions.get(chunk.sessionId);
    if (s) {
      s.attached.add(chunk.chunkIndex);
      void settle(s);
    }
  }
  return result;
}

/**
 * A stopped session whose every told chunk is attached: retire it (nothing discarded) and delete its audio. A failure
 * leaves the session in the store (listed, retirable by hand); it is logged, never thrown.
 */
async function settle(s: StoreSession): Promise<void> {
  if (!s.stopped || s.settling || s.chunks.size === 0) return;
  if ([...s.chunks.keys()].some((i) => !s.attached.has(i))) return;
  s.settling = true;
  try {
    const retired = await call<Record<string, unknown>>('recStore.retireSession', { sid: s.sessionId, discard: [] });
    if (!retired.ok || retired.data?.complete !== true) {
      console.warn(`[CoreRecordingStore] retire of ${s.sessionId} did not complete: ${retired.ok ? JSON.stringify(retired.data) : retired.error}`);
      return;
    }
    const deleted = await call<Record<string, unknown>>('recStore.deleteAudio', { sid: s.sessionId });
    if (!deleted.ok) console.warn(`[CoreRecordingStore] deleteAudio of ${s.sessionId} failed: ${deleted.error}`);
    forget(s.sessionId);
  } catch (err) {
    console.warn(`[CoreRecordingStore] settling ${s.sessionId} failed:`, err);
  } finally {
    s.settling = false;
  }
}

function forget(sid: string): void {
  const s = sessions.get(sid);
  if (!s) return;
  for (const c of s.chunks.values()) byPath.delete(path.resolve(c.filePath));
  sessions.delete(sid);
  if (live === sid) { live = null; activeStart = undefined; publishRecordingState(); }
}

/**
 * The engine process is gone, and a take or an unanswered start with it. Nothing can stop it any more: without this it
 * would run for ever here, and hold the project's reopening and Quit. The new engine offers what was played. True: there
 * was one.
 */
export function endTakeWithEngine(): boolean {
  const had = !!(starting || startUncertain || live);
  if (starting) { starting.cancelled = true; starting.sent = false; }
  startUncertain = undefined;
  activeStart = undefined;
  const owner = live ? sessions.get(live) : undefined;
  if (owner) owner.stopped = true;
  live = null;
  if (!had) return false;
  publishRecordingState();
  let back = (): void => undefined;
  const song = new Promise<void>((resolve) => { back = resolve; });
  endedWithEngine = { song, back };
  return true;
}

/** How long a panel's Stop waits for the song of a take that ended with its engine. */
export const SONG_BACK_WAIT_MS = 60_000;
let endedWithEngine: { song: Promise<void>; back(): void } | undefined;

/** The song is open again after a restart (or could not be opened): takes can go on tracks, and the list is read again. */
export function songIsBack(): void {
  if (!endedWithEngine) return;
  endedWithEngine.back();
  endedWithEngine = undefined;
  emitStoreTakeStopped(null);
}

/** The take ended with its engine: true once its song is open again, so that the finished passes find their scene. */
export async function waitedForSong(): Promise<boolean> {
  if (!endedWithEngine) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([endedWithEngine.song, new Promise<void>((resolve) => { timer = setTimeout(resolve, SONG_BACK_WAIT_MS); })]);
  clearTimeout(timer);
  return true;
}

/** @internal tests only */
export function _resetCoreRecordingStoreForTesting(): void {
  unsubscribe?.();
  unsubscribe = null;
  starting = undefined;
  startUncertain = undefined;
  activeStart = undefined;
  pendingAdmission?.release();
  quitReservation = undefined;
  projectChange = undefined;
  sessions.clear();
  byPath.clear();
  live = null;
  endedWithEngine = undefined;
  stoppedPanelTake = undefined;
  stoppedListeners.clear();
}
