/**
 * @jest-environment node
 */
/**
 * S-484 r2 (legacy check SHOULD 2): installing Settings → Diagnostics never throws, so it can never stop or delay
 * The legacy engine's start; a failure leaves the engine without diagnostics. SHOULD 1: with no core logs on the
 * Mac, "Save diagnostics bundle…" refuses without a dialog and makes nothing.
 */
jest.mock('electron', () => ({ ipcMain: { handle: jest.fn(), removeHandler: jest.fn() } }));

import { ipcMain } from 'electron';
import { installDiagnosticsIpc, type DiagnosticsIpcDeps } from '../diagnostics';
import type { DiagnosticsService } from '../../services/diagnostics/diagnostics-service';

const handle = ipcMain.handle as unknown as jest.Mock;

function deps(over: Partial<DiagnosticsIpcDeps> = {}): DiagnosticsIpcDeps {
  return {
    createService: () => ({ getState: () => ({}), hasLogs: () => false, defaultBundlePath: () => '/x.zip' }) as unknown as DiagnosticsService,
    setEngineDiagnostics: jest.fn(),
    pickSavePath: jest.fn(async () => '/x.zip'),
    reveal: jest.fn(),
    names: async () => ({}),
    manifest: () => ({}),
    ...over,
  };
}

beforeEach(() => handle.mockClear());

describe('installDiagnosticsIpc', () => {
  it('a throwing service: false, no throw, no service handed to the engine, the boot goes on', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const setEngine = jest.fn();
    const ok = installDiagnosticsIpc(
      deps({
        createService: () => {
          throw new Error('store unreadable');
        },
        setEngineDiagnostics: setEngine,
      })
    );
    expect(ok).toBe(false);
    expect(setEngine).toHaveBeenLastCalledWith(null);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('a throwing ipcMain.handle: false, no throw', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    handle.mockImplementationOnce(() => {
      throw new Error('second handler');
    });
    expect(installDiagnosticsIpc(deps())).toBe(false);
    warn.mockRestore();
  });

  it('registers the three channels and hands the service over', () => {
    const setEngine = jest.fn();
    expect(installDiagnosticsIpc(deps({ setEngineDiagnostics: setEngine }))).toBe(true);
    expect(handle.mock.calls.map((c) => c[0])).toEqual(['diagnostics:get-state', 'diagnostics:set-mode', 'diagnostics:save-bundle']);
    expect(setEngine).toHaveBeenCalledTimes(1);
  });

  it('no core logs yet: Save refuses without opening the dialog', async () => {
    const pick = jest.fn(async () => '/x.zip');
    installDiagnosticsIpc(deps({ pickSavePath: pick }));
    const save = handle.mock.calls.find((c) => c[0] === 'diagnostics:save-bundle')?.[1] as (e: unknown, o: unknown) => Promise<{ ok: boolean }>;
    const r = await save({}, { includeNames: false });
    expect(r.ok).toBe(false);
    expect(pick).not.toHaveBeenCalled();
  });
});
