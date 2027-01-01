import { assertSmokeConnection, assertSmokeRpc, captureSmokeLease, smokeEnabled, type SmokeLease } from '../main/services/packaged-smoke-lifecycle';
/**
 * EngineClientCore — the JSON-RPC transport + connection layer for the
 * engine client, extracted from engine-client.ts (god-file split W8).
 * EngineClient extends this; the ~150 domain methods live in the subclass and
 * reach the transport via the protected callMethod/callMethodWithTimeout.
 */
import { assertCoreOperationCurrent, currentCoreOperationGuard, runInCoreOperationGuard, type CoreOperationGuard } from '../main/services/core-operation-guard';
import * as net from 'net';
import { StringDecoder } from 'string_decoder';
import { trackEngineConnected, trackEngineDisconnected } from '../main/services/analytics';
import {
  DEFERRED_UNTIL_STOP,
  ENGINE_BUSY_PLUGIN_LOADING,
  JSON_RPC_METHOD_NOT_FOUND,
  METHOD_NOT_FOUND,
  RPC_TIMEOUT,
} from './bridge-interface';
import type { BridgeResult, EngineConfig } from './bridge-interface';
import type { EngineEvent, EngineEventListener, RpcLatencyStats } from './engine-client';
import { AUTO_RETRIED_ENGINE_METHODS } from './engine-busy';
import { rpcTimeoutFor } from './arrangement-doc-rpc';
import { markPluginInstancesChanged, quietScopeOf } from './plugin-quiet-period';
import { noteInputCall } from './input-use';
import { noteSoundCallAnswered, noteSoundCallSent, noteSoundCallUnserved, noteSoundEngineEvent } from './sound-activity';
import { REPLY_SHAPE, checkReply } from './reply-schemas';
import { FEATURE_ABSENT_CODES, isEngineFeatureAbsent } from './engine-feature-absent';
import { noteEngineMessage } from './engine-liveness';
import type { SharedLinkPingOutcome } from './shared-link-ping';
import { enginePeerKind } from './engine-peer-kind';
import { appDiag } from '../main/services/diagnostics/diag-log';
import { currentRequestCorr } from './request-corr';
import { coreMethodGate, type TrialGate, type TrialStripKind } from '../main/services/trial-core-guards';
import { traceEngineEvent, traceLevelStream, traceRpcReply, traceRpcSend } from './scene-switch-trace';

/** JSON-RPC request format for the engine */
interface EngineRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: Record<string, unknown>;
  /**
   * S-484 (the 0001 amendment): the call's correlation id, on engine CORE requests only (a C++ engine request never
   * carries it, D-418). Top level, outside `params`, so no method's params or digest change.
   */
  corr?: string;
}

/** JSON-RPC response format from the engine */
interface EngineResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

/** JSON-RPC notification (event) format from the engine (no 'id', no response) */
interface EngineWireNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

/** Default configuration for the engine connection (the manager records the real port; 9998 is the first of 9998-10010). */
const DEFAULT_CONFIG: Partial<EngineConfig> = {
  enginePort: 9998,
};

/**
 * Minimum gap between 'pluginBusy' engine events so a user repeatedly clicking
 * a control during a long preset load gets one toast, not a stream.
 */
const PLUGIN_BUSY_EMIT_THROTTLE_MS = 4000;

/**
 * Event streams never logged per event: panelBusLevels (~15 Hz while a strip meter is visible),
 * arrangementLevels (the arrangement meters) and arrangementRenderProgress (S-268: 10 Hz for a whole
 * render — a 48 s desktop master logged ~480 five-line objects) and sceneLevels (S-374: the scene
 * cards' meters, ~15 Hz while a card meter is visible). The engine-side kQuietMethods equivalent for
 * events.
 */
export const QUIET_ENGINE_EVENTS: ReadonlySet<string> = new Set([
  'panelBusLevels',
  'arrangementLevels',
  'arrangementRenderProgress',
  'sceneLevels',
  // S-555: the core's plugin scan progress (up to 4 a second for minutes); core-first-scan.ts shows it in a toast.
  'pluginScanProgress',
]);

/**
 * Thrown by sendRequest when the engine has not answered within the request's
 * budget. A distinct type (surfaced as BridgeResult.errorCode RPC_TIMEOUT) so
 * callers branch on it structurally: a timed-out MUTATION may still be applied
 * by the engine once it catches up, so it must never be blindly re-issued —
 * plugin.load did exactly that and stacked two Kontakt 8 instances on one
 * track (2026-09-04).
 */
export class RpcTimeoutError extends Error {
  readonly errorCode = RPC_TIMEOUT;

  constructor(
    readonly method: string,
    readonly timeoutMs: number
  ) {
    super(`Request timeout: ${method}`);
    this.name = 'RpcTimeoutError';
  }
}

/** The engine's longest request line, without its line break (`crates/wire` `MAX_LINE_BYTES`). */
export const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
/** A request too long for the engine: refused here, so nothing of it was sent and nothing was changed. */
export const REQUEST_TOO_LARGE = 'REQUEST_TOO_LARGE';

/**
 * The engine discards a longer line and answers it without the request's id, so the caller would wait out its whole
 * time and could not tell whether the change was made.
 */
