/**
 * S-702: the preset status is read on mount AND re-read when main reports the startup install finished.
 * Before, the read ran once on mount; the install finishes after the window opens, so a fresh install stayed
 * "not installed" (isAllSystemsConnected false, every scene switch refused) until restart.
 */
import { renderHook, act } from '@testing-library/react';
import { usePresetsStatus } from '../presets-status';

type CheckResult = { installed: boolean; version?: string; path?: string; error?: string };

describe('S-702 usePresetsStatus', () => {
  let checkPresets: jest.Mock<Promise<CheckResult>, []>;
  let listener: (() => void) | null;
  let unsubscribe: jest.Mock;
  const original = (window as unknown as { electronAPI?: unknown }).electronAPI;

  beforeEach(() => {
    listener = null;
    unsubscribe = jest.fn();
    checkPresets = jest.fn();
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      setup: {
        checkPresets,
        onPresetsStatusChanged: (cb: () => void) => {
          listener = cb;
          return unsubscribe;
        },
      },
    };
  });

  afterEach(() => {
    (window as unknown as { electronAPI?: unknown }).electronAPI = original;
  });

  async function flush(): Promise<void> {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('flips not_installed -> installed when the install-finished event arrives (fresh install)', async () => {
    checkPresets.mockResolvedValueOnce({ installed: false, error: 'not installed' });
    const { result } = renderHook(() => usePresetsStatus());
    await flush();
    expect(result.current.status).toBe('not_installed');
    expect(listener).not.toBeNull();

    checkPresets.mockResolvedValueOnce({ installed: true, version: '7', path: '/p/SurgeXT' });
    await act(async () => {
      listener!();
    });
    await flush();
    expect(checkPresets).toHaveBeenCalledTimes(2);
    expect(result.current).toEqual({ status: 'installed', version: '7', path: '/p/SurgeXT' });
  });

  it('a late answer from an older read does not undo a newer one', async () => {
    let resolveFirst: (r: CheckResult) => void = () => undefined;
    checkPresets.mockImplementationOnce(() => new Promise<CheckResult>((r) => { resolveFirst = r; }));
    checkPresets.mockResolvedValueOnce({ installed: true, version: '7' });
    const { result } = renderHook(() => usePresetsStatus());
    await act(async () => {
      listener!();
    });
    await flush();
    expect(result.current.status).toBe('installed');
    await act(async () => {
      resolveFirst({ installed: false });
    });
    await flush();
    expect(result.current.status).toBe('installed');
  });

  it('subscribes on mount and unsubscribes on unmount', async () => {
    checkPresets.mockResolvedValue({ installed: true });
    const { unmount } = renderHook(() => usePresetsStatus());
    await flush();
    expect(listener).not.toBeNull();
    unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('a failed read reports error', async () => {
    checkPresets.mockRejectedValueOnce(new Error('ipc down'));
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { result } = renderHook(() => usePresetsStatus());
    await flush();
    expect(result.current).toEqual({ status: 'error', error: 'ipc down' });
    spy.mockRestore();
  });
});
