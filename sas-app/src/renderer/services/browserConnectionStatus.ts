// Browser-mode connection & Web Audio engine status helpers for browserElectronApiShim.
// Ensures ConnectionContext & ConnectionStatus resolve to connected/ready immediately
// instead of hanging on "Connecting..." due to missing `bridge` or `status: 'running'`.

export interface BrowserConnectionStatus {
  bridge: 'connected' | 'disconnected' | 'connecting' | 'error';
  mcp: 'connected';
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
    mcp: 'connected',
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

export function subscribeBrowserConnectionStatus(
  cb?: (status: BrowserConnectionStatus) => void,
  noopUnsub: () => void = () => {},
): () => void {
  if (typeof cb === 'function') {
    const emit = () => cb(getBrowserConnectionStatus());
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(emit);
    } else {
      setTimeout(emit, 0);
    }
  }
  return noopUnsub;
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
  if (typeof cb === 'function') {
    const emit = () => cb(getBrowserSurgeStatus());
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(emit);
    } else {
      setTimeout(emit, 0);
    }
  }
  return noopUnsub;
}
