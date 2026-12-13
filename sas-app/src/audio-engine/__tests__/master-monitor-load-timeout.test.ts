/**
 * masterMonitor.loadFx / setFxState — the long budget (S-043).
 *
 * A monitor plugin instantiates on the engine's message thread. Steve's VSX
 * took ~31 s at boot on 2026-09-27 (sandbox bridge gave up at 15 s, then the
 * in-process fallback). On the transport's 5 s default the app gave up on a
 * load the engine went on to finish, and skipped the saved-state restore.
 * Same lesson as plugin.load (PLUGIN_LOAD_TIMEOUT_MS): budget enough that a
 * timeout means the engine is genuinely wedged. Reads stay on the default.
 *
 * Stubs the protected RPC transport method directly — no socket.
 */

import { describe, it, expect, jest } from '@jest/globals';
import { EngineClient } from '../engine-client';
import type { BridgeResult } from '../bridge-interface';

type RpcCall = jest.Mock<
  (method: string, params?: unknown, retryCount?: number, timeoutMs?: number) => Promise<BridgeResult<unknown>>
>;

function makeStubbedEngine(): { engine: EngineClient; callMethod: RpcCall } {
  const engine = new EngineClient({ enginePort: 1 });
  const callMethod: RpcCall = jest.fn();
  callMethod.mockResolvedValue({ ok: true, data: { index: 0, success: true } });
  Object.assign(engine as unknown as Record<string, unknown>, { callMethod });
  return { engine, callMethod };
}

const VSX = 'VST3-VSX-37a2e9e-def77725';

describe('master monitor RPC budgets', () => {
  it('masterMonitor.loadFx gets the long 60 s budget, not the 5 s default', async () => {
    const { engine, callMethod } = makeStubbedEngine();

    await engine.loadMasterMonitorFx(VSX);

    expect(callMethod).toHaveBeenCalledWith('masterMonitor.loadFx', { pluginId: VSX }, 0, 60000);
  });

  it('an explicit insert index is still forwarded', async () => {
    const { engine, callMethod } = makeStubbedEngine();

    await engine.loadMasterMonitorFx(VSX, 1);

    expect(callMethod).toHaveBeenCalledWith('masterMonitor.loadFx', { pluginId: VSX, index: 1 }, 0, 60000);
  });

  it('masterMonitor.setFxState (a room profile restore) gets the long budget too', async () => {
    const { engine, callMethod } = makeStubbedEngine();

    await engine.setMasterMonitorFxState(0, '1603.STATE');

    expect(callMethod).toHaveBeenCalledWith(
      'masterMonitor.setFxState',
      { index: 0, state: '1603.STATE' },
      0,
      60000
    );
  });

  it('the chain read stays on the default budget (it is the read-back probe)', async () => {
    const { engine, callMethod } = makeStubbedEngine();
    callMethod.mockResolvedValueOnce({ ok: true, data: { available: true, fx: [] } });

    await engine.listMasterMonitorFx();

    expect(callMethod).toHaveBeenCalledWith('masterMonitor.listFx');
  });
});
