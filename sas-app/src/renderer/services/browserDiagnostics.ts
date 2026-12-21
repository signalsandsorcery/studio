type EventKind =
  | 'session' | 'contract_submit' | 'preview_click' | 'preview_start'
  | 'preview_error' | 'preview_stop' | 'preview_signal' | 'preview_silent'
  | 'deck_play' | 'deck_stop' | 'window_error' | 'rejection'
  | 'api_error' | 'api_duration';

interface DiagnosticEvent {
  seq: number;
  at: number;
  kind: EventKind;
  value: number;
}

export type UploadState = 'starting' | 'sending' | 'retrying' | 'unavailable';
let active: ReturnType<typeof createRecorder> | undefined;

function createRecorder(report: (state: UploadState) => void) {
  const session = crypto.randomUUID();
  const pending: DiagnosticEvent[] = [];
  const controller = new AbortController();
  let sequence = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sending = false;
  let retry = 0;

  function schedule() {
    if (!pending.length || timer || sending || controller.signal.aborted) return;
    timer = setTimeout(flush, retry || 1000);
  }

  function record(kind: EventKind, value = 0) {
    if (controller.signal.aborted) return;
    const safeValue = Number.isFinite(value) ? Math.max(0, Math.min(60000, Math.round(value))) : 0;
    pending.push({ seq: ++sequence, at: Date.now(), kind, value: safeValue });
    if (pending.length > 128) pending.shift();
    schedule();
  }

  async function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!pending.length || sending || controller.signal.aborted) return;
    sending = true;
    const events = pending.slice(0, 32);
    const request = new AbortController();
    const abort = () => request.abort();
    controller.signal.addEventListener('abort', abort);
    const deadline = setTimeout(abort, 10000);
    try {
      const token = await Promise.race([
        window.__SAS_CLERK_GET_TOKEN__?.(),
        new Promise<undefined>(resolve => {
          request.signal.addEventListener('abort', () => resolve(undefined), { once: true });
        }),
      ]);
      if (controller.signal.aborted) return;
      if (!token) throw new Error('Missing session');
      const response = await fetch('/v1/studio/diagnostics', {
        method: 'POST',
        redirect: 'error',
        mode: 'same-origin',
        credentials: 'omit',
        keepalive: true,
        signal: request.signal,
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ session, events }),
      });
      if (controller.signal.aborted) return;
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        stop();
        report('unavailable');
        return;
      }
      if (!response.ok) throw new Error('Upload failed');
      // A full queue can drop old entries while the request is in flight.
      const last = events[events.length - 1].seq;
      while (pending.length && pending[0].seq <= last) pending.shift();
      retry = 0;
      report('sending');
    } catch {
      if (controller.signal.aborted) return;
      retry = Math.min(30000, retry ? retry * 2 : 2000);
      report('retrying');
    } finally {
      clearTimeout(deadline);
      controller.signal.removeEventListener('abort', abort);
      sending = false;
      schedule();
    }
  }

  function stop() {
    controller.abort();
    clearTimeout(timer);
    pending.length = 0;
  }

  const options = { signal: controller.signal };
  window.addEventListener('error', () => record('window_error'), options);
  window.addEventListener('unhandledrejection', () => record('rejection'), options);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) void flush();
  }, options);
  record('session', 1);
  return { record, stop };
}

export function startDiagnostics(report: (state: UploadState) => void): () => void {
  active?.stop();
  const recorder = createRecorder(report);
  active = recorder;
  return () => {
    recorder.stop();
    if (active === recorder) active = undefined;
  };
}

export function recordDiagnostic(kind: EventKind, value?: number): void {
  active?.record(kind, value);
}

// Sample the preview bus locally. Only a signal/silence classification leaves the tab.
export function observePreview(bus: GainNode): () => void {
  const recorder = active;
  if (!recorder) return () => {};
  let analyser: AnalyserNode;
  try {
    analyser = bus.context.createAnalyser();
    analyser.fftSize = 2048;
    bus.connect(analyser);
  } catch {
    recorder.record('preview_error');
    return () => {};
  }
  const buffer = new Float32Array(analyser.fftSize);
  let attempts = 0;
  function disconnect() {
    clearInterval(timer);
    try { bus.disconnect(analyser); } catch { /* Player already disconnected. */ }
  }
  const timer = setInterval(() => {
    if (recorder !== active) return disconnect();
    analyser.getFloatTimeDomainData(buffer);
    const audible = buffer.some(sample => Math.abs(sample) > 0.001);
    if (audible || ++attempts >= 10) {
      recorder.record(audible ? 'preview_signal' : 'preview_silent');
      disconnect();
    }
  }, 100);
  return disconnect;
}
