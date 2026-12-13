/**
 * #613 rework (mac-b's finding 2): synth_engine_rescan says "ready" only when the engine loads Surge XT and the pool is
 * full; installed-but-not-loadable gives the engine's reason; not installed says to install it.
 */
import { describe, it, expect, jest } from '@jest/globals';

type Rescan = { installed: boolean; loadable: boolean; ready: boolean; pool: { size: number; target: number; gaveUp: boolean; waitingForPluginScan: boolean; lastLoadError: string | null } };
let mockRescan: Rescan;
jest.mock('../../surge-manager', () => ({ getSurgeManager: () => ({ rescanForSynths: async () => mockRescan }) }));

import { synthEngineRescan } from '../system-tools';

const pool = (size: number, lastLoadError: string | null = null): Rescan['pool'] => ({ size, target: 3, gaveUp: size === 0, waitingForPluginScan: false, lastLoadError });

describe('synth_engine_rescan', () => {
  it('ready: the engine loads it and the pool is full', async () => {
    mockRescan = { installed: true, loadable: true, ready: true, pool: pool(3) };
    const r = await synthEngineRescan.handler({});
    expect(r.message).toBe('Surge XT is ready; the synth track pool has 3/3 tracks.');
    expect(r.changes).toMatchObject({ ready: true });
  });

  it('installed but not loadable: never "ready"; the engine\'s reason and what to run', async () => {
    mockRescan = { installed: true, loadable: false, ready: false, pool: pool(0, 'Failed to load plugin: Surge XT (the plugin scan has not listed it).') };
    const r = await synthEngineRescan.handler({});
    expect(r.message).not.toMatch(/ready/i);
    expect(r.message).toMatch(/^Surge XT is installed but couldn't be loaded: Failed to load plugin: Surge XT/);
    expect(r.message).toMatch(/Run synth_engine_rescan to try again, or reinstall Surge XT\./);
    expect(r.changes).toMatchObject({ installed: true, loadable: false, ready: false });
  });

  it('not installed: says to install it', async () => {
    mockRescan = { installed: false, loadable: false, ready: false, pool: pool(0) };
    expect((await synthEngineRescan.handler({})).message).toBe("Surge XT wasn't found. Install it, then run synth_engine_rescan again.");
  });
});
