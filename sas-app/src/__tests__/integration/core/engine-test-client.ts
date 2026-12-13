/**
 * Engine Test Client
 *
 * A TypeScript client for an engine process speaking the S&S JSON-RPC wire over TCP
 * (today a `sas-core`). Designed for integration testing: the engine-core tier
 * (core-engine-tier.s509) spawns its core through it, and the stress tier attaches.
 *
 * Features:
 * - Spawns the engine binary it is given (there is no default binary)
 * - Establishes TCP connection
 * - Typed method wrappers for all 77+ JSON-RPC methods
 * - Request/response correlation via JSON-RPC id
 */

import * as net from 'net';
import { spawn, ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { observeWindowsChild, stopOwnedWindowsChild } from './windows-engine-stop';
import { currentIsolatedHomeViolation, testEngineEnv } from '../../../test/helpers/isolated-engine-home';

// Default port for testing. MUST stay far away from the production engine
// range (9998–10010, see src/audio-engine/port-utils.ts). The pre-2026-07
// value 9997 was one increment below production: a test port counter
// walked onto 9998 and the test client silently adopted the RUNNING app's
// live engine — resetEngineState() then wiped the user's session (deleted
// every track and scene in the loaded project). See the riff-daddy
// post-mortem, 2026-07-03.
export const DEFAULT_TEST_PORT = 19997;

// Timeout for operations
const DEFAULT_TIMEOUT = 10000;

/** How long stop() still waits for the exit after SIGKILL (S-306b): a stuck engine never holds afterAll. */
export const STOP_EXIT_BUDGET_MS = 5000;

/**
 * Throw if something is already listening on `port`.
 *
 * A successful TCP connect means a listener exists — which, for a port we are
 * about to spawn our OWN engine on, can only be a foreign process (another
 * test worker's engine, a zombie from a previous run, or the running app's
 * production engine). Connecting the test client to any of those is how the
 * 2026-07-03 live-session wipe happened, so this fails loudly instead.
 */
export function assertPortFree(port: number, timeoutMs = 1500): Promise<void> {
  return new Promise((resolve, reject) => {
    const probe = new net.Socket();
    probe.setTimeout(timeoutMs);

    probe.connect(port, '127.0.0.1', () => {
      probe.destroy();
      reject(
        new Error(
          `[EngineTestClient] Port ${port} is already in use — refusing to start. ` +
            `Another engine is listening there (a running Signals & Sorcery app, ` +
            `another test worker, or a zombie engine from a previous run). ` +
            `Close it or pick a different port. Never point the test client at ` +
            `a live engine: test setup deletes every track and scene it finds.`
        )
      );
    });

    // Connection refused / timed out → nothing is listening → port is free.
    probe.on('error', () => {
      probe.destroy();
      resolve();
    });
    probe.on('timeout', () => {
      probe.destroy();
      resolve();
    });
  });
}

/**
 * JSON-RPC Request
 */
interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * JSON-RPC Response
 */
interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: {
    code: number;
    message: string;
  };
}

/**
 * Engine notification (JSON-RPC event without an id)
 */
export interface EngineNotification {
  eventName: string;
  params: Record<string, unknown>;
}

/**
 * Track info returned by track.list and track.info
 */
export interface TrackInfo {
  id: string;
  name: string;
  muted: boolean;
  soloed: boolean;  // Maps from engine's "solo" field
  volume: number;
  pan: number;
  outputDevice?: string;
  parentId?: string; // Parent folder track ID (empty = ROOT)
}

/**
 * Raw track info from engine (uses "solo" not "soloed")
 */
interface RawTrackInfo {
  id: string;
  name: string;
  muted: boolean;
  solo: boolean;  // Engine uses "solo", we map to "soloed"
  volume: number;
  pan: number;
  index?: number;
  parentId?: string; // Parent folder track ID (empty = ROOT)
}

/**
 * Convert raw track info to our interface
 */
function mapTrackInfo(raw: RawTrackInfo): TrackInfo {
  return {
    id: raw.id,
    name: raw.name,
    muted: raw.muted,
    soloed: raw.solo,  // Map "solo" -> "soloed"
    volume: raw.volume,
    pan: raw.pan,
    parentId: raw.parentId,
  };
}

/**
 * Transport state from engine's getState
 * Note: Engine doesn't return loopStart/loopEnd in this response
 */
export interface TransportState {
  isPlaying: boolean;
  position: number;
  bpm: number;
  looping: boolean;
  isRecording?: boolean;
  isPaused?: boolean;
  timeSignatureNumerator?: number;
  timeSignatureDenominator?: number;
}

/**
 * Deck state (flattened for test convenience)
 */
export interface DeckState {
  id: string;
  isPlaying: boolean;
  bpm: number;
  loopBars: number;
  phase: number;
  muted: boolean;
  tracks: string[];
}

/**
 * Raw deck info from engine (nested state)
 */
interface RawDeckInfo {
  id: string;
  type: string;
  name: string;
  outputDeviceId: string;
  quantizeMode: string;
  state: {
    bpm: number;
    isPlaying: boolean;
    isMuted: boolean;
    loopBars: number;
    phase: number;
    loopCount: number;
    currentBar: number;
    currentBeat: number;
  };
  trackIds: string[];
}

/**
 * Convert raw deck info to flattened DeckState
 */
function flattenDeckInfo(raw: RawDeckInfo): DeckState {
  return {
    id: raw.id,
    isPlaying: raw.state?.isPlaying ?? false,
    bpm: raw.state?.bpm ?? 120,
    loopBars: raw.state?.loopBars ?? 4,
    phase: raw.state?.phase ?? 0,
    muted: raw.state?.isMuted ?? false,
    tracks: raw.trackIds ?? [],
  };
}

/**
 * Plugin info from engine
 * Note: Engine uses pluginIndex for API calls, not pluginId
 */
export interface PluginInfo {
  index: number;     // Position in FX chain (used for API calls)
  pluginId: string;  // Unique identifier
  name: string;
  type: string;
  enabled: boolean;
  hasState?: boolean;
}

/**
 * Track audio level data (for verifying actual audio playback)
 */
export interface TrackMeterLevel {
  peakLeft: number;   // Peak level in dB (left channel)
  peakRight: number;  // Peak level in dB (right channel)
  rmsLeft: number;    // RMS level in dB (left channel)
  rmsRight: number;   // RMS level in dB (right channel)
  overloaded: boolean; // True if signal clipped
}

/**
 * Deck audio level data
 */
export interface DeckMeterLevel {
  peak: number;       // Combined peak level in dB
  rms: number;        // Combined RMS level in dB
  peakLeft: number;   // Peak level in dB (left channel)
  peakRight: number;  // Peak level in dB (right channel)
  overloaded: boolean; // True if signal clipped
}

/**
 * Output channel levels (for routing verification)
 * MOTU M4 has 4 output channels:
 * - Channels 1-2: CUE/headphone output (loop-a, transition decks)
 * - Channels 3-4: MAIN/speaker output (loop-b deck)
 */
export interface ChannelLevels {
  channel1: number;  // Left CUE (dB)
  channel2: number;  // Right CUE (dB)
  channel3: number;  // Left MAIN (dB)
  channel4: number;  // Right MAIN (dB)
}

/**
 * Scene info from engine
 * Note: Engine returns trackIds (not tracks), and no active field
 */