export function requestTooLarge(line: string): EngineResponse['error'] | null {
  if (line.length * 3 <= MAX_REQUEST_BYTES) return null; // UTF-8 takes at most 3 bytes per UTF-16 unit
  const bytes = Buffer.byteLength(line, 'utf8');
  if (bytes <= MAX_REQUEST_BYTES) return null;
  const mb = (n: number): string => `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return {
    code: -32600,
    message: `This is too large to send to the audio engine: ${mb(bytes)}, and at most ${mb(MAX_REQUEST_BYTES)} fits. Nothing was changed.`,
    data: { errorCode: REQUEST_TOO_LARGE, retryable: false, details: { bytes, limit: MAX_REQUEST_BYTES } },
  };
}

/** What the bridge reads of a JSON-RPC error's `data` (the engine's typed refusal). */
interface EngineErrorData {
  errorCode?: unknown;
  retryable?: unknown;
  messageThreadStallMs?: unknown;
  details?: unknown;
}

function engineErrorData(error: { data?: unknown }): EngineErrorData | undefined {
  return error.data !== null && typeof error.data === 'object' ? (error.data as EngineErrorData) : undefined;
}

/**
 * S-371: the ONE mapping of an engine error reply to a failed BridgeResult, shared by callMethod and
 * callMethodWithTimeout so they can't drift again (the timeout variant dropped `details`, so
 * arrangement.build's INVALID_PLAN [{path, message}] never reached the S-125 strip and one bad clip
 * silenced the whole arrangement). The engine's typed `error.data.errorCode` (+ retryable, details)
 * passes through so callers branch structurally, never on the human message. No typed code + JSON-RPC
 * -32601: this engine binary does not serve the method (an app ahead of its engine), tagged
 * METHOD_NOT_FOUND so callers can feature-detect a new RPC.
 */
export function engineErrorResult<T>(error: { code: number; message: string; data?: unknown }): BridgeResult<T> {
  const data = engineErrorData(error);
  const errorCode =
    typeof data?.errorCode === 'string'
      ? data.errorCode
      : error.code === JSON_RPC_METHOD_NOT_FOUND
        ? METHOD_NOT_FOUND
        : undefined;
  return {
    ok: false,
    error: error.message,
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(typeof data?.retryable === 'boolean' ? { retryable: data.retryable } : {}),
    ...(data?.details !== undefined ? { details: data.details } : {}),
  };
}

/**
 * A request that ended without an answer. A request refused for want of a connection, or whose write threw, handed
 * nothing to the engine; any other one may have been applied.
 */
export function unansweredResult<T>(error: unknown): BridgeResult<T> {
  const message = error instanceof Error ? error.message : String(error);
  return {
    ok: false,
    error: message,
    ...(error instanceof RpcTimeoutError ? { errorCode: error.errorCode } : {}),
    unanswered: /Not connected|ECONNREFUSED|^Socket write failed/.test(message) ? 'notSent' : 'unknown',
  };
}

/**
 * S-468 H1: an ok reply, checked against the method's reply shape (reply-schemas.ts). A reply that
 * does not fit becomes `{ok:false, errorCode:'REPLY_SHAPE', details:{method, path}}`; a method with
 * no check passes through unchanged, as before.
 */
export function okReplyResult<T>(method: string, result: unknown): BridgeResult<T> {
  const checked = checkReply(method, result);
  if (checked.ok) return { ok: true, data: checked.data as T };
  return {
    ok: false,
    error: `Engine reply for '${method}' has an unexpected shape at ${checked.path || '(root)'}: ${checked.message}`,
    errorCode: REPLY_SHAPE,
    details: { method, path: checked.path },
  };
}

/**
 * S-468 H2: an error reply used to leave no trace in main.log when its caller ignored the result. Now one
 * `[EngineCalls] error <method> <code>` line per (method, code) per window; repeats are counted.
 */
const ERROR_LOG_WINDOW_MS = 30_000;
const errorLogState = new Map<string, { at: number; suppressed: number }>();

export function logEngineErrorReply(method: string, failed: BridgeResult<unknown>, now: number = Date.now()): void {
  const code = failed.errorCode ?? 'ERROR';
  const key = `${method} ${code}`;
  const seen = errorLogState.get(key);
  if (seen && now - seen.at < ERROR_LOG_WINDOW_MS) {
    seen.suppressed += 1;
    return;
  }
  const repeats = seen && seen.suppressed > 0 ? ` (+${seen.suppressed} more in the last ${Math.round((now - seen.at) / 1000)}s)` : '';
  errorLogState.set(key, { at: now, suppressed: 0 });
  const line = `[EngineCalls] error ${method} ${code}: ${String(failed.error ?? '').slice(0, 200)}${repeats}`;
  // An unserved method is often a deliberate feature probe (METHOD_NOT_FOUND → "older engine"): logged, not warned.
  if (FEATURE_ABSENT_CODES.has(code)) console.log(line);
  else console.warn(line);
}

export function __resetEngineErrorLogForTesting(): void {
  errorLogState.clear();
}

/** Opaque original socket/port/core-peer binding; never a reconnect permission. */
export interface CoreCheckpointPeerLease { assertCurrent(): void }

/** B125: a latency-only original peer binding. No reconnect or replay permission. */
export interface CoreRecordingLatencyPeer {
  assertCurrent(): void;
  setOnce(samples: number): Promise<BridgeResult<unknown>>;
  getOnce(): Promise<BridgeResult<unknown>>;
  /** One click of the engine's own, found again in the input. It stores nothing. */
  clickOnce(): Promise<BridgeResult<unknown>>;
}

/**
 * S-704 (trial guard 3, dev-only): what a strip uuid is in the OPEN core document (a track, a scene's bus, a scene), or
 * null. Read lazily (only edit mode asks), so this client never loads the document runtime otherwise.
 */
function trialOpenDocumentStripKind(id: string): TrialStripKind | null {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { activeCoreDocument } = require('../main/services/core-document-runtime') as typeof import('../main/services/core-document-runtime');
  const active = activeCoreDocument();
  if (!active) return null;
  for (const deck of active.doc.project.decks) {
    for (const scene of deck.scenes) {
      if (scene.id === id) return 'scene';
      if (scene.buses.some((b) => b.id === id)) return 'bus';
      if (scene.tracks.some((t) => t.id === id)) return 'track';
    }
  }
  return null;
}

/**
 * S-711 r2/r3 (trial guard 4, dev-only): how many ENABLED External slots the track has in the scene named, in the OPEN
 * core document, or null (no document, no such scene, or the track is not in it). Read lazily, only for a stem render.
 */
export function trialOpenDocumentEnabledExternals(sceneId: string, trackId: string): number | null {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { activeCoreDocument } = require('../main/services/core-document-runtime') as typeof import('../main/services/core-document-runtime');
  const active = activeCoreDocument();
  if (!active) return null;
  for (const deck of active.doc.project.decks) {
    const scene = deck.scenes.find((x) => x.id === sceneId);
    if (!scene) continue;
    const t = scene.tracks.find((x) => x.id === trackId);
    return t ? t.chain.filter((slot) => slot.type === 'external' && slot.enabled).length : null;
  }
  return null;
}

export class EngineClientCore {
  private config: EngineConfig;
  private requestId: number = 0;
  protected connected: boolean = false;
  private socket: net.Socket | null = null;
  /** S-250: the unfinished line's pieces, and the decoder that keeps a split UTF-8 character whole. */
  private partialLine: string[] = [];
  private decoder: StringDecoder = new StringDecoder('utf8');
  private pendingRequests: Map<
    number,
    {
      resolve: (value: EngineResponse) => void;
      reject: (error: Error) => void;
      timeout: NodeJS.Timeout;
      method: string;
    }
  > = new Map();
  private eventListeners: Set<EngineEventListener> = new Set();
  /** Last time a 'pluginBusy' event was emitted (throttle, see notifyPluginBusy). */
  private lastPluginBusyEmitMs: number = 0;
  private smokeSocketLease: SmokeLease | null = null;
  // Map preserves FIFO order while allowing a timeout to unlink an unsent
  // request immediately, even if this socket never emits another drain.
  private readonly writeQueue = new Map<number, {
    data: string;
    resolve: () => void;
    reject: (error: Error) => void;
    generationGuard: CoreOperationGuard;
  }>();
  private isWritePaused: boolean = false;
  private rpcLatencyMap: Map<string, number[]> = new Map();
  private static readonly LATENCY_WINDOW_SIZE = 100;

  /**
   * Coalescing state for high-frequency telemetry reads (transport state,
   * input levels, perf metrics). At most ONE request per method is in flight
   * at a time; while it is, additional callers get the last good value
   * immediately instead of enqueuing another request.
   *
   * This is what stops the ~30Hz renderer pollers from piling up
   * hundreds-deep behind a busy engine message thread — e.g. a third-party
   * plugin editor (Surge XT / Serum / u-he Diva) loading a preset blocks that
   * thread for tens of seconds, and the backlog of timed-out polls is what
   * used to make the whole app appear frozen. See callCoalescedRead().
   */
  private inflightReads: Map<string, Promise<BridgeResult<unknown>>> = new Map();
  private lastReadValue: Map<string, BridgeResult<unknown>> = new Map();
  /**
   * S-468 H6: polled reads this engine does not serve (METHOD_NOT_FOUND / NOT_AVAILABLE). Permanent
   * for the link, so the failure is answered from here and the 30 Hz poll stops reaching the engine.
   * Cleared when a link is (re-)established and on shutdown.
   */
  private unservedReads: Map<string, BridgeResult<unknown>> = new Map();

  /**
   * S-211: ONE socket per instance, ever. A dropped link used to be healed by every failing call at
   * once (each destroying `socket` and calling connect()), and the earlier sockets stayed open with
   * their 'data' listeners feeding the one newline buffer — 274 live sockets in one session, engine
   * events spliced into big replies ("Failed to parse response"), every event handled ×N.
   *  - connect() is single-flight: concurrent callers await the same connect;
   *  - a new socket replaces the old one only after the old one is destroyed and deaf (listeners
   *    check identity), and the newline buffer starts empty;
   *  - a failed call heals the link through ONE shared reconnect after a bounded delay;
   *  - closeSocket() / shutdown() retire the instance: an abandoned instance never reconnects;
   *  - a process-wide gauge logs an invariant error past MAX_LIVE_SOCKETS live sockets.
   */
  private connecting: Promise<void> | null = null;
  private reconnecting: Promise<void> | null = null;
  private retired: boolean = false;
  private readonly checkpointPeerLeases = new WeakSet<CoreCheckpointPeerLease>();
  /** The wait before a reconnect after a drop (bounded backoff; tests shorten it). */
  protected reconnectDelayMs: number = 1000;
  private static readonly liveSockets: Set<net.Socket> = new Set();
  /** The shared engine plus one selector-made instance at most. */
  static readonly MAX_LIVE_SOCKETS = 2;

  /** S-211: engine sockets currently open in this process (the leak gauge). */
  static liveSocketCount(): number {
    return EngineClientCore.liveSockets.size;
  }

  constructor(config?: Partial<EngineConfig>) {
    this.config = {
      ...DEFAULT_CONFIG,
      ...config,
    };
  }

  // ============================================
  // Event Subscription
  // ============================================

  /**
   * Subscribe to engine events (track state changes, project loaded, etc.)
   * @param listener Callback function to receive events
   * @returns Unsubscribe function
   */
  onEvent(listener: EngineEventListener): () => void {
    this.eventListeners.add(listener);
    console.log(`[EngineClient] Event listener added (total: ${this.eventListeners.size})`);
    return () => {
      this.eventListeners.delete(listener);
      console.log(`[EngineClient] Event listener removed (total: ${this.eventListeners.size})`);
    };
  }

  /**
   * Emit an event to all registered listeners
   */
  protected emitEvent(eventName: string, params: Record<string, unknown>): void {
    const event: EngineEvent = { eventName, params };
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch (error) {
        console.error('[EngineClient] Event listener error:', error);
      }
    }
  }

  /**
   * Fire a throttled 'pluginBusy' engine event when a mutation was rejected
   * because a plugin editor has the message thread wedged (errorCode
   * ENGINE_BUSY_PLUGIN_LOADING from StallPolicy on the engine side). The main
   * process forwards engine events to the renderer (engine:pluginBusy), where a
   * listener shows a non-blocking "a plugin is loading" toast — so a click that
   * was rejected fast doesn't read as a silent no-op.
   *
   * Throttled so a user mashing a control during a 30s preset load gets one
   * toast, not a stream of them.
   */
  private notifyPluginBusy(method: string, messageThreadStallMs?: number): void {
    const now = Date.now();
    if (now - this.lastPluginBusyEmitMs < PLUGIN_BUSY_EMIT_THROTTLE_MS) {
      return;
    }
    this.lastPluginBusyEmitMs = now;
    this.emitEvent('pluginBusy', { method, messageThreadStallMs: messageThreadStallMs ?? null });
  }

  // ============================================
  // Connection Management
  // ============================================

  async initialize(): Promise<void> {
    // Attempt to connect to the engine process
    await this.connect();
  }

  protected connect(): Promise<void> {
    // S-211: single-flight — every concurrent caller shares ONE connect, so ONE socket.
    if (this.connecting) return this.connecting;
    this.connecting = runInCoreOperationGuard(undefined, () => this.openSocket()).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private openSocket(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.retired) {
        reject(new Error('Engine connection retired (a newer connection replaced it)'));
        return;
      }
      const port = this.config.enginePort || 9998;
      assertSmokeConnection(port); // every initial connection and reconnect, before socket creation
      let ownedSocket: net.Socket | null = null;
      let rejectConnection = (): void => undefined;
      const lease = captureSmokeLease(port, () => {
        if (this.socket === ownedSocket) {
          this.clearWriteQueue('Packaged smoke socket incarnation revoked');
          this.dropSocket();
          this.connected = false;
        } else ownedSocket?.destroy();
        rejectConnection();
      });

      // Reset write queue state for new connection
      this.clearWriteQueue('Reconnecting');
      // S-211: the old socket goes first (destroyed and deaf), and the newline buffer starts empty —
      // a partial frame of the old stream must never prefix the new one.
      this.dropSocket();
      this.resetReader();

      const socket = new net.Socket();
      ownedSocket = socket;
      this.socket = socket;
      this.smokeSocketLease = lease;
      this.socket?.once('close', () => lease?.dispose());
      const current = (): boolean => this.socket === socket;

      const connectionTimeout = setTimeout(() => {
        socket.destroy();
        if (current()) this.connected = false;
        reject(new Error(`Connection timeout to the audio engine on port ${port}`));
      }, 5000);

      rejectConnection = (): void => {
        clearTimeout(connectionTimeout);
        reject(new Error('Packaged smoke socket incarnation revoked'));
      };
      socket.connect(port, '127.0.0.1', () => {
        clearTimeout(connectionTimeout);
        if (!current()) {
          socket.destroy(); // superseded while connecting
          reject(new Error('Engine connection superseded'));
          return;
        }
        try { lease?.(); }
        catch (error) { socket.destroy(); reject(error); return; }
        this.connected = true;
        this.onLinkEstablished();
        EngineClientCore.noteLiveSocket(socket);
        console.log(`[EngineClient] Connected to port ${port}`);
        trackEngineConnected();
        resolve();
      });

      socket.on('data', (data: Buffer) => {
        if (current()) {
          try { lease?.(); } catch { socket.destroy(); return; }
          this.handleData(data);
        }
      });

      socket.on('error', (err: Error) => {
        clearTimeout(connectionTimeout);
        if (!current()) return;
        this.connected = false;
        console.error('[EngineClient] Connection error:', err.message);
        reject(err);
      });

      socket.on('close', () => {
        EngineClientCore.liveSockets.delete(socket);
        // A replaced socket's close must not mark the CURRENT link down (nor trigger another heal).
        if (!current()) return;
        this.connected = false;
        console.log('[EngineClient] Connection closed');
        import('../main/services/metrics-logger')
          .then(({ logMetricsEvent }) => {
            logMetricsEvent('engine:disconnect', { reason: 'socket_close' });
          })
          .catch(() => { /* metrics logging is best-effort */ });
        trackEngineDisconnected();
      });
    });
  }

  /** S-555 r3: listeners for a HEAL of this instance (a link after the first; see {@link onLinkHealed}). */
  private readonly linkHealListeners = new Set<() => void>();
  private linksEstablished = 0;

  /**
   * S-555 r3 (N1): call `listener` each time THIS instance heals a dropped link (every link after its first). A
   * request in flight on the dropped link never answers (it waits for its own timeout), so a caller holding a long
   * one (the core's first plugin scan) starts over. Returns the unsubscribe.
   */
  onLinkHealed(listener: () => void): () => void {
    this.linkHealListeners.add(listener);
    return (): void => {
      this.linkHealListeners.delete(listener);
    };
  }

  /** S-468 H6: a new link may be a different engine binary: forget which polled reads were unserved. */
  protected onLinkEstablished(): void {
    this.unservedReads.clear();
    this.linksEstablished += 1;
    if (this.linksEstablished > 1) {
      for (const l of [...this.linkHealListeners]) {
        try {
          l();
        } catch (err) {
          console.warn('[EngineClient] link heal listener failed (ignored):', err);
        }
      }
    }
    // S-485: the core read model resyncs on a new link (events sent while it was down are lost). Null unless a core
    // project was opened, so the legacy path runs nothing here.
    const observer = EngineClientCore.linkObserver;
    if (observer) {
      try {
        observer();
      } catch (err) {
        console.warn('[EngineClient] link observer failed (ignored):', err);
      }
    }
  }

  /** S-485: called after every link is established (connect and each heal). Set by the core document runtime only. */
  private static linkObserver: (() => void) | null = null;

  /** S-485: install the one link observer (it replaces any other). */
  static setLinkObserver(observer: (() => void) | null): void {
    EngineClientCore.linkObserver = observer;
  }

  /** S-485: remove `observer`, only if it is still the one installed (a later subscriber keeps its own). */
  static clearLinkObserver(observer: () => void): void {
    if (EngineClientCore.linkObserver === observer) EngineClientCore.linkObserver = null;
  }

  /** S-211: destroy the current socket and stop hearing it (its late data and close are ignored). */
  private dropSocket(): void {
    this.smokeSocketLease?.dispose();
    this.smokeSocketLease = null;
    const old = this.socket;
    this.socket = null;
    if (!old) return;
    old.removeAllListeners?.('data'); // (a test double may not have it)
    EngineClientCore.liveSockets.delete(old);
    old.destroy();
  }

  /** S-211: count a live socket; past the bound, say so loudly (a leak regression shows here). */
  private static noteLiveSocket(socket: net.Socket): void {
    EngineClientCore.liveSockets.add(socket);
    const live = EngineClientCore.liveSockets.size;
    if (live > EngineClientCore.MAX_LIVE_SOCKETS) {
      console.error(
        `[EngineClient] invariant: ${live} live engine sockets in this process (max ${EngineClientCore.MAX_LIVE_SOCKETS}) — a connection leak (S-211)`
      );
    }
  }

  /**
   * S-211: heal a dropped link ONCE for every call it failed — a shared reconnect after a bounded
   * delay (attempts never closer than reconnectDelayMs). `failedOn` = the socket the call went out on:
   * when a NEWER live socket has already replaced it, the link is healed and nothing happens (a late
   * failure from the old link must not tear down the new one). A retired instance never reconnects.
   */
  private reconnectAfterDrop(failedOn: net.Socket | null): Promise<void> {
    if (this.retired) return Promise.reject(new Error('Engine connection retired (a newer connection replaced it)'));
    if (this.socket && this.socket !== failedOn && this.connected && !this.socket.destroyed) return Promise.resolve();
    if (this.reconnecting) return this.reconnecting;
    this.reconnecting = (async (): Promise<void> => {
      this.connected = false;
      this.dropSocket();
      await new Promise((resolve) => setTimeout(resolve, this.reconnectDelayMs));
      await this.connect();
    })().finally(() => {
      this.reconnecting = null;
    });
    return this.reconnecting;
  }

  /** S-211 / S-250: a new connection's reader starts clean — no partial line, no half character. */
  private resetReader(): void {
    this.partialLine = [];
    this.decoder = new StringDecoder('utf8');
  }

  /**
   * S-250: decode ACROSS chunk boundaries (a multi-byte UTF-8 character split between two TCP reads
   * used to become U+FFFD — a track or plugin name, an error text) and scan only the NEW text for
   * newlines (a multi-MB reply arrives in ~64 KB reads; re-splitting the whole buffer on every read
   * was quadratic). The unfinished line is kept as pieces and joined once, when its newline arrives.
   */
  private handleData(data: Buffer): void {
    const text = this.decoder.write(data);
    if (text.length === 0) return;
    let start = 0;
    let nl = text.indexOf('\n');
    if (nl === -1) {
      this.partialLine.push(text);
      return;
    }
    while (nl !== -1) {
      const head = text.slice(start, nl);
      const line = this.partialLine.length > 0 ? this.partialLine.join('') + head : head;
      this.partialLine.length = 0;
      this.handleLine(line);
      start = nl + 1;
      nl = text.indexOf('\n', start);
    }
    if (start < text.length) this.partialLine.push(text.slice(start));
  }

  /** One newline-delimited JSON message from the engine: a response, or an event notification. */
  private handleLine(line: string): void {
    if (!line.trim()) return;
    try {
      const message = JSON.parse(line) as EngineResponse | EngineWireNotification;
      // S-183: anything from the engine (a response or an event) proves it alive — a missed
      // health ping right after this is not counted against it.
      noteEngineMessage();

      // Check if this is an event notification (no 'id' field, has 'method' field)
      if (!('id' in message) && 'method' in message) {
        const notification = message as EngineWireNotification;
        // Event methods are prefixed with 'event.' (e.g., 'event.trackStateChanged')
        if (notification.method.startsWith('event.')) {
          const eventName = notification.method.substring(6); // Remove 'event.' prefix
          // Streams (meters, render progress) would flood main.log — QUIET_ENGINE_EVENTS.
          // A copy that goes on is no copy that hangs: its time counts from here. Ten notices a second are not logged.
          const copying = eventName === 'projectNotice' && notification.params?.kind === 'saveAsProgress';
          if (copying) for (const { method, timeout } of this.pendingRequests.values()) if (method === 'project.saveAs') timeout.refresh();
          if (!copying && !QUIET_ENGINE_EVENTS.has(eventName)) {
            console.log(`[EngineClient] Received event: ${eventName}`, notification.params);
          }
          traceEngineEvent(eventName, notification.params); // S-918: off unless SAS_TRACE_SCENE_SWITCH=1
          traceLevelStream(eventName, notification.params); // S-918: bus/scene levels, once a second
          // S-161 (engine L1.1): a chain's plugins wake AFTER the reply (one per message-loop
          // task); the event marks the last. Those instances were just created and restored —
          // their track's quiet period (and the project-save period) starts again here.
          if (eventName === 'trackChainMaterialized') {
            const evTrack = notification.params?.trackId;
            markPluginInstancesChanged('trackChainMaterialized', {
              track: typeof evTrack === 'string' || typeof evTrack === 'number' ? String(evTrack) : 'all',
            });
          }
          noteSoundEngineEvent(eventName, notification.params || {});
          this.emitEvent(eventName, notification.params || {});
        }
        return;
      }

      // Otherwise, it's a response to a pending request
      const response = message as EngineResponse;
      const pending = this.pendingRequests.get(response.id);
      if (pending) {
        clearTimeout(pending.timeout);
        this.pendingRequests.delete(response.id);
        pending.resolve(response);
      }
    } catch (error) {
      console.error('[EngineClient] Failed to parse response:', line);
    }
  }

  async ping(): Promise<boolean> {
    if (!this.socket || !this.connected) {
      return false;
    }

    try {
      const response = await this.sendRequest('ping', {});
      return response.result === 'pong';
    } catch {
      return false;
    }
  }

  /**
   * S-327: liveness over THIS connection (the health ping, no socket of its own). The engine answers
   * `system.ping` on its reader thread, never behind the message thread, so a pong means the process and
   * this link are alive even while a long handler runs; it carries `messageThreadStallMs` as before.
   *  - `no-link`: no live socket — nothing is sent (the caller asks on a fresh socket instead);
   *  - `missed`: sent, but no pong within `timeoutMs` (or an error reply, or the link failed under it).
   */
  async pingLiveness(timeoutMs: number): Promise<SharedLinkPingOutcome> {
    if (this.retired || !this.socket || !this.connected || this.socket.destroyed) return { kind: 'no-link' };
    try {
      const response = await this.sendRequest('system.ping', {}, timeoutMs);
      const result = response.result as { messageThreadStallMs?: unknown; pendingRequests?: unknown } | undefined;
      if (response.error || result === undefined || result === null) return { kind: 'missed' };
      return {
        kind: 'answered',
        pong: {
          messageThreadStallMs: typeof result.messageThreadStallMs === 'number' ? result.messageThreadStallMs : null,
          pendingRequests: typeof result.pendingRequests === 'number' ? result.pendingRequests : null,
        },
      };
    } catch {
      return { kind: 'missed' };
    }
  }

  /** S-327: the engine port this connection talks to. */
  enginePort(): number {
    return this.config.enginePort || 9998;
  }

  /**
   * Engine binary version, from the engine's `system.version` RPC. Returns
   * null when the running engine predates the RPC (an older bundled binary) or
   * is disconnected — callers treat null as "unknown" rather than failing.
   * Read on demand (e.g. once per project export); the value is static for a
   * session, so no caching is needed.
   */
  async getEngineVersion(): Promise<string | null> {
    if (!this.socket || !this.connected) {
      return null;
    }

    try {
      const response = await this.sendRequest('system.version', {});
      const version = (response.result as { version?: string } | undefined)?.version;
      return typeof version === 'string' ? version : null;
    } catch {
      return null;
    }
  }

  /** Whether a recorded file says where the scene began in it (`deckStart`), so that a take may start before its scene. */
  async tellsDeckStart(): Promise<boolean> {
    if (!this.socket || !this.connected) return false;
    try {
      const { wire, wireMinor } = ((await this.sendRequest('system.version', {})).result ?? {}) as { wire?: number; wireMinor?: number };
      return wire === 1 && (wireMinor ?? 0) >= 2;
    } catch {
      return false;
    }
  }

  isConnected(): boolean {
    return this.connected;
  }

  async shutdown(): Promise<void> {
    // Reject queued writes
    this.clearWriteQueue('Engine shutdown');

    // Cancel all pending requests
    for (const [id, pending] of this.pendingRequests) {
      clearTimeout(pending.timeout);
      pending.reject(new Error('Engine shutdown'));
      this.pendingRequests.delete(id);
    }

    // Drop coalesced-read caches so a restarted engine starts from fresh probes
    this.inflightReads.clear();
    this.lastReadValue.clear();
    this.unservedReads.clear();

    // Close socket (S-211: and retire this instance — it never reconnects)
    this.retired = true;
    this.dropSocket();

    this.connected = false;
  }

  /**
   * Close the socket without rejecting pending requests.
   * Use this when cleaning up a dead connection - pending requests will timeout naturally.
   */
  closeSocket(): void {
    // S-211: the shared manager abandons this instance for a new one — it must never reconnect itself
    // (its in-flight calls healing it was how sockets leaked).
    this.retired = true;
    this.clearWriteQueue('Socket closed');
    this.dropSocket();
    this.connected = false;
  }

  // ============================================
  // Write Queue (TCP Backpressure)
  // ============================================

  /**
   * Enqueue a write to the TCP socket.
   * If the socket is paused (buffer full), the write is queued and will
   * be flushed when the 'drain' event fires.
   */
  private enqueueWrite(id: number, data: string): Promise<void> {
    const operationGuard = currentCoreOperationGuard();
    const lease = this.smokeSocketLease;
    const socket = this.socket;
    const generationGuard = (): void => {
      operationGuard?.();
      if (lease || smokeEnabled()) {
        if (!lease || this.socket !== socket) throw new Error('Packaged smoke socket incarnation unavailable');
        lease();
      }
    };
    return new Promise<void>((resolve, reject) => {
      if (this.isWritePaused) {
        this.writeQueue.set(id, { data, resolve, reject, generationGuard });
      } else {
        this.doWrite(data, resolve, reject, generationGuard);
      }
    });
  }

  /**
   * Perform a single socket write.
   * If socket.write() returns false (buffer full), pause future writes
   * and register a drain handler to flush the queue.
   */
  private doWrite(data: string, resolve: () => void, reject: (error: Error) => void, generationGuard?: CoreOperationGuard): void {
    if (!this.socket) {
      reject(new Error('Socket not available'));
      return;
    }

    try {
      generationGuard?.();
      const flushed = this.socket.write(data);
      resolve();

      if (!flushed) {
        this.isWritePaused = true;
        this.socket.once('drain', () => this.flushWriteQueue());
      }
    } catch (writeError: unknown) {
      if (smokeEnabled()) { this.clearWriteQueue('Packaged smoke ownership revoked'); this.dropSocket(); this.connected = false; }
      reject(new Error(`Socket write failed: ${writeError instanceof Error ? writeError.message : String(writeError)}`));
    }
  }

  /**
   * Flush queued writes after a drain event.
   * Processes the queue until empty or the socket buffer fills again.
   */
  private flushWriteQueue(): void {
    this.isWritePaused = false;

    for (const [id, item] of this.writeQueue) {
      if (this.isWritePaused) break;
      // A false return from socket.write still means the bytes were accepted.
      this.writeQueue.delete(id);
      this.doWrite(item.data, item.resolve, item.reject, item.generationGuard);
    }
  }

  /**
   * Reject all queued writes and reset queue state.
   */
  private clearWriteQueue(reason: string): void {
    for (const item of this.writeQueue.values()) item.reject(new Error(reason));
    this.writeQueue.clear();
    this.isWritePaused = false;
  }

  // ============================================
  // Request/Response Handling
  // ============================================

  private async sendRequest(
    method: string,
    params: Record<string, unknown>,
    requestedTimeoutMs?: number
  ): Promise<EngineResponse> {
    assertCoreOperationCurrent();
    // S-477 (ADR 0008 App obligation 1): 5 s unless the caller names a budget, raised to 9 s for the core's
    // four mutating arrangement document methods only (arrangement-doc-rpc.ts). Every other method: unchanged.
    const timeoutMs = rpcTimeoutFor(method, requestedTimeoutMs);
    // S-238 item 4(i): what can sound right now (the meters skip the engine when nothing can) —
    // a start counts when sent, a stop when answered without an error. Same one path as S-154.
    noteSoundCallSent(method, params);
    const inputCallAnswered = noteInputCall(method);
    const response = await this.sendRequestQuietMarked(method, params, timeoutMs);
    inputCallAnswered(!response.error);
    noteSoundCallAnswered(method, params, !response.error);
    // S-468 H9: a stop or start this engine does not serve can never be answered ok: settle it now.
    if (response.error) {
      const code = engineErrorResult<unknown>(response.error).errorCode;
      if (code !== undefined && FEATURE_ABSENT_CODES.has(code)) noteSoundCallUnserved(method, params);
    }
    return response;
  }

  private async sendRequestQuietMarked(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<EngineResponse> {
    // S-154: a call that (re)creates a plugin instance or restores a plugin's state opens the
    // plugin quiet period (no project save for 30 s after the last one) — marked when it is sent
    // and again when it is answered (a long load counts from its end). The ONE path every engine
    // call takes, so no caller can forget it.
    const quietScope = quietScopeOf(method, params); // S-157: the track(s) it concerns
    if (quietScope) {
      markPluginInstancesChanged(method, quietScope);
      try {
        return await this.sendRequestUnmarked(method, params, timeoutMs);
      } finally {
        markPluginInstancesChanged(method, quietScope);
      }
    }
    return this.sendRequestUnmarked(method, params, timeoutMs);
  }

  private async sendRequestUnmarked(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<EngineResponse> {
    assertSmokeRpc(this.config.enginePort || 9998, method, params);
    // S-700 (dev-only, never packaged): under SAS_TRIAL_CORE_METHOD_ALLOW a request to any peer (fail closed: the core,
    // an unknown or unnoted port) that is off the trial allowlist is refused here, before it is written (the ONE path every request takes, the checkpoint sender too), with TRIAL_METHOD_REFUSED
    // (trial-core-guards.ts). A one-time allowance is spent only once the write succeeded.
    // S-704: edit mode (guard 3) checks a mix write's strip against the OPEN document, read here, before the send.
    const gate: TrialGate = coreMethodGate(method, params, { stripKind: trialOpenDocumentStripKind, enabledExternals: trialOpenDocumentEnabledExternals });
    if (gate.refused) return { jsonrpc: '2.0', id: 0, error: gate.refused };
    const startTime = performance.now();

    return new Promise((resolve, reject) => {
      if (!this.socket || !this.connected) {
        gate.unsent();
        reject(
          new Error('Not connected to the audio engine. Start the engine process first.')
        );
        return;
      }

      const id = ++this.requestId;

      const request: EngineRequest = {
        jsonrpc: '2.0',
        id,
        method,
        params,
      };
      // S-484 (ADR 0011 D7): the engine core only. r2 (NIT 1): keyed off the process the manager spawned on THIS
      // client's port, not the process-wide profile; an unknown port is never the core.
      const core = enginePeerKind(this.config.enginePort || 9998) === 'core';
      const corr = core ? currentRequestCorr() : undefined;
      if (corr !== undefined) request.corr = corr;

      const line = JSON.stringify(request);
      const tooLarge = requestTooLarge(line);
      if (tooLarge) {
        gate.unsent();
        if (core) appDiag('rpc', 'warn', 'rpc.tooLarge', { method, id, bytes: Buffer.byteLength(line, 'utf8') }, corr);
        resolve({ jsonrpc: '2.0', id, error: tooLarge });
        return;
      }

      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id);
        const expired = new RpcTimeoutError(method, timeoutMs);
        const queued = this.writeQueue.get(id);
        if (queued) {
          this.writeQueue.delete(id);
          queued.reject(expired);
        }
        if (core) appDiag('rpc', 'warn', 'rpc.timeout', { method, id, ms: timeoutMs }, corr);
        traceRpcReply(method, id, { ok: false, code: 'RPC_TIMEOUT' }, performance.now() - startTime);
        reject(expired);
      }, timeoutMs);

      // Wrap resolve to record latency
      const instrumentedResolve = (response: EngineResponse): void => {
        const ms = performance.now() - startTime;
        this.recordLatency(method, ms);
        gate.replied(response);
        traceRpcReply(
          method,
          id,
          response.error ? { ok: false, code: engineErrorResult<unknown>(response.error).errorCode ?? response.error.code, message: response.error.message } : { ok: true },
          ms
        );
        if (core) {
          // the app's own core-facing record (method, id, corr, ms, code): never params or results
          const code = response.error ? engineErrorResult<unknown>(response.error).errorCode ?? response.error.code : undefined;
          appDiag('rpc', code !== undefined ? 'info' : 'debug', 'rpc.call', { method, id, ms: Math.round(ms * 10) / 10, ...(code !== undefined ? { code } : {}) }, corr);
        }
        resolve(response);
      };

      this.pendingRequests.set(id, { resolve: instrumentedResolve, reject, timeout, method });

      traceRpcSend(method, params, id); // S-918: off unless SAS_TRACE_SCENE_SWITCH=1
      this.enqueueWrite(id, line + '\n').then(() => gate.written(), (writeError: Error) => {
        gate.unsent();
        if (!this.pendingRequests.has(id)) return; // timeout or shutdown already settled it
        traceRpcReply(method, id, { ok: false, code: 'WRITE_FAILED', message: writeError.message }, performance.now() - startTime);
        this.pendingRequests.delete(id);
        clearTimeout(timeout);
        reject(new Error(`Socket write failed for ${method}: ${writeError.message}`));
      });
    });
  }

  /**
   * Record a latency sample for a given RPC method.
   * Maintains a sliding window of the last LATENCY_WINDOW_SIZE entries.
   */
  private recordLatency(method: string, durationMs: number): void {
    let samples = this.rpcLatencyMap.get(method);
    if (!samples) {
      samples = [];
      this.rpcLatencyMap.set(method, samples);
    }
    samples.push(durationMs);
    if (samples.length > EngineClientCore.LATENCY_WINDOW_SIZE) {
      samples.shift();
    }
  }

  /**
   * Get latency statistics for a specific method or all methods combined.
   * Returns percentile stats from the sliding window of recent calls.
   */
  getLatencyStats(method?: string): RpcLatencyStats {
    let samples: number[];

    if (method) {
      samples = this.rpcLatencyMap.get(method) ?? [];
    } else {
      // Combine all method samples
      samples = [];
      for (const methodSamples of this.rpcLatencyMap.values()) {
        samples.push(...methodSamples);
      }
    }

    if (samples.length === 0) {
      return { p50: 0, p95: 0, p99: 0, count: 0, avgMs: 0 };
    }

    const sorted = [...samples].sort((a: number, b: number): number => a - b);
    const count = sorted.length;
    const sum = sorted.reduce((acc: number, val: number): number => acc + val, 0);

    return {
      p50: sorted[Math.floor(count * 0.5)] ?? 0,
      p95: sorted[Math.floor(count * 0.95)] ?? 0,
      p99: sorted[Math.floor(count * 0.99)] ?? 0,
      count,
      avgMs: sum / count,
    };
  }

  /** Store takes stay on one connected core socket. No healing or mutation replay. */
  captureStoreRecordingPeer(stillOwned: () => boolean, mayStart: () => boolean = () => true): Pick<import('./engine-client').EngineClient, 'startStoreRecording' | 'stopRecording'> {
    const socket = this.socket;
    const port = this.config.enginePort || 9998;
    const connected = () => !!socket && !socket.destroyed && this.socket === socket &&
      !this.retired && this.connected && (this.config.enginePort || 9998) === port && enginePeerKind(port) === 'core';
    const admitted = connected() && stillOwned();
    const once = async <T>(
      method: 'audio.startRecording' | 'audio.stopRecording', params: Record<string, unknown>
    ): Promise<BridgeResult<T>> => {
      const caller = currentCoreOperationGuard();
      // Finalizing a take can outlast a normal RPC. Allow only its original reply
      // extra time. A write still waiting for socket drain keeps the normal deadline.
      const stop = method === 'audio.stopRecording';
      const writeDeadline = performance.now() + rpcTimeoutFor(method);
      let open = true;
      const check = () => {
        caller?.();
        if (!open || !admitted || !stillOwned() || !connected()) throw new Error('The original recording peer is no longer current.');
      };
      const beforeWrite = () => {
        check();
        if (stop && performance.now() >= writeDeadline) throw new Error('The recording Stop write expired.');
        // Cancel a still-buffered start on project change. A sent take still needs its acknowledgment and Stop.
        if (method === 'audio.startRecording' && !mayStart()) throw new Error('Recording start was cancelled.');
      };
      try {
        beforeWrite();
      } catch {
        return { ok: false, error: 'The original recording peer is unavailable.', errorCode: 'RECORDING_UNSENT',
          retryable: false, details: { applied: false } };
      }
      try {
        const response = await runInCoreOperationGuard(beforeWrite, () => this.sendRequest(method, params, stop ? 15_000 : undefined));
        check();
        if (response.error) {
          const refusal = engineErrorResult<T>(response.error);
          // Only the local pre-write guard can know that nothing was transmitted.
          if (refusal.errorCode === 'RECORDING_UNSENT') throw new Error('Recording request already sent.');
          return refusal;
        }
        if (method === 'audio.stopRecording') {
          // A successful RPC envelope alone cannot release the take or authorize quit.
          const receipt = response.result as Record<string, unknown> | null;
          if (!receipt || (receipt.success !== undefined && receipt.success !== true) ||
              typeof receipt.durationMs !== 'number' || !Number.isFinite(receipt.durationMs) || receipt.durationMs < 0 ||
              typeof receipt.chunkIndex !== 'number' || !Number.isSafeInteger(receipt.chunkIndex) || receipt.chunkIndex < 0) {
            throw new Error('Incomplete recording stop receipt.');
          }
        }
        return okReplyResult<T>(method, response.result);
      } catch {
        return { ok: false, error: 'Check the original recording before continuing.', errorCode: 'RECORDING_UNCERTAIN',
          retryable: false, details: { applied: 'unknown' } };
      } finally {
        // A queued write may outlive its timeout. Never let a late drain send it.
        open = false;
      }
    };
    return {
      startStoreRecording: (deviceId, opts = {}) => once('audio.startRecording', {
        deviceId, store: true, channels: opts.channels ?? 1,
        bitDepth: opts.bitDepth ?? 16, sampleRate: opts.sampleRate ?? 48000,
      }),
      stopRecording: () => once('audio.stopRecording', {}),
    };
  }

  /** B125 latency only: raw guarded calls, no shared retry/coercion policy changes. */
  captureCoreRecordingLatencyPeer(): CoreRecordingLatencyPeer {
    const caller = currentCoreOperationGuard();
    const socket = this.socket;
    const port = this.config.enginePort || 9998;
    const check = (): void => {
      if (!caller) throw new Error('Latency dispatch requires original project authority.');
      caller();
      if (!socket || this.retired || !this.connected || socket.destroyed || this.socket !== socket ||
          (this.config.enginePort || 9998) !== port || enginePeerKind(port) !== 'core') {
        throw new Error('Original latency engine peer is no longer current.');
      }
    };
    check();
    const once = async (method: 'audio.setRecordingLatencyOffset' | 'audio.getRecordingLatencyOffset' | 'audio.probeInputOnset', params: Record<string, unknown>, timeoutMs = 5000): Promise<BridgeResult<unknown>> => {
      try {
        check();
        const response = await runInCoreOperationGuard(check, () => this.sendRequestUnmarked(method, params, timeoutMs));
        // Return attributable evidence before the consumer's post-await guard.
        return response.error ? engineErrorResult<unknown>(response.error) : { ok: true, data: response.result };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error),
          errorCode: error instanceof RpcTimeoutError ? error.errorCode : 'LATENCY_TRANSPORT_UNAVAILABLE',
          details: { applied: 'unknown', persisted: 'unknown' }, retryable: false };
      }
    };
    return Object.freeze({
      assertCurrent: check,
      setOnce: (samples: number): Promise<BridgeResult<unknown>> => {
        if (!Number.isInteger(samples) || samples < 0 || samples > 2147483647) {
          return Promise.resolve({ ok: false, errorCode: 'INVALID_PARAMS', error: 'samples must be a nonnegative i32 integer.', details: { applied: false, persisted: false }, retryable: false });
        }
        return once('audio.setRecordingLatencyOffset', { samples });
      },
      getOnce: (): Promise<BridgeResult<unknown>> => once('audio.getRecordingLatencyOffset', {}),
      // The engine gives it five seconds and the opening of the input.
      clickOnce: (): Promise<BridgeResult<unknown>> => once('audio.probeInputOnset', { mode: 'loopback' }, 20_000),
    });
  }

  /** S-669: capture once at original operation admission, never refresh this lease after a reconnect. */
  captureCoreCheckpointPeerLease(): CoreCheckpointPeerLease {
    const socket = this.socket;
    const port = this.config.enginePort || 9998;
    const assertCurrent = (): void => {
      if (!socket || this.retired || !this.connected || socket.destroyed || this.socket !== socket ||
          (this.config.enginePort || 9998) !== port || enginePeerKind(port) !== 'core') {
        throw new Error('Original checkpoint engine peer is no longer current.');
      }
    };
    assertCurrent();
    const lease = Object.freeze({ assertCurrent });
    this.checkpointPeerLeases.add(lease);
    return lease;
  }

  /** One raw checkpoint send: no ordinary reply coercion, plugin side effects, acquisition or replay. */
  protected async callCheckpointMethodOnce(
    method: string,
    params: Record<string, unknown>,
    lease: CoreCheckpointPeerLease,
    timeoutMs: number,
  ): Promise<BridgeResult<unknown>> {
    const caller = currentCoreOperationGuard();
    const check = (): void => {
      if (!caller || !this.checkpointPeerLeases.has(lease)) throw new Error('Checkpoint dispatch has no original peer authority.');
      caller();
      lease.assertCurrent();
    };
    try {
      check();
      const response = await runInCoreOperationGuard(check, () => this.sendRequestUnmarked(method, params, timeoutMs));
      // The strict checkpoint client must retain attributable evidence BEFORE its post-await guard.
      // This leaf has no document/cache/plugin effects after the response and never logs payloads.
      return response.error ? engineErrorResult<unknown>(response.error) : { ok: true, data: response.result };
    } catch (error) {
      return { ok: false, error: 'Checkpoint transport outcome is unavailable; reconcile the original request.',
        ...(error instanceof RpcTimeoutError ? { errorCode: error.errorCode } : {}) };
    }
  }

  protected async callMethod<T>(
    method: string,
    params: Record<string, unknown> = {},
    retryCount: number = 0,
    timeoutMs?: number
  ): Promise<BridgeResult<T>> {
    // Safe to replay after a mid-flight connection drop: verbs that only read
    // state. Everything else is treated as a mutation whose replay could
    // double-apply (see the reconnect block below).
    const isIdempotentEngineMethod = (m: string): boolean => {
      const verb = m.split('.').pop() ?? m;
      return /^(get|list|is|has|ping|query)/i.test(verb);
    };
    const MAX_RETRIES = 2;
    // S-211: the link this call goes out on (a reconnect is skipped once a newer one replaced it).
    const sentOn = this.socket;

    try {
      const response = await this.sendRequest(method, params, timeoutMs);

      if (response.error) {
        // The engine's typed refusal, e.g. ENGINE_BUSY_PLUGIN_LOADING, returned fast
        // when a plugin editor has the message thread wedged (engineErrorResult).
        const failed = engineErrorResult<T>(response.error);
        const errorCode = failed.errorCode;
        const stallMs = engineErrorData(response.error)?.messageThreadStallMs;

        // A mutation was rejected fast because a plugin has the message thread
        // wedged. Fire a throttled engine event so the renderer can explain the
        // (otherwise silent) no-op with a "a plugin is loading" toast.
        // S-130: not for a call the app retries itself (stops, mix sets) — there is nothing for the user to retry.
        // S-164: an op needed a DORMANT plugin while the main transport plays — the engine refused
        // to wake it (a wake would stop the transport). Calm word for the user (editor requests are
        // told by name at their call site); the caller's result carries the refusal.
        if (errorCode === DEFERRED_UNTIL_STOP) {
          void import('../main/services/dormant-wake-deferral')
            .then(({ noteDeferredOnDemand }) => noteDeferredOnDemand(method))
            .catch(() => undefined);
        }
        if (errorCode === ENGINE_BUSY_PLUGIN_LOADING && !AUTO_RETRIED_ENGINE_METHODS.has(method)) {
          this.notifyPluginBusy(method, typeof stallMs === 'number' ? stallMs : undefined);
        }

        logEngineErrorReply(method, failed);
        return failed;
      }

      return okReplyResult<T>(method, response.result);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);

      // A smoke request is bound to one child incarnation. Never replay it against a replacement.
      if (smokeEnabled()) return { ok: false, error: errorMessage, errorCode: 'PACKAGED_SMOKE_RPC_FAILED' };

      // Auto-reconnect on connection errors. Whether the call is REPLAYED after
      // reconnecting depends on delivery certainty: 'Not connected'/'ECONNREFUSED'
      // mean the request never left this process (always safe to retry), while
      // 'ECONNRESET'/'socket hang up' mean it MAY have been applied before the
      // link dropped — replaying a mutation there double-applies it (duplicate
      // track/clip, toggle flipped back). Reads are idempotent, so they replay
      // in both cases; unknown-fate mutations heal the transport but surface
      // the failure for the caller to verify-and-reissue.
      const neverSent =
        errorMessage.includes('Not connected') || errorMessage.includes('ECONNREFUSED');
      const maybeApplied =
        errorMessage.includes('ECONNRESET') || errorMessage.includes('socket hang up');
      if (retryCount < MAX_RETRIES && (neverSent || maybeApplied) && !this.retired) {
        console.log(`[EngineClient] Connection lost, attempting reconnect (attempt ${retryCount + 1}/${MAX_RETRIES})...`);

        // S-211: ONE shared reconnect (after a bounded delay) for every call the drop failed.
        try {
          await this.reconnectAfterDrop(sentOn);
          if (neverSent || isIdempotentEngineMethod(method)) {
            console.log('[EngineClient] Reconnected successfully, retrying operation...');
            return this.callMethod<T>(method, params, retryCount + 1, timeoutMs);
          }
          console.warn(`[EngineClient] Reconnected, but NOT replaying '${method}' — the request may already have been applied before the link dropped.`);
          return {
            ok: false,
            error: `${errorMessage} ('${method}' was not retried: it may already have been applied — verify state and re-issue if needed)`,
            unanswered: 'unknown',
          };
        } catch (reconnectError) {
          console.error('[EngineClient] Reconnect failed:', reconnectError);
        }
      }

      return unansweredResult<T>(error);
    }
  }

  /**
   * Coalesced telemetry read: at most one in-flight request per method.
   *
   * Use this ONLY for idempotent, param-free "current snapshot" reads that the
   * UI polls at high frequency (meters, transport position, perf metrics).
   * Do NOT use it for anything whose freshness drives control flow, or for any
   * mutation — those must stay on the direct callMethod path.
   *
   * Behaviour:
   *  - No request in flight → issue one, cache its value on success, return it.
   *  - A request already in flight → return the last cached value immediately
   *    (or, if none cached yet, share the in-flight promise). The caller never
   *    blocks on a stalled engine, and the engine never sees more than one
   *    outstanding probe per method — so a wedged message thread can no longer
   *    accumulate a multi-hundred-deep backlog of poll requests.
   *
   * Keyed by method name only (these reads take no meaningful params).
   */
  protected async callCoalescedRead<T>(
    method: string,
    params: Record<string, unknown> = {}
  ): Promise<BridgeResult<T>> {
    const unserved = this.unservedReads.get(method);
    if (unserved) return unserved as BridgeResult<T>;
    const inflight = this.inflightReads.get(method);
    if (inflight) {
      const last = this.lastReadValue.get(method);
      if (last) {
        return last as BridgeResult<T>;
      }
      // First-ever probe still in flight and nothing cached — share it.
      return (await inflight) as BridgeResult<T>;
    }

    const probe: Promise<BridgeResult<unknown>> = this.callMethod<T>(method, params)
      .then((res): BridgeResult<unknown> => {
        if (res.ok) {
          this.lastReadValue.set(method, res as BridgeResult<unknown>);
        } else if (isEngineFeatureAbsent(res)) {
          this.unservedReads.set(method, res as BridgeResult<unknown>);
        }
        return res as BridgeResult<unknown>;
      })
      .finally(() => {
        this.inflightReads.delete(method);
      });

    this.inflightReads.set(method, probe);
    return (await probe) as BridgeResult<T>;
  }

  /**
   * Call a method with a custom timeout.
   * Useful for long-running operations like plugin scanning.
   */
  protected async callMethodWithTimeout<T>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = 5000
  ): Promise<BridgeResult<T>> {
    try {
      const response = await this.sendRequest(method, params, timeoutMs);

      if (response.error) {
        // S-241 / S-371: the same mapping as callMethod (typed errorCode, retryable, details).
        const failed = engineErrorResult<T>(response.error);
        logEngineErrorReply(method, failed);
        return failed;
      }

      return okReplyResult<T>(method, response.result);
    } catch (error) {
      return unansweredResult<T>(error);
    }
  }

}
