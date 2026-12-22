// Browser-mode connection & Web Audio engine status helpers for browserElectronApiShim.
// Ensures ConnectionContext & ConnectionStatus resolve to connected/ready immediately
// instead of hanging on "Connecting..." due to missing `bridge` or `status: 'running'`.

export interface BrowserConnectionStatus {
  bridge: 'connected' | 'disconnected' | 'connecting' | 'error';
  mcp: 'disconnected';
  api: 'connected';
  engine: 'connected';
  mode: 'web-audio';
}

export interface BrowserAudioEngineStatus {
  installed: boolean;
  running: boolean;
  status: 'running';
  version: string;
}

export function getBrowserConnectionStatus(): BrowserConnectionStatus {
  return {
    bridge: 'connected',
    mcp: 'disconnected',
    api: 'connected',
    engine: 'connected',
    mode: 'web-audio',
  };
}

export function getBrowserAudioEngineStatus(): BrowserAudioEngineStatus {
  return {
    installed: true,
    running: true,
    status: 'running',
    version: 'web-audio-1.0.0',
  };
}

const CONNECTION_BRIDGE_STATES = new Set(['connected', 'disconnected', 'connecting', 'error']);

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
    v.engine === 'connected' &&
    v.mode === 'web-audio'
  );
}

export function isBrowserAudioEngineStatus(value: unknown): value is BrowserAudioEngineStatus {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.installed === 'boolean' &&
    typeof v.running === 'boolean' &&
    v.status === 'running' &&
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
