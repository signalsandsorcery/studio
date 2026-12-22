// Browser-mode connection & Web Audio engine status helpers for browserElectronApiShim.
// The status is read from the Web engine each time (never a constant), so ConnectionStatus resolves at once when the
// engine works and shows Stopped or Error, with the reason, when it does not.

export type BrowserEngineState = 'running' | 'stopped' | 'error';

export interface BrowserConnectionStatus {
  bridge: 'connected' | 'disconnected' | 'connecting' | 'error';
  mcp: 'disconnected';
  api: 'connected';
  engine: 'connected' | 'disconnected' | 'error';
  mode: 'web-audio';
}

export interface BrowserAudioEngineStatus {
  installed: boolean;
  running: boolean;
  status: BrowserEngineState;
  version: string;
  /** The Web Audio context's own state ('suspended' until the first gesture is normal), when there is a context. */
  contextState?: string;
  /** Why the engine is not running. */
  error?: string;
}

/** What the status reads from the Web engine; every field is a fact the shim can check now. */
export interface BrowserEngineProbe {
  /** The browser has Web Audio (an AudioContext constructor). */
  webAudio: boolean;
  /** The engine's AudioContext state, or null when none has been created yet. */
  contextState: string | null;
  /** This build plays through the Grimoire WASM engine. */
  wasmEngine: boolean;
  /** The Grimoire WASM engine is loaded (meaningful only when `wasmEngine`). */
  wasmReady: boolean;
  /** Why playback stopped when a running context was suspended or interrupted mid-play; null otherwise. */
  stoppedBySuspension?: string | null;
}

const VERSION = 'web-audio-1.0.0';

/** The engine status, from a probe of the Web engine. */
export function browserAudioEngineStatusOf(probe: BrowserEngineProbe): BrowserAudioEngineStatus {
  const contextState = probe.contextState ?? undefined;
  const base = { installed: probe.webAudio, version: VERSION, ...(contextState ? { contextState } : {}) };
  if (!probe.webAudio) {
    return { ...base, running: false, status: 'error', error: 'This browser has no Web Audio, so Web Studio cannot play.' };
  }
  if (probe.wasmEngine && !probe.wasmReady) {
    return { ...base, running: false, status: 'error', error: 'The audio engine did not load. Check the connection and restart it.' };
  }
  if (probe.stoppedBySuspension) {
    return { ...base, running: false, status: 'stopped', error: probe.stoppedBySuspension };
  }
  if (probe.contextState === 'closed') {
    return { ...base, running: false, status: 'stopped', error: 'The audio engine is stopped. Start it to play.' };
  }
  // A context not yet created, or suspended until the first gesture, starts on Play: the engine is ready.
  return { ...base, running: true, status: 'running' };
}

/** The connection status, from a probe of the Web engine. */
export function browserConnectionStatusOf(probe: BrowserEngineProbe): BrowserConnectionStatus {
  const engine = browserAudioEngineStatusOf(probe);
  return {
    bridge: 'connected',
    mcp: 'disconnected',
    api: 'connected',
    engine: engine.status === 'running' ? 'connected' : engine.status === 'stopped' ? 'disconnected' : 'error',
    mode: 'web-audio',
  };
}

let probeEngine: () => BrowserEngineProbe = () => ({
  webAudio:
    typeof window !== 'undefined' &&
    Boolean(window.AudioContext || (window as unknown as { webkitAudioContext?: unknown }).webkitAudioContext),
  contextState: null,
  wasmEngine: false,
  wasmReady: false,
});

/** The shim names the probe of its engine once, at mount. */
export function setBrowserEngineProbe(probe: () => BrowserEngineProbe): void {
  probeEngine = probe;
}

export function getBrowserConnectionStatus(): BrowserConnectionStatus {
  return browserConnectionStatusOf(probeEngine());
}

export function getBrowserAudioEngineStatus(): BrowserAudioEngineStatus {
  return browserAudioEngineStatusOf(probeEngine());
}

const CONNECTION_BRIDGE_STATES = new Set(['connected', 'disconnected', 'connecting', 'error']);
const CONNECTION_ENGINE_STATES = new Set(['connected', 'disconnected', 'error']);
const ENGINE_STATES = new Set(['running', 'stopped', 'error']);

export function isBrowserAudioActive(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__)
  );
}

export function isBrowserConnectionStatus(value: unknown): value is BrowserConnectionStatus {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.bridge === 'string' &&
    CONNECTION_BRIDGE_STATES.has(v.bridge) &&
    v.mcp === 'disconnected' &&
    v.api === 'connected' &&
    typeof v.engine === 'string' &&
    CONNECTION_ENGINE_STATES.has(v.engine) &&
    v.mode === 'web-audio'
  );
}

export function isBrowserAudioEngineStatus(value: unknown): value is BrowserAudioEngineStatus {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.installed === 'boolean' &&
    typeof v.running === 'boolean' &&
    typeof v.status === 'string' &&
    ENGINE_STATES.has(v.status) &&
    typeof v.version === 'string'
  );
}

function subscribeWithMicrotask<T>(
  getValue: () => T,
  cb?: (value: T) => void,
  noopUnsub: () => void = () => {},
): () => void {
  if (typeof cb === 'function') {
    const emit = () => cb(getValue());
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(emit);
    } else {
      setTimeout(emit, 0);
    }
  }
  return noopUnsub;
}

export function subscribeBrowserConnectionStatus(
  cb?: (status: BrowserConnectionStatus) => void,
  noopUnsub: () => void = () => {},
): () => void {
  return subscribeWithMicrotask(getBrowserConnectionStatus, cb, noopUnsub);
}

export interface BrowserSurgeStatus {
  installed: true;
  loadable: true;
  checking: false;
  installing: false;
  pluginName: string;
}

export function getBrowserSurgeStatus(): BrowserSurgeStatus {
  return {
    installed: true,
    loadable: true,
    checking: false,
    installing: false,
    pluginName: 'Web Audio Synth',
  };
}

export function subscribeBrowserSurgeStatus(
  cb?: (status: BrowserSurgeStatus) => void,
  noopUnsub: () => void = () => {},
): () => void {
  return subscribeWithMicrotask(getBrowserSurgeStatus, cb, noopUnsub);
}
