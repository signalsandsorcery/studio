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
import path from 'path';
import { randomUUID } from 'crypto';
import { DomainEventBus } from './domain-event-bus';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { inputOpenFailure, noInputDeviceMessage, offeredInputDevices } from './input-device-requirements';
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import { getSharedEngine, onSharedEngineEvent, type EngineEvent } from '../../audio-engine/engine-client';
import type { RecStoreMethod } from '../../audio-engine/engine-mixins/audio';

/** A chunk of a store take this process started, as its `recording.chunkFinalized` told it. */
export interface StoreChunk {
  sessionId: string;
  chunkIndex: number;
  filePath: string;
  sampleRate: number;
  channels: number;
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
  };
  s.chunks.set(chunkIndex, chunk);
  byPath.set(path.resolve(filePath), chunk);
}

function listen(): void {
  if (!unsubscribe) unsubscribe = onSharedEngineEvent(noteChunk);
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

export async function startStoreTake(
  projectId: string,
  deviceId: string,
  opts: { channels?: number; bitDepth?: 16 | 24 | 32; sampleRate?: number }
): Promise<BridgeResult<{ sessionId: string }>> {
  listen();
  const engine = await getSharedEngine();
  if (!deviceId) {
    const none = await noInputRefusal(engine);
    if (none) return none;
  }
  // #575: the store opens a moment after the project (state `opening`): a take asked for in that moment (Record
  // pressed right away) waits for it, up to STORE_OPEN_WAIT_MS, instead of failing. A store blocked for any other
  // reason refuses at once, as before.
  let r = await engine.startStoreRecording(deviceId, opts);
  for (const until = Date.now() + STORE_OPEN_WAIT_MS; !r.ok && whyOf(r.details) === 'storeBlocked' && Date.now() < until; ) {
    const st = await engine.recStoreCall<{ state?: unknown }>('recStore.status', {});
    if (!st.ok || st.data?.state !== 'opening') break;
    await storeWait(STORE_OPEN_POLL_MS);
    r = await engine.startStoreRecording(deviceId, opts);
  }
  if (!r.ok) {
    const unavailable = inputOpenFailure(r.error, deviceId);
    if (unavailable) return { ok: false, ...unavailable, retryable: true };
    return { ok: false, error: r.error ?? 'startRecording failed', errorCode: r.errorCode, retryable: r.retryable, details: r.details };
  }
  const sid = r.data?.sessionId;
  if (typeof sid !== 'string' || !/^[0-9a-f]{32}$/.test(sid)) {
    return { ok: false, error: 'the engine started a take but named no store session', errorCode: 'INVALID_ENGINE_RESPONSE' };
  }
  sessions.set(sid, { sessionId: sid, projectId, chunks: new Map(), attached: new Set(), stopped: false, settling: false, startedAt: Date.now(), durationMs: null });
  live = sid;
  return { ok: true, data: { sessionId: sid } };
}

/** Stop the live store take (every chunk is told before the reply, B10); marks its session stopped. */
export async function stopStoreTake(): Promise<Awaited<ReturnType<Awaited<ReturnType<typeof getSharedEngine>>['stopRecording']>> & { sessionId?: string }> {
  const engine = await getSharedEngine();
  const sid = live;
  const r = await engine.stopRecording();
  if (sid) {
    const s = sessions.get(sid);
    // A refused stop (no take) also ends this process's take: the core says none is live.
    if (s && (r.ok || r.errorCode === 'NOT_RECORDING')) {
      s.stopped = true;
      s.durationMs = r.ok && r.data ? r.data.durationMs : null;
      live = null;
      void settle(s);
      // #575: the take is in the store (every chunk was told before the reply): the recorded-takes list reads again.
      if (r.ok) emitStoreTakeStopped(s.durationMs);
    }
  }
  return sid ? { ...r, sessionId: sid } : r;
}

function emitStoreTakeStopped(durationMs: number | null): void {
  try {
    DomainEventBus.getInstance().emit(makeDomainEvent('recording:stopped', durationMs !== null ? { durationMs } : {}));
  } catch {
    // no bus (tests without one): the list still reads on its own refresh
  }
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

/** An attach outcome (`inserted` / `refused` / `abandoned`) as a result. */
function outcome(o: unknown, clipId: string): StoreAttachResult | null {
  const r = record(o);
  if (!r) return null;
  if (r.kind === 'inserted') return { ok: true, clipId: typeof r.clipId === 'string' ? r.clipId : clipId };
  if (r.kind === 'refused') {
    const code = typeof r.code === 'string' ? r.code : 'ATTACH_REFUSED';
    return { ok: false, error: `the recording store refused the attach (${code})`, errorCode: code, retryable: r.retryable === true, uncertain: false };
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
  const r = await call<Record<string, unknown>>(
    'recStore.attach',
    {
      operationId,
      sid: chunk.sessionId,
      chunkIndex: chunk.chunkIndex,
      clipId,
      target: { trackId, startFrames: Math.max(0, Math.round(startFrames)) },
      ...(crossProject ? { crossProject: true } : {}),
    },
    ATTACH_TIMEOUT_MS
  );
  let result: StoreAttachResult;
  if (r.ok) {
    result = outcome(r.data?.outcome, clipId) ?? { ok: false, error: 'the engine answered the attach with no outcome', errorCode: 'INVALID_ENGINE_RESPONSE', uncertain: true };
  } else if (r.errorCode === undefined || r.errorCode === 'RPC_TIMEOUT' || r.errorCode === 'UNCERTAIN') {
    // The transport lost the reply (an engine refusal always carries its code): it may have applied.
    result = await readBack(operationId, clipId);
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
  if (live === sid) live = null;
}

/** @internal tests only */
export function _resetCoreRecordingStoreForTesting(): void {
  unsubscribe?.();
  unsubscribe = null;
  sessions.clear();
  byPath.clear();
  live = null;
}
