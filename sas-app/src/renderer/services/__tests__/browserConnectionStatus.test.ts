import { describe, it, expect } from '@jest/globals';
import {
  getBrowserAudioEngineStatus,
  getBrowserConnectionStatus,
  subscribeBrowserConnectionStatus,
} from '../browserConnectionStatus';

describe('browserConnectionStatus', () => {
  it('reports bridge=connected and audioEngine status=running for immediate ConnectionStatus readiness', () => {
    const conn = getBrowserConnectionStatus();
    const eng = getBrowserAudioEngineStatus();
    const surge = { installed: true, loadable: true };
    const audioTool = { installed: true };

    expect(conn.bridge).toBe('connected');
    expect(conn.engine).toBe('connected');
    expect(eng.installed).toBe(true);
    expect(eng.running).toBe(true);
    expect(eng.status).toBe('running');

    // Mirrors ConnectionStatus.tsx allConnected predicate:
    const allConnected =
      conn.bridge === 'connected' &&
      surge.loadable &&
      audioTool.installed &&
      eng.status === 'running';
    expect(allConnected).toBe(true);
  });

  it('delivers connected status on microtask without multi-second delay', async () => {
    const seen: string[] = [];
    const unsub = subscribeBrowserConnectionStatus((st) => {
      seen.push(st.bridge);
    });
    expect(typeof unsub).toBe('function');
    await Promise.resolve();
    expect(seen).toEqual(['connected']);
  });
});
