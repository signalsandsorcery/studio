/**
 * @jest-environment node
 *
 * The engine client's scanPlugins sends the engine core's plugin.scan (plain and rescan), dev or packaged. (The S-639
 * trial switch for the retired engine's scan is gone; the core is the only engine.) The RPC transport is stubbed; no socket.
 */
import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';

const mockPackaged = { value: false };
jest.mock('electron', () => ({
  app: {
    get isPackaged(): boolean {
      return mockPackaged.value;
    },
  },
}));

import { EngineClient } from '../engine-client';
import type { BridgeResult } from '../bridge-interface';
import { CORE_PROFILE, setActiveEngineProfile } from '../../main/services/engine-profile';

function stubbed(): { engine: EngineClient; sent: jest.Mock<(method: string, params?: unknown, timeoutMs?: number) => Promise<BridgeResult<unknown>>> } {
  const engine = new EngineClient({ enginePort: 1 });
  const sent = jest.fn(async (): Promise<BridgeResult<unknown>> => ({ ok: true, data: [{ name: 'Surge XT' }] }));
  Object.assign(engine as unknown as Record<string, unknown>, { callMethodWithTimeout: sent });
  return { engine, sent };
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  mockPackaged.value = false;
  setActiveEngineProfile(CORE_PROFILE);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('scanPlugins', () => {
  it('the engine core still scans (plain and rescan); a packaged app always scans', async () => {
    const a = stubbed();
    await a.engine.scanPlugins();
    await a.engine.scanPlugins({ rescan: true, clearBlacklist: true });
    expect(a.sent).toHaveBeenCalledTimes(2);
    expect(a.sent).toHaveBeenNthCalledWith(2, 'plugin.scan', { rescan: true, clearBlacklist: true }, 60000);
    mockPackaged.value = true;
    const b = stubbed();
    await b.engine.scanPlugins();
    expect(b.sent).toHaveBeenCalledWith('plugin.scan', {}, 60000);
  });
});
