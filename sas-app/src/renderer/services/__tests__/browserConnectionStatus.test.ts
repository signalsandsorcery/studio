import { describe, it, expect, afterEach } from '@jest/globals';
import {
  browserAudioEngineStatusOf,
  browserConnectionStatusOf,
  getBrowserAudioEngineStatus,
  getBrowserConnectionStatus,
  setBrowserEngineProbe,
  subscribeBrowserConnectionStatus,
  type BrowserEngineProbe,
} from '../browserConnectionStatus';

const working: BrowserEngineProbe = { webAudio: true, contextState: 'suspended', wasmEngine: false, wasmReady: false };

describe('browserConnectionStatus: the Web engine status is read, never a constant', () => {
  afterEach(() => setBrowserEngineProbe(() => working));

  it('a working engine is running and connected at once (a suspended context starts on Play)', () => {
    setBrowserEngineProbe(() => working);
    const conn = getBrowserConnectionStatus();
    const eng = getBrowserAudioEngineStatus();
    expect(conn.bridge).toBe('connected');
    expect(conn.engine).toBe('connected');
    expect(eng).toMatchObject({ installed: true, running: true, status: 'running', contextState: 'suspended' });
    expect(eng.error).toBeUndefined();
    // Mirrors ConnectionStatus.tsx allConnected predicate.
    expect(conn.bridge === 'connected' && eng.status === 'running').toBe(true);
  });

  it.each<[string, BrowserEngineProbe, string, string, RegExp]>([
    ['no Web Audio', { ...working, webAudio: false, contextState: null }, 'error', 'error', /no Web Audio/],
    ['the WASM engine did not load', { ...working, wasmEngine: true, wasmReady: false }, 'error', 'error', /did not load/],
    ['a closed context', { ...working, contextState: 'closed' }, 'stopped', 'disconnected', /stopped/],
  ])('%s: not running, with the reason', (_name, probe, status, engine, words) => {
    const eng = browserAudioEngineStatusOf(probe);
    expect(eng.status).toBe(status);
    expect(eng.running).toBe(false);
    expect(eng.error).toMatch(words);
    expect(browserConnectionStatusOf(probe).engine).toBe(engine);
  });

  it('a loaded WASM engine runs', () => {
    expect(browserAudioEngineStatusOf({ ...working, wasmEngine: true, wasmReady: true }).status).toBe('running');
  });

  it('delivers the status on a microtask without multi-second delay', async () => {
    setBrowserEngineProbe(() => working);
    const seen: string[] = [];
    const unsub = subscribeBrowserConnectionStatus((st) => {
      seen.push(st.bridge);
    });
    expect(typeof unsub).toBe('function');
    await Promise.resolve();
    expect(seen).toEqual(['connected']);
  });
});