export interface SceneInfo {
  id: string;
  name: string;
  muted: boolean;
  solo: boolean;
  trackIds: string[];  // Engine uses "trackIds"
}

/**
 * Clip launcher playback state for a single deck
 * Matches ClipLauncherState from deck.types.ts
 */
export interface ClipLauncherPlaybackState {
  /** Currently playing scene ID (empty string if none) */
  playingSceneId: string;
  /** Scene queued to play at next quantization point (null if none) */
  queuedSceneId: string | null;
  /** Current phase 0.0 to 1.0 within the loop */
  phase: number;
  /** Current bar within the loop (1-based) */
  currentBar: number;
  /** Current beat within the bar (1-based) */
  currentBeat: number;
  /** Whether deck is actively playing */
  isPlaying: boolean;
  /** Number of completed loops */
  loopCount: number;
  /** Current BPM */
  bpm: number;
  /** Loop length in bars */
  loopBars: number;
}

/**
 * Engine Test Client
 *
 * Spawns the audio engine and communicates via JSON-RPC
 */
export class EngineTestClient extends EventEmitter {
  private process: ChildProcess | null = null;
  private socket: net.Socket | null = null;
  private requestId = 0;
  private pendingRequests: Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timeout: NodeJS.Timeout;
    }
  > = new Map();
  private buffer = '';
  private port: number;
  private useDummyDevice: boolean;
  /**
   * The engine binary to spawn. There is no default: the engine-core tier passes its `sas-core` (`SAS_CORE_BIN`,
   * src/__tests__/integration/core/), and start() refuses to spawn without one. An attached client spawns nothing.
   */
  private binaryPath: string;
  /** S-509: flags after the port and the device flag (a lab core's `--lab-root <dir>`). */
  private extraArgs: readonly string[];
  private readonly windowsStopPipe: boolean;
  private windowsStopWatch?: ReturnType<typeof observeWindowsChild>;
  private windowsStopRequest?: Promise<void>;

  private attachOnly = false;

  // The dummy-device default stays on the constructor's first line (engine-tier-dummy-default.test.ts pins it).
  constructor(port = DEFAULT_TEST_PORT, useDummyDevice = true, binaryPath = '', extraArgs: readonly string[] = [],
    options: { windowsStopPipe?: boolean } = {}) {
    super();
    this.port = port;
    this.useDummyDevice = useDummyDevice;
    this.binaryPath = binaryPath;
    this.extraArgs = extraArgs;
    // Opt in only for a Windows binary that implements the private stop-pipe contract.
    this.windowsStopPipe = process.platform === 'win32' && options.windowsStopPipe === true;
  }

  /**
   * Attach to an ALREADY-RUNNING engine without spawning or owning a
   * process — the stress tier's shared-engine pattern (one engine spawned in
   * globalSetup, every suite attaches). `stop()` on an attached client only
   * disconnects; the process belongs to whoever spawned it. The spawn path's
   * assertPortFree guard is intentionally skipped: here the port being
   * occupied is the precondition, and the stress runner has already verified
   * the occupant is OURS (it spawned it on a port far outside the production
   * 9998-10010 range).
   */
  static attach(port: number): EngineTestClient {
    const client = new EngineTestClient(port);
    client.attachOnly = true;
    return client;
  }

  /**
   * Start the audio engine process and connect
   */
  async start(): Promise<void> {
    if (this.attachOnly) {
      await this.waitForReady();
      await this.connect();
      return;
    }

    // S-305: refuse to spawn under the real home. On macOS the engine (and every
    // plugin child) resolves "~" through CFFIXED_USER_HOME, not HOME, and a test
    // engine under the real profile rewrites ~/Library/SAS Audio Engine/Settings.xml
    // (the 10-01 and 10-09 release incidents). `npm run test:core` makes the
    // scratch home; anything else must set HOME + CFFIXED_USER_HOME itself.
    const isolationViolation = currentIsolatedHomeViolation();
    if (isolationViolation) {
      throw new Error(`[EngineTestClient] ${isolationViolation}`);
    }
    if (!this.binaryPath) {
      throw new Error('[EngineTestClient] no engine binary to spawn: pass the core binary (`npm run test:core -- --core-bin <path>`)');
    }

    // SAFETY GUARD: refuse to start when something is already listening on
    // this port. waitForReady()/connect() below attach to whatever answers on
    // the port — without this check, a port collision silently connects the
    // test client to a FOREIGN engine (e.g. the running app's live engine),
    // and destructive test setup (resetEngineState → track.deleteAll) wipes
    // a real user session.
    await assertPortFree(this.port);

    // Spawn the engine process
    const args = ['--port', String(this.port)];
    if (this.useDummyDevice) {
      args.push('--use-dummy-device');
    }
    args.push(...this.extraArgs);

    console.log(`[EngineTestClient] Spawning engine: ${this.binaryPath}`);
    console.log(`[EngineTestClient] Port: ${this.port}`);
    console.log(`[EngineTestClient] Args: ${args.join(' ')}`);

    // SAS_REQUIRE_ISOLATED_HOME=1 (the engine refuses a real home too) + SAS_EXIT_WITH_PARENT=1 (S-288).
    const env = testEngineEnv(process.platform, process.env);
    if (process.platform === 'win32') {
      for (const name of Object.keys(env)) {
        if (name.toUpperCase() === 'SAS_CORE_WINDOWS_STOP_PIPE') delete env[name];
      }
      if (this.windowsStopPipe) env.SAS_CORE_WINDOWS_STOP_PIPE = '3';
    }
    this.process = spawn(this.binaryPath, args, {
      stdio: this.windowsStopPipe ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
      env,
    });
    if (this.windowsStopPipe) {
      this.windowsStopWatch = observeWindowsChild(this.process);
      this.windowsStopRequest = undefined;
    }

    // Log stdout
    this.process.stdout?.on('data', (data: Buffer) => {
      const lines = data.toString().split('\n');
      for (const line of lines) {
        if (line.trim()) {
          console.log(`[Engine] ${line}`);
        }
      }
    });

    // Log stderr
    this.process.stderr?.on('data', (data: Buffer) => {
      console.error(`[Engine ERROR] ${data.toString()}`);
    });

    // Handle process exit
    this.process.on('exit', (code) => {
      console.log(`[EngineTestClient] Engine exited with code ${code}`);
      this.emit('exit', code);
    });

    // Wait for engine to be ready
    await this.waitForReady();

    // Connect via TCP
    await this.connect();
  }

  /**
   * Wait for the engine to be ready (listening on port)
   * Uses exponential backoff to handle heavy system load.
   */
  private async waitForReady(timeout = 20000): Promise<void> {
    const startTime = Date.now();
    const minRetryInterval = 100;
    const maxRetryInterval = 1000;
    let retryInterval = minRetryInterval;
    let attempts = 0;

    while (Date.now() - startTime < timeout) {
      attempts++;
      // If OUR spawned engine has already exited, a successful probe below
      // could only mean a foreign listener grabbed the port (bind race).
      // Fail hard rather than adopt an engine we didn't start.
      if (this.process && this.process.exitCode !== null) {
        throw new Error(
          `[EngineTestClient] Spawned engine exited with code ${this.process.exitCode} ` +
            `before becoming ready on port ${this.port} — refusing to connect to ` +
            `whatever else may be listening there.`
        );
      }
      try {
        await new Promise<void>((resolve, reject) => {
          const testSocket = new net.Socket();
          // Increased socket timeout from 500ms to 2000ms
          testSocket.setTimeout(2000);

          testSocket.connect(this.port, '127.0.0.1', () => {
            testSocket.destroy();
            resolve();
          });

          testSocket.on('error', () => {
            testSocket.destroy();
            reject(new Error('Connection failed'));
          });

          testSocket.on('timeout', () => {
            testSocket.destroy();
            reject(new Error('Connection timeout'));
          });
        });

        console.log(`[EngineTestClient] Engine is ready after ${attempts} attempts`);
        return;
      } catch {
        // Not ready yet, wait with exponential backoff
        await new Promise((resolve) => setTimeout(resolve, retryInterval));
        // Exponential backoff: double the interval, capped at max
        retryInterval = Math.min(retryInterval * 1.5, maxRetryInterval);
      }
    }

    throw new Error(`Engine did not become ready within ${timeout}ms after ${attempts} attempts`);
  }

  /**
   * Connect to the engine via TCP
   */
  private async connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket = new net.Socket();

      this.socket.connect(this.port, '127.0.0.1', () => {
        console.log('[EngineTestClient] Connected to engine');
        resolve();
      });

      this.socket.on('data', (data: Buffer) => {
        this.handleData(data);
      });

      this.socket.on('error', (err) => {
        console.error('[EngineTestClient] Socket error:', err.message);
        reject(err);
      });

      this.socket.on('close', () => {
        console.log('[EngineTestClient] Socket closed');
      });
    });
  }

  /**
   * Handle incoming data from the socket
   */
  private handleData(data: Buffer): void {
    this.buffer += data.toString();

    // Process complete JSON-RPC messages (newline-delimited)
    let newlineIndex: number;
    while ((newlineIndex = this.buffer.indexOf('\n')) !== -1) {
      const message = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);

      if (message.trim()) {
        try {
          const parsed = JSON.parse(message);
          if (
            !('id' in parsed) &&
            'method' in parsed &&
            typeof parsed.method === 'string' &&
            parsed.method.startsWith('event.')
          ) {
            const eventName = parsed.method.substring(6); // Strip 'event.' prefix
            const notification: EngineNotification = {
              eventName,
              params: (parsed.params as Record<string, unknown>) || {},
            };
            this.emit('engine-event', notification);
          } else {
            this.handleResponse(parsed as JsonRpcResponse);
          }
        } catch (err) {
          console.error('[EngineTestClient] Failed to parse response:', message);
        }
      }
    }
  }

  /**
   * Handle a JSON-RPC response
   */
  private handleResponse(response: JsonRpcResponse): void {
    const pending = this.pendingRequests.get(response.id);
    if (pending) {
      clearTimeout(pending.timeout);
      this.pendingRequests.delete(response.id);

      if (response.error) {
        pending.reject(
          new Error(`JSON-RPC Error: ${response.error.message} (${response.error.code})`)
        );
      } else {
        pending.resolve(response.result);
      }
    }
  }

  /**
   * Disconnect the TCP socket without stopping the engine process.
   * The engine keeps running — only the client connection is severed.
   * Use reconnect() to re-establish the connection.
   *
   * Useful for testing error handling when the connection drops.
   */
  disconnect(): void {
    if (this.socket) {
      // Reject all pending requests
      this.pendingRequests.forEach((pending) => {
        clearTimeout(pending.timeout);
        pending.reject(new Error('Client disconnected'));
      });
      this.pendingRequests.clear();
      this.buffer = '';

      this.socket.destroy();
      this.socket = null;
      console.log('[EngineTestClient] Disconnected (engine still running)');
    }
  }

  /**
   * Check if the client is currently connected to the engine.
   */
  isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  /**
   * Reconnect to the engine after a disconnect().
   * The engine process must still be running.
   */
  async reconnect(): Promise<void> {
    if (this.socket && !this.socket.destroyed) {
      throw new Error('Already connected — call disconnect() first');
    }
    await this.connect();
    console.log('[EngineTestClient] Reconnected to engine');
  }

  /**
   * Collect all engine events into an array. Returns the events array and a stop function.
   * Call stop() when done to remove the listener.
   */
  collectEvents(): { events: EngineNotification[]; stop: () => void } {
    const events: EngineNotification[] = [];
    const handler = (event: EngineNotification): void => {
      events.push(event);
    };
    this.on('engine-event', handler);
    return {
      events,
      stop: (): void => {
        this.removeListener('engine-event', handler);
      },
    };
  }

  /**
   * Send a JSON-RPC request and wait for response
   */
  async call<T>(method: string, params: Record<string, unknown> = {}, timeoutMs: number = DEFAULT_TIMEOUT): Promise<T> {
    if (!this.socket) {
      throw new Error('Not connected to engine');
    }

    const id = ++this.requestId;
    const request: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      params,
    };

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`Request ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingRequests.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timeout,
      });

      const message = JSON.stringify(request) + '\n';
      this.socket!.write(message);
    });
  }

  /**
   * Stop the engine process and disconnect
   */
  async stop(): Promise<void> {
    console.log('[EngineTestClient] Stopping engine...');

    // Clear pending requests
    this.pendingRequests.forEach((pending) => {
      clearTimeout(pending.timeout);
      pending.reject(new Error('Client stopped'));
    });
    this.pendingRequests.clear();

    // Close socket
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }

    if (this.process && this.windowsStopWatch) {
      this.windowsStopRequest ??= stopOwnedWindowsChild(this.process, this.windowsStopWatch, STOP_EXIT_BUDGET_MS);
      try {
        await this.windowsStopRequest;
      } finally {
        this.windowsStopWatch = undefined;
        this.process = null;
      }
      console.log('[EngineTestClient] Engine stopped');
      return;
    }

    // Kill process — OUR child only: TERM, then KILL after 2 s, and stop waiting STOP_EXIT_BUDGET_MS
    // later even if it has not reported its exit (S-306b, 10-10: an engine stuck in a hung plugin probe
    // held afterAll past jest's 30 s hook budget; the next suite then takes the next free port).
    if (this.process) {
      const child = this.process;
      child.kill('SIGTERM');

      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        const killTimeout = setTimeout(() => {
          child.kill('SIGKILL');
        }, 2000);
        const giveUp = setTimeout(() => {
          console.warn(`[EngineTestClient] engine pid ${child.pid} did not exit ${STOP_EXIT_BUDGET_MS} ms after SIGKILL — not waiting longer`);
          resolve();
        }, 2000 + STOP_EXIT_BUDGET_MS);
        child.once('exit', () => {
          clearTimeout(killTimeout);
          clearTimeout(giveUp);
          resolve();
        });
      });

      this.process = null;
    }

    console.log('[EngineTestClient] Engine stopped');
  }

  // ========================================
  // Transport Methods
  // ========================================

  async ping(): Promise<{ pong: boolean }> {
    // Engine returns "pong" string, wrap it
    const result = await this.call<string>('ping');
    return { pong: result === 'pong' };
  }

  async transportPlay(): Promise<{ success: boolean }> {
    return this.call('transport.play');
  }

  async transportStop(): Promise<{ success: boolean }> {
    return this.call('transport.stop');
  }

  async transportGetPosition(): Promise<{ position: number }> {
    // Engine returns raw number, wrap it
    const position = await this.call<number>('transport.getPosition');
    return { position };
  }

  async transportSetPosition(seconds: number): Promise<{ success: boolean }> {
    // Engine expects "seconds" parameter
    return this.call('transport.setPosition', { seconds });
  }

  async transportGetBPM(): Promise<{ bpm: number }> {
    // Engine returns raw number, wrap it
    const bpm = await this.call<number>('transport.getBPM');
    return { bpm };
  }

  async transportSetBPM(bpm: number): Promise<{ success: boolean }> {
    return this.call('transport.setBPM', { bpm });
  }

  async transportIsPlaying(): Promise<{ isPlaying: boolean }> {
    // Engine returns raw boolean, wrap it
    const isPlaying = await this.call<boolean>('transport.isPlaying');
    return { isPlaying };
  }

  async transportGetState(): Promise<TransportState> {
    return this.call('transport.getState');
  }

  async transportSetLoopRange(startSeconds: number, endSeconds: number): Promise<{ success: boolean }> {
    // Engine expects "startSeconds" and "endSeconds" parameters
    return this.call('transport.setLoopRange', { startSeconds, endSeconds });
  }

  async transportSetLooping(looping: boolean): Promise<{ success: boolean }> {
    // Engine expects "looping" parameter
    return this.call('transport.setLooping', { looping });
  }

  async transportIsLooping(): Promise<{ isLooping: boolean }> {
    // Engine returns raw boolean, wrap it
    const isLooping = await this.call<boolean>('transport.isLooping');
    return { isLooping };
  }

  // ========================================
  // Track Methods
  // ========================================

  async trackCreate(name: string, sceneId?: string): Promise<{ id: string }> {
    // IPC returns trackId as raw string, wrap it in object
    const params: Record<string, unknown> = { name };
    if (sceneId) {
      params.sceneId = sceneId;
    }
    const trackId = await this.call<string>('track.create', params);
    return { id: trackId };
  }

  async trackDelete(trackId: string): Promise<{ success: boolean }> {
    return this.call('track.delete', { trackId });
  }

  async trackDeleteAll(): Promise<{ success: boolean }> {
    return this.call('track.deleteAll');
  }

  async trackList(): Promise<TrackInfo[]> {
    // Engine returns array directly, not { tracks: [...] }
    const raw = await this.call<RawTrackInfo[]>('track.list');
    return raw.map(mapTrackInfo);
  }

  async trackInfo(trackId: string): Promise<TrackInfo> {
    const raw = await this.call<RawTrackInfo>('track.info', { trackId });
    return mapTrackInfo(raw);
  }

  async trackSetName(trackId: string, name: string): Promise<{ success: boolean }> {
    return this.call('track.setName', { trackId, name });
  }

  async trackSetMute(trackId: string, muted: boolean): Promise<{ success: boolean }> {
    return this.call('track.setMute', { trackId, muted });
  }

  async trackSetSolo(trackId: string, solo: boolean): Promise<{ success: boolean }> {
    // Engine expects "solo" parameter, not "soloed"
    return this.call('track.setSolo', { trackId, solo });
  }

  async clearAllSolos(deckId: string): Promise<{ success: boolean }> {
    return this.call('track.clearAllSolos', { deckId });
  }

  async trackSetVolume(trackId: string, volumeDb: number): Promise<{ success: boolean }> {
    // Engine expects "volumeDb" parameter in decibels
    return this.call('track.setVolume', { trackId, volumeDb });
  }

  async trackSetPan(trackId: string, pan: number): Promise<{ success: boolean }> {
    return this.call('track.setPan', { trackId, pan });
  }

  async trackSetOutputDevice(
    trackId: string,
    deviceId: string
  ): Promise<{ success: boolean }> {
    return this.call('track.setOutputDevice', { trackId, deviceId });
  }

  async trackDiagnose(trackId: string): Promise<Record<string, unknown>> {
    return this.call('track.diagnose', { trackId });
  }

  // ========================================
  // Deck Methods
  // ========================================

  async deckList(): Promise<DeckState[]> {
    const result = await this.call<{ decks: RawDeckInfo[] }>('deck.list');
    return result.decks.map(flattenDeckInfo);
  }

  async deckGetState(deckId: string): Promise<DeckState> {
    const raw = await this.call<RawDeckInfo>('deck.getState', { deckId });
    return flattenDeckInfo(raw);
  }

  async deckPlay(deckId: string): Promise<{ success: boolean }> {
    return this.call('deck.play', { deckId });
  }

  async deckStop(deckId: string): Promise<{ success: boolean }> {
    return this.call('deck.stop', { deckId });
  }

  async deckStopAll(): Promise<{ success: boolean }> {
    return this.call('deck.stopAll');
  }

  async deckSetLoopBars(deckId: string, bars: number): Promise<{ success: boolean }> {
    return this.call('deck.setLoopBars', { deckId, bars });
  }

  async deckSetBPM(deckId: string, bpm: number): Promise<{ success: boolean }> {
    return this.call('deck.setBPM', { deckId, bpm });
  }

  async deckSetGlobalBPM(bpm: number): Promise<{ success: boolean }> {
    return this.call('deck.setGlobalBPM', { bpm });
  }

  async deckGetPhase(deckId: string): Promise<{ phase: number }> {
    return this.call('deck.getPhase', { deckId });
  }

  async deckAddTrack(trackId: string, deckId: string): Promise<{ success: boolean }> {
    return this.call('deck.addTrack', { trackId, deckId });
  }

  async deckRemoveTrack(trackId: string): Promise<{ success: boolean }> {
    return this.call('deck.removeTrack', { trackId });
  }

  async deckGetTrackDeck(trackId: string): Promise<{ deckId: string | null }> {
    return this.call('deck.getTrackDeck', { trackId });
  }

  async deckMute(deckId: string, muted: boolean): Promise<{ success: boolean }> {
    // Engine has separate mute/unmute methods
    if (muted) {
      return this.call('deck.mute', { deckId });
    } else {
      return this.call('deck.unmute', { deckId });
    }
  }

  async deckTriggerTransition(
    fromDeckId: string,
    toDeckId: string,
    bars: number
  ): Promise<{ success: boolean }> {
    return this.call('deck.triggerTransition', { fromDeckId, toDeckId, bars });
  }

  // ========================================
  // Scene Methods
  // ========================================

  async sceneCreate(name: string): Promise<{ id: string }> {
    // IPC returns sceneId as raw string, wrap it in object
    const sceneId = await this.call<string>('scene.create', { name });
    return { id: sceneId };
  }

  async sceneDelete(sceneId: string): Promise<{ success: boolean }> {
    return this.call('scene.delete', { sceneId });
  }

  async sceneList(): Promise<SceneInfo[]> {
    // Engine returns array directly, not { scenes: [...] }
    return this.call<SceneInfo[]>('scene.list');
  }

  async sceneInfo(sceneId: string): Promise<SceneInfo> {
    return this.call('scene.info', { sceneId });
  }

  async sceneAddTrack(sceneId: string, trackId: string): Promise<{ success: boolean }> {
    return this.call('scene.addTrack', { sceneId, trackId });
  }

  async sceneRemoveTrack(_sceneId: string, trackId: string): Promise<{ success: boolean }> {
    // Engine only uses trackId - scene is determined from track's current routing
    return this.call('scene.removeTrack', { trackId });
  }

  async sceneSetMute(sceneId: string, muted: boolean): Promise<{ success: boolean }> {
    return this.call('scene.setMute', { sceneId, muted });
  }

  async sceneSetSolo(sceneId: string, solo: boolean): Promise<{ success: boolean }> {
    // Engine expects "solo" parameter
    return this.call('scene.setSolo', { sceneId, solo });
  }

  async sceneActivate(sceneId: string): Promise<{ success: boolean }> {
    return this.call('scene.activate', { sceneId });
  }

  /**
   * Clone a scene to a deck.
   * Creates an independent copy of the scene with the deck's output routing.
   * CRITICAL: After cloning, the ORIGINAL scene must be muted to prevent
   * dual-channel playback (the clone outputs to channels 3-4, original to 1-2).
   *
   * @param sourceSceneId - Engine scene ID to clone
   * @param deckId - Target deck ID (e.g., 'loop-b')
   * @returns Object with cloned scene ID
   */
  async cloneSceneToDeck(
    sourceSceneId: string,
    deckId: string,
    loopBars: number = 4
  ): Promise<{ success: boolean; clonedSceneId: string }> {
    return this.call('deck.cloneScene', { sourceSceneId, deckId, loopBars });
  }

  // ========================================
  // Plugin Methods
  // ========================================

  /**
   * `timeoutMs`: a COLD scan (a fresh home has no plugin list yet) takes far longer than the default
   * 10 s — the tier's global setup warms the list once with a long timeout (S-305).
   */
  async pluginScan(timeoutMs: number = DEFAULT_TIMEOUT): Promise<{ plugins: PluginInfo[] }> {
    // Engine returns array directly, wrap it
    const plugins = await this.call<PluginInfo[]>('plugin.scan', {}, timeoutMs);
    return { plugins };
  }

  async pluginLoad(
    trackId: string,
    pluginId: string
  ): Promise<{ success: boolean; id?: string }> {
    return this.call('plugin.load', { trackId, pluginId });
  }

  async pluginRemove(trackId: string, pluginId: string): Promise<{ success: boolean }> {
    return this.call('plugin.remove', { trackId, pluginId });
  }

  async pluginList(trackId: string): Promise<{ plugins: PluginInfo[] }> {
    // Engine returns array directly, wrap it
    const plugins = await this.call<PluginInfo[]>('plugin.list', { trackId });
    return { plugins };
  }

  async pluginGetState(
    trackId: string,
    pluginIndex: number
  ): Promise<Record<string, unknown>> {
    // Engine uses pluginIndex (integer), not pluginId
    return this.call('plugin.getState', { trackId, pluginIndex });
  }

  async pluginSetState(
    trackId: string,
    pluginIndex: number,
    state: string
  ): Promise<{ success: boolean }> {
    // Engine uses pluginIndex and state as string (not object)
    return this.call('plugin.setState', { trackId, pluginIndex, state });
  }

  async pluginSetEnabled(
    trackId: string,
    pluginIndex: number,
    enabled: boolean
  ): Promise<{ success: boolean }> {
    // Engine uses pluginIndex (integer), not pluginId
    return this.call('plugin.setEnabled', { trackId, pluginIndex, enabled });
  }

  async pluginGetRawState(trackId: string, pluginIndex: number): Promise<{ state: string }> {
    // Engine uses pluginIndex (integer), not pluginId
    return this.call('plugin.getRawState', { trackId, pluginIndex });
  }

  async pluginSetRawState(
    trackId: string,
    pluginIndex: number,
    state: string
  ): Promise<{ success: boolean }> {
    // Engine uses pluginIndex (integer), not pluginId
    return this.call('plugin.setRawState', { trackId, pluginIndex, state });
  }

  /**
   * Load a ToneGenerator plugin on an existing track.
   * The ToneGenerator produces a constant sine wave for testing.
   *
   * @param trackId - Track to add the ToneGenerator to
   * @param frequency - Frequency in Hz (default: 440)
   * @param level - Output level 0.0-1.0 (default: 0.5)
   */
  async loadToneGenerator(
    trackId: string,
    frequency = 440,
    level = 0.5
  ): Promise<{ success: boolean }> {
    return this.call('plugin.loadToneGenerator', { trackId, frequency, level });
  }

  /**
   * Create a track with ToneGenerator and start playback.
   * This is a convenient method for audio verification tests.
   *
   * @param frequency - Frequency in Hz (default: 440)
   * @param level - Output level 0.0-1.0 (default: 0.5)
   * @returns Object with trackId and test info
   */
  async testTone(
    frequency = 440,
    level = 0.5
  ): Promise<{ success: boolean; trackId: string; frequency: number; level: number }> {
    return this.call('audio.testTone', { frequency, level });
  }

  // ========================================
  // Project Methods
  // ========================================

  async projectNew(): Promise<{ success: boolean }> {
    return this.call('project.new');
  }

  async projectLoad(filePath: string): Promise<{ success: boolean }> {
    // Engine expects "filePath" parameter
    return this.call('project.load', { filePath });
  }

  async projectSave(filePath?: string): Promise<{ success: boolean }> {
    // Engine expects "filePath" parameter
    return this.call('project.save', filePath ? { filePath } : {});
  }

  async projectInfo(): Promise<Record<string, unknown>> {
    return this.call('project.info');
  }

  async projectClose(): Promise<{ success: boolean }> {
    return this.call('project.close');
  }

  // ========================================
  // MIDI Methods
  // ========================================

  async midiCreateClip(
    trackId: string,
    start: number,
    length: number,
    notes?: Array<{ note: number; velocity: number; start: number; length: number }>
  ): Promise<{ success: boolean }> {
    return this.call('midi.createClip', { trackId, start, length, notes });
  }

  async midiClearClips(trackId: string): Promise<{ success: boolean }> {
    return this.call('midi.clearClips', { trackId });
  }

  /**
   * Read MIDI notes back from a track (the inverse of midiCreateClip).
   * Matches the production engine's `midi.getTrackNotes` RPC + `{ clips }` shape.
   */
  async midiGetTrackNotes(trackId: string): Promise<{
    clips: Array<{
      startTime: number;
      endTime: number;
      notes: Array<{ pitch: number; startBeat: number; durationBeats: number; velocity: number; channel: number }>;
    }>;
  }> {
    return this.call('midi.getTrackNotes', { trackId });
  }

  /**
   * Add an audio clip to a track (the call the .sasproj import path makes for
   * sample/loop tracks). Returns the engine's clip result (shape varies by
   * engine version — a clip id string or a structured object); a non-error
   * result means the clip was accepted.
   */
  async audioAddClip(trackId: string, filePath: string, position = 0): Promise<unknown> {
    return this.call('audio.addClip', { trackId, filePath, position });
  }

  // ========================================
  // Audio Device Methods
  // ========================================

  async audioListDevices(): Promise<{
    devices: Array<{
      id: string;
      name: string;
      isDefault: boolean;
      isEnabled: boolean;
    }>;
  }> {
    // Engine returns { devices: [...] }, not { inputs, outputs }
    return this.call('audio.listDevices');
  }

  async audioGetCurrentDevice(): Promise<{
    id: string | null;
    name: string | null;
    isDefault?: boolean;
    isEnabled?: boolean;
  }> {
    // Engine doesn't return sampleRate/bufferSize
    return this.call('audio.getCurrentDevice');
  }

  async audioSetOutputDevice(deviceId: string): Promise<{ success: boolean }> {
    return this.call('audio.setOutputDevice', { deviceId });
  }

  // ========================================
  // Routing Methods (for multi-channel output routing)
  // ========================================

  /**
   * Apply the audio routing configuration: one output pair for every deck.
   * The retired cue/main keys are still typed so tests can prove the engine
   * ignores them.
   * @param config Routing configuration
   */
  async audioApplyRoutingConfig(config: {
    outputDeviceId?: string;
    outputPair?: { left: number; right: number };
    /** Legacy key — the engine reads it only when outputPair is absent. */
    soloOutputPair?: { left: number; right: number };
    /** Retired — ignored by the engine. */
    mode?: string;
    /** Retired — ignored by the engine. */
    cueOutputPair?: { left: number; right: number };
    /** Retired — ignored by the engine. */
    masterOutputPair?: { left: number; right: number };
    /** Retired — ignored by the engine. */
    deckAssignments?: Record<string, string>;
  }): Promise<{ success: boolean }> {
    return this.call('audio.applyRoutingConfig', config);
  }

  /**
   * Assign a scene to a deck (creates Deck -> Scene -> Tracks hierarchy)
   */
  async deckAssignScene(sceneId: string, deckId: string): Promise<{ success: boolean }> {
    return this.call('deck.assignScene', { sceneId, deckId });
  }

  /**
   * Set output channel pair for a deck
   */
  async deckSetChannelPair(
    deckId: string,
    leftChannel: number,
    rightChannel: number
  ): Promise<{ success: boolean }> {
    return this.call('deck.setChannelPair', { deckId, leftChannel, rightChannel });
  }

  /**
   * Set output device for a deck
   */
  async deckSetOutputDevice(deckId: string, deviceId: string): Promise<{ success: boolean }> {
    return this.call('deck.setOutputDevice', { deckId, deviceId });
  }

  /**
   * Update output device for all decks
   */
  async audioUpdateDeviceForAllDecks(deviceId: string): Promise<{ success: boolean }> {
    return this.call('audio.updateDeviceForAllDecks', { deviceId });
  }

  /**
   * Get track output info for verification (uses track.diagnose)
   */
  async getTrackOutputInfo(trackId: string): Promise<{
    outputDevice?: string;
    outputChannels?: string;
  }> {
    const diag = await this.trackDiagnose(trackId);
    return {
      outputDevice: diag.outputDevice as string | undefined,
      outputChannels: diag.outputChannels as string | undefined,
    };
  }

  // ========================================
  // Audio Metering Methods (for integration test verification)
  // ========================================

  /**
   * Get audio level for a specific track
   *
   * Used to verify that audio is actually playing, not just that state flags are set.
   * Returns levels in dB (e.g., -60 dB = near silence, 0 dB = full scale)
   *
   * @param trackId ID of the track
   * @returns Audio level data with peak, RMS, and overload status
   */
  async getMeterLevel(trackId: string): Promise<TrackMeterLevel> {
    return this.call('audio.getMeterLevel', { trackId });
  }

  /**
   * Get combined audio level for a deck
   *
   * Combines levels from all tracks assigned to the deck.
   *
   * @param deckId ID of the deck ("loop-a", "loop-b", "transition")
   * @returns Combined audio level data
   */
  async getDeckMeterLevel(deckId: string): Promise<DeckMeterLevel> {
    return this.call('deck.getMeterLevel', { deckId });
  }

  /**
   * Get audio levels for each output channel
   *
   * CRITICAL for verifying correct routing on multi-channel interfaces like MOTU M4:
   * - CUE decks (loop-a, transition) should output to channels 1-2 only
   * - MAIN deck (loop-b) should output to channels 3-4 only
   *
   * Test pattern:
   * ```typescript
   * // Play on loop-a (CUE deck)
   * await client.deckPlay('loop-a');
   * await sleep(200);
   *
   * const levels = await client.getChannelLevels();
   *
   * // Channels 1-2 should have audio
   * expect(levels.channel1).toBeGreaterThan(-60);
   * expect(levels.channel2).toBeGreaterThan(-60);
   *
   * // Channels 3-4 should be silent (MAIN not playing)
   * expect(levels.channel3).toBeLessThan(-80);
   * expect(levels.channel4).toBeLessThan(-80);
   * ```
   *
   * @returns Level data for all 4 output channels in dB
   */
  async getChannelLevels(): Promise<ChannelLevels> {
    return this.call('audio.getChannelLevels');
  }

  /**
   * The rate the open audio device runs at (0 = no device). Every offline render runs at this rate
   * (SAS-GUARD 2026-09-05: DeckManager coerces a render's sampleRate to the device rate).
   */
  async getEngineSampleRate(): Promise<number> {
    const result = await this.call<{ sampleRate: number }>('audio.getEngineSampleRate');
    return result.sampleRate;
  }

  /**
   * Reset all meter readings
   *
   * Clears any held peak values. Call between tests to ensure clean state.
   */
  async resetMeters(): Promise<{ success: boolean }> {
    return this.call('audio.resetMeters');
  }

  /**
   * Helper: Wait for audio to be present on a track
   *
   * Useful for tests that need to verify audio is actually playing.
   *
   * @param trackId ID of the track
   * @param thresholdDb Minimum level to consider "audio present" (default: -60 dB)
   * @param timeoutMs Maximum time to wait (default: 1000ms)
   * @returns true if audio was detected, false if timeout
   */
  async waitForAudio(
    trackId: string,
    thresholdDb = -60,
    timeoutMs = 1000
  ): Promise<boolean> {
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
      const level = await this.getMeterLevel(trackId);
      if (level.peakLeft > thresholdDb || level.peakRight > thresholdDb) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    return false;
  }

  /**
   * Helper: Wait for silence on a track
   *
   * Useful for verifying mute operations actually silence the audio.
   *
   * @param trackId ID of the track
   * @param thresholdDb Maximum level to consider "silence" (default: -80 dB)
   * @param timeoutMs Maximum time to wait (default: 500ms)
   * @returns true if silence was detected, false if timeout
   */
  async waitForSilence(
    trackId: string,
    thresholdDb = -80,
    timeoutMs = 500
  ): Promise<boolean> {
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
      const level = await this.getMeterLevel(trackId);
      if (level.peakLeft < thresholdDb && level.peakRight < thresholdDb) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    return false;
  }

  /**
   * Helper: Verify channel routing
   *
   * Checks that audio is present on expected channels and silent on others.
   *
   * @param expectedChannels Array of channel numbers that should have audio (1-4)
   * @param audioThreshold Level above which channel is considered to have audio
   * @param silenceThreshold Level below which channel is considered silent
   * @returns Object with pass/fail and details
   */
  async verifyChannelRouting(
    expectedChannels: number[],
    audioThreshold = -60,
    silenceThreshold = -80
  ): Promise<{
    pass: boolean;
    levels: ChannelLevels;
    details: string;
  }> {
    const levels = await this.getChannelLevels();
    const allChannels = [1, 2, 3, 4];
    const unexpectedChannels = allChannels.filter((c) => !expectedChannels.includes(c));

    const channelValues: Record<number, number> = {
      1: levels.channel1,
      2: levels.channel2,
      3: levels.channel3,
      4: levels.channel4,
    };

    // Check expected channels have audio
    const missingAudio = expectedChannels.filter((c) => channelValues[c] < audioThreshold);

    // Check unexpected channels are silent
    const unexpectedAudio = unexpectedChannels.filter(
      (c) => channelValues[c] > silenceThreshold
    );

    const pass = missingAudio.length === 0 && unexpectedAudio.length === 0;

    let details = '';
    if (missingAudio.length > 0) {
      details += `Missing audio on channels: ${missingAudio.join(', ')}. `;
    }
    if (unexpectedAudio.length > 0) {
      details += `Unexpected audio on channels: ${unexpectedAudio.join(', ')}. `;
    }
    if (pass) {
      details = `Routing correct: audio on channels ${expectedChannels.join(', ')}`;
    }

    return { pass, levels, details };
  }

  /**
   * Helper: verifyChannelRouting, polled until it passes or `timeoutMs` runs out (returns the last
   * result). The channel meters are read-and-clear: a single read straight after another one can land
   * inside one audio block and report -100 dB on EVERY channel, routing or not (S-306: 1 run in 5).
   */
  async waitForChannelRouting(
    expectedChannels: number[],
    timeoutMs = 5000,
    intervalMs = 100
  ): Promise<{ pass: boolean; levels: ChannelLevels; details: string }> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
      const result = await this.verifyChannelRouting(expectedChannels);
      if (result.pass || Date.now() >= deadline) return result;
    }
  }

  // ========================================
  // Clip Launcher Methods (Engine-level scene queueing)
  // ========================================

  /**
   * Enable or disable clip launcher mode.
   *
   * When enabled, playback uses the legacy engine's native clip launcher (LaunchHandle)
   * with sample-accurate quantized transitions instead of UI-managed queueing.
   *
   * @param enabled - true to enable clip launcher mode
   */
  async clipLauncherSetEnabled(enabled: boolean): Promise<{ success: boolean; enabled: boolean }> {
    return this.call('clipLauncher.setEnabled', { enabled });
  }

  /**
   * Check if clip launcher mode is enabled.
   */
  async clipLauncherIsEnabled(): Promise<{ enabled: boolean }> {
    return this.call('clipLauncher.isEnabled');
  }

  /**
   * Set launch quantisation type.
   *
   * Determines when queued scenes start playing (e.g., next bar, next beat).
   *
   * @param type - Quantisation type ('bar', 'twoBar', 'fourBar', 'beat', etc.)
   */
  async clipLauncherSetQuantisation(
    type: string
  ): Promise<{ success: boolean; quantisation: string }> {
    return this.call('clipLauncher.setQuantisation', { type });
  }

  /**
   * Get current launch quantisation type.
   */
  async clipLauncherGetQuantisation(): Promise<{ quantisation: string }> {
    return this.call('clipLauncher.getQuantisation');
  }

  /**
   * Launch a scene on a deck.
   *
   * If the deck is stopped, the scene starts immediately.
   * If the deck is playing, the scene is queued and will start at the
   * next quantization point (sample-accurate transition).
   *
   * Call this again with a different scene to replace the queued scene.
   *
   * @param sceneId - Scene ID to launch
   * @param deckId - Which deck ('loop-a', 'loop-b', 'transition')
   */
  async clipLauncherLaunchScene(
    sceneId: string,
    deckId: string
  ): Promise<{ success: boolean; sceneId: string; deckId: string }> {
    return this.call('clipLauncher.launchScene', { sceneId, deckId });
  }

  /**
   * Stop playback on a deck.
   *
   * @param deckId - Which deck to stop
   * @param quantized - If true (default), stop at next quantization point
   */
  async clipLauncherStopDeck(
    deckId: string,
    quantized = true
  ): Promise<{ success: boolean; deckId: string }> {
    return this.call('clipLauncher.stopDeck', { deckId, quantized });
  }

  /**
   * Stop all decks.
   *
   * @param quantized - If true (default), stop at next quantization point
   */
  async clipLauncherStopAll(quantized = true): Promise<{ success: boolean }> {
    return this.call('clipLauncher.stopAll', { quantized });
  }

  /**
   * Get clip launcher state for a deck.
   *
   * Returns currently playing scene, queued scene, phase, bar/beat info.
   * This is the source of truth for playback state.
   *
   * @param deckId - Which deck
   */
  async clipLauncherGetState(deckId: string): Promise<ClipLauncherPlaybackState> {
    return this.call('clipLauncher.getState', { deckId });
  }

  /**
   * Get clip launcher state for all decks.
   */
  async clipLauncherGetAllStates(): Promise<{ decks: Record<string, ClipLauncherPlaybackState> }> {
    return this.call('clipLauncher.getAllStates');
  }

  /**
   * Set BPM for clip launcher (affects all decks and transport).
   *
   * @param bpm - Beats per minute
   */
  async clipLauncherSetBPM(bpm: number): Promise<{ success: boolean; bpm: number }> {
    return this.call('clipLauncher.setBPM', { bpm });
  }

  /**
   * Set loop bars for a deck.
   *
   * @param deckId - Which deck
   * @param bars - Loop length in bars (1, 2, 4, 8, 16)
   */
  async clipLauncherSetLoopBars(
    deckId: string,
    bars: number
  ): Promise<{ success: boolean; deckId: string; bars: number }> {
    return this.call('clipLauncher.setLoopBars', { deckId, bars });
  }

  /**
   * Set output channel pair for a deck in clip launcher mode.
   *
   * @param deckId - Deck identifier
   * @param leftChannel - Left output channel (1-based)
   * @param rightChannel - Right output channel (1-based)
   */
  async clipLauncherSetOutputChannelPair(
    deckId: string,
    leftChannel: number,
    rightChannel: number
  ): Promise<{
    success: boolean;
    deckId: string;
    leftChannel: number;
    rightChannel: number;
  }> {
    return this.call('clipLauncher.setOutputChannelPair', { deckId, leftChannel, rightChannel });
  }

  /**
   * Re-apply output routing for all decks in clip launcher mode.
   * Call this after loading a project to ensure tracks have correct routing.
   */
  async clipLauncherReapplyRouting(): Promise<{ success: boolean }> {
    return this.call('clipLauncher.reapplyRouting');
  }

  // ========================================
  // Performance Deck Methods (Option E: Bounce + Simple Player)
  // ========================================

  /**
   * Render options for scene rendering
   */
  static readonly DEFAULT_RENDER_OPTIONS: RenderOptions = {
    sampleRate: 44100.0,
    bitDepth: 24,
    blockSize: 512,
    usePlugins: true,
    useMasterPlugins: false,
    loopBars: 4.0,
    bpm: 120.0,
    initDelayMs: 0,
    pumpMessageLoop: false,
    messageLoopMs: 100,
    restorePluginState: false,
    realTimeRender: false,
  };

  /**
   * Load a scene to the performance deck.
   * This renders the scene to a WAV file and loads it into SimpleLoopPlayer.
   *
   * @param sceneId - Scene ID to render and load
   * @param options - Render options (sample rate, bit depth, duration, etc.)
   * @returns Render result with output path and duration
   */
  async performanceDeckLoadScene(
    sceneId: string,
    options?: Partial<RenderOptions>
  ): Promise<RenderResult> {
    const params: Record<string, unknown> = { sceneId };
    if (options) {
      params.options = { ...EngineTestClient.DEFAULT_RENDER_OPTIONS, ...options };
    }
    return this.call('performanceDeck.loadScene', params);
  }

  /**
   * Render a scene to a WAV file WITHOUT loading it to any deck. Supports the
   * optional `trackIds` filter — when present, only tracks whose engine_track_id
   * is in the list are included. Used by the v1 transition generator to bounce
   * each layer of a scene to its own WAV stem.
   */
  async sceneRenderOnly(
    sceneId: string,
    options?: Partial<RenderOptions>
  ): Promise<RenderResult> {
    const params: Record<string, unknown> = { sceneId };
    if (options) {
      params.options = { ...EngineTestClient.DEFAULT_RENDER_OPTIONS, ...options };
    }
    return this.call('scene.renderOnly', params);
  }

  /**
   * Play the performance deck (SimpleLoopPlayer)
   */
  async performanceDeckPlay(): Promise<{ success: boolean }> {
    return this.call('performanceDeck.play');
  }

  /**
   * Stop the performance deck
   */
  async performanceDeckStop(): Promise<{ success: boolean }> {
    return this.call('performanceDeck.stop');
  }

  /**
   * Stop and reset the performance deck (stop playback and reset position)
   */
  async performanceDeckStopAndReset(): Promise<{ success: boolean }> {
    return this.call('performanceDeck.stopAndReset');
  }

  /**
   * Get performance deck state
   */
  async performanceDeckGetState(): Promise<PerformanceDeckState> {
    return this.call('performanceDeck.getState');
  }

  /**
   * Load a file directly into the performance deck
   */
  async performanceDeckLoadFile(filePath: string): Promise<{ success: boolean; durationSeconds?: number }> {
    return this.call('performanceDeck.loadFile', { filePath });
  }

  /**
   * Set BPM for the performance deck
   */
  async performanceDeckSetBPM(bpm: number): Promise<{ success: boolean; bpm: number }> {
    return this.call('performanceDeck.setBPM', { bpm });
  }

  /**
   * Set bar count for the performance deck
   */
  async performanceDeckSetBarCount(barCount: number): Promise<{ success: boolean; barCount: number }> {
    return this.call('performanceDeck.setBarCount', { barCount });
  }

  /**
   * Set output channels for the performance deck
   */
  async performanceDeckSetOutputChannels(
    leftChannel: number,
    rightChannel: number
  ): Promise<{ success: boolean; leftChannel: number; rightChannel: number }> {
    return this.call('performanceDeck.setOutputChannels', { leftChannel, rightChannel });
  }

  /**
   * Queue a loop for playback at the next bar boundary
   */
  async performanceDeckQueueLoop(
    filePath: string,
    bpm: number,
    barCount: number,
    sceneId?: string
  ): Promise<{ success: boolean; filePath: string; bpm: number; barCount: number; sceneId: string }> {
    return this.call('performanceDeck.queueLoop', { filePath, bpm, barCount, sceneId: sceneId ?? '' });
  }

  /**
   * Get info about the queued loop
   */
  async performanceDeckGetQueuedLoopInfo(): Promise<QueuedLoopInfo> {
    return this.call('performanceDeck.getQueuedLoopInfo');
  }

  /**
   * Clear the queued loop
   */
  async performanceDeckClearQueue(): Promise<{ success: boolean; clearedSceneId: string }> {
    return this.call('performanceDeck.clearQueue');
  }

  /**
   * Get current scene ID
   */
  async performanceDeckGetCurrentSceneId(): Promise<{ success: boolean; sceneId: string | null }> {
    return this.call('performanceDeck.getCurrentSceneId');
  }

  /**
   * Set current scene ID
   */
  async performanceDeckSetCurrentSceneId(sceneId: string): Promise<{ success: boolean }> {
    return this.call('performanceDeck.setCurrentSceneId', { sceneId });
  }

  /**
   * Check for transition events (poll method)
   */
  async performanceDeckCheckTransitionEvent(): Promise<TransitionEvent> {
    return this.call('performanceDeck.checkTransitionEvent');
  }

  /**
   * Get musical position (bar, beat, etc.)
   */
  async performanceDeckGetMusicalPosition(): Promise<MusicalPosition> {
    return this.call('performanceDeck.getMusicalPosition');
  }
}

/**
 * Render options for scene rendering
 */
export interface RenderOptions {
  sampleRate: number;
  bitDepth: number;
  blockSize: number;
  usePlugins: boolean;
  useMasterPlugins: boolean;
  loopBars: number;
  bpm: number;

  // Workaround options for plugin initialization issues
  /** Workaround 1: Add initialization delay before rendering (milliseconds) */
  initDelayMs?: number;
  /** Workaround 2: Pump the message loop before rendering */
  pumpMessageLoop?: boolean;
  /** Workaround 2: Duration to pump message loop (milliseconds) */
  messageLoopMs?: number;
  /** Workaround 4: Manually trigger plugin state restore before rendering */
  restorePluginState?: boolean;
  /** Use realtime render mode (slower but may work better with some plugins) */
  realTimeRender?: boolean;
  /** Enable post-render peak limiting (default: true in C++) */
  peakLimitEnabled?: boolean;
  /** Peak limit ceiling in dBFS (default: -0.3, matching SimpleLoopPlayer) */
  peakLimitCeilingDb?: number;
  /** Per-track filter: when non-empty, only render tracks whose engine_track_id is in this list. */
  trackIds?: string[];
}

/**
 * Result of rendering a scene
 */
export interface RenderResult {
  success: boolean;
  outputPath: string;
  errorMessage: string;
  durationSeconds: number;
  fileSizeBytes: number;
  /** Final peak level in dBFS (after limiting) */
  peakDb?: number;
  /** Final RMS level in dBFS (after limiting) */
  rmsDb?: number;
  /** Number of samples that exceeded ceiling before limiting was applied */
  clippedSamplesBefore?: number;
  /** Whether peak limiting was applied to this render */
  peakLimitApplied?: boolean;
}

/**
 * Performance deck state
 */
export interface PerformanceDeckState {
  isPlaying: boolean;
  sceneId: string | null;
  loadedFilePath: string | null;
  durationSeconds: number;
  positionSeconds: number;
  hasAudioLoaded?: boolean;
  bpm?: number;
  barCount?: number;
  beatsPerBar?: number;
  currentBar?: number;
  currentBeat?: number;
  hasQueuedLoop?: boolean;
  outputLeftChannel?: number;
  outputRightChannel?: number;
  currentSceneId?: string;
}

/**
 * Performance deck queued loop info
 */
export interface QueuedLoopInfo {
  hasQueuedLoop: boolean;
  sceneId?: string;
  filePath?: string;
  bpm?: number;
  barCount?: number;
}

/**
 * Performance deck transition event
 */
export interface TransitionEvent {
  occurred: boolean;
  previousSceneId: string;
  newSceneId: string;
  loopCount: number;
}

/**
 * Musical position in the performance deck
 */
export interface MusicalPosition {
  currentBar: number;
  currentBeat: number;
  totalBars: number;
  beatsPerBar: number;
  bpm: number;
  beatsUntilLoopEnd: number;
}
