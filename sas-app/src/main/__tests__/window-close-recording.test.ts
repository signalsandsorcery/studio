/** @jest-environment node */
import { describe, it, expect, jest } from '@jest/globals';
import type { BrowserWindow } from 'electron';
import { recordingCloseGuard, routeWindowClose } from '../window-lifecycle-policy';
import { registerWindowHandlers } from '../ipc-handlers/window';

const handlers = new Map<string, () => void>();
const mockAcquire = jest.fn(async () => ({ transportStop: async () => undefined }));
jest.mock('electron', () => ({ ipcMain: { handle: (key: string, f: () => void) => handlers.set(key, f) } }));
jest.mock('../../audio-engine/engine-client', () => ({ getSharedEngine: () => mockAcquire() }));

describe('close and recording', () => {
  it('lets the window decide without acquiring a transport, even when the close is cancelled', () => {
    const close = jest.fn();
    registerWindowHandlers({ close } as unknown as BrowserWindow);
    handlers.get('window:close')!();
    expect(close).toHaveBeenCalledTimes(1);
    expect(mockAcquire).not.toHaveBeenCalled();
  });

  it.each(['linux', 'win32'] as const)('keeps the %s window alive through a quit decision', platform => {
    const quit = jest.fn();
    const preventDefault = jest.fn();
    const hide = jest.fn();
    routeWindowClose({ preventDefault }, platform, false, () => false, hide, quit);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(quit).toHaveBeenCalledTimes(1);
    expect(hide).not.toHaveBeenCalled();
    routeWindowClose({ preventDefault }, platform, true, () => false, hide, quit);
    expect(preventDefault).toHaveBeenCalledTimes(2);
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it('uses normal Mac hide only once when idle', () => {
    const hide = jest.fn();
    const quit = jest.fn();
    routeWindowClose({ preventDefault: jest.fn() }, 'darwin', false, () => false, hide, quit);
    expect(hide).toHaveBeenCalledTimes(1);
    expect(quit).not.toHaveBeenCalled();
  });

  it('keeps the window open on Cancel, even with two close events', async () => {
    const stop = jest.fn(async () => ({ ok: true }));
    const choose = jest.fn(async () => false);
    const guard = recordingCloseGuard(() => ({ phase: 'live', stop }), choose, jest.fn());
    const hide = jest.fn();
    const quit = jest.fn();
    for (const os of ['linux', 'darwin'] as const) {
      routeWindowClose({ preventDefault: jest.fn() }, os, false, guard, hide, quit);
    }
    await Promise.resolve();
    expect(choose).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    expect(hide).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
  });

  it('allows a status check while the original Stop is still pending', async () => {
    let finish!: (r: { ok: boolean }) => void;
    const pending = new Promise<{ ok: boolean }>(resolve => { finish = resolve; });
    const stop = jest.fn(() => pending);
    const choose = jest.fn(async () => true);
    const warn = jest.fn();
    const guard = recordingCloseGuard(() => stop.mock.calls.length ? { phase: 'stopping' } : { phase: 'live', stop }, choose, warn);
    expect(guard()).toBe(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(guard()).toBe(true);
    finish({ ok: true });
    await new Promise(resolve => setImmediate(resolve));
    expect(choose).toHaveBeenLastCalledWith('stopping');
    expect(stop).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('only asks the captured owner to stop and warns on a lost reply', async () => {
    const first = jest.fn(async () => ({ ok: false }));
    const next = jest.fn(async () => ({ ok: true }));
    let stop = first;
    const warn = jest.fn();
    const guard = recordingCloseGuard(() => ({ phase: 'live', stop }), async () => true, warn);
    expect(guard()).toBe(true);
    stop = next;
    await new Promise(resolve => setImmediate(resolve));
    expect(first).toHaveBeenCalledTimes(1);
    expect(next).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('does not close through a missing status or failed prompt', async () => {
    const warn = jest.fn();
    const guard = recordingCloseGuard(() => ({ phase: 'unknown' }), async () => { throw new Error('gone'); }, warn);
    expect(guard()).toBe(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
