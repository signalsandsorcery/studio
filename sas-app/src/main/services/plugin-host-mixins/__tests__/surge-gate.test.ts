/**
 * SurgeGateMethods (SDK 2.45.0) — status mapping + install + subscription
 * over a mocked SurgeManager. The mixin is applied to a bare base class so
 * the test doesn't need the full PluginHostImpl construction.
 */

import { SurgeGateMethods, mapSurgeStatus } from '../surge-gate';
import type { SurgeStatus } from '../../../surge-manager';

const baseStatus: SurgeStatus = {
  installed: false,
  loadable: false,
  checking: false,
  installing: false,
};

const managerMock = {
  status: { ...baseStatus } as SurgeStatus,
  listeners: new Set<(s: SurgeStatus) => void>(),
  getStatus: jest.fn((): SurgeStatus => ({ ...managerMock.status })),
  checkInstallation: jest.fn(async (): Promise<SurgeStatus> => ({ ...managerMock.status })),
  installSurge: jest.fn(async (): Promise<boolean> => true),
  onStatusChange: jest.fn((listener: (s: SurgeStatus) => void): (() => void) => {
    managerMock.listeners.add(listener);
    return () => managerMock.listeners.delete(listener);
  }),
  emit(update: Partial<SurgeStatus>): void {
    managerMock.status = { ...managerMock.status, ...update };
    for (const l of managerMock.listeners) l({ ...managerMock.status });
  },
};

jest.mock('../../../surge-manager', () => ({
  getSurgeManager: () => managerMock,
}));

const Host = SurgeGateMethods(class {});

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

beforeEach(() => {
  managerMock.status = { ...baseStatus };
  managerMock.listeners.clear();
  jest.clearAllMocks();
});

describe('mapSurgeStatus', () => {
  it('maps the manager shape onto the SDK shape', () => {
    expect(mapSurgeStatus({ ...baseStatus, installed: true })).toEqual({
      installed: true,
      installing: false,
    });
    expect(mapSurgeStatus({ ...baseStatus, installing: true, error: 'unpacking…' })).toEqual({
      installed: false,
      installing: true,
      progressMessage: 'unpacking…',
    });
  });
});

describe('getSurgeXtStatus', () => {
  it('returns the current status when installed', async () => {
    managerMock.status.installed = true;
    const host = new Host();
    await expect(host.getSurgeXtStatus()).resolves.toEqual({ installed: true, installing: false });
    expect(managerMock.checkInstallation).not.toHaveBeenCalled();
  });

  it('re-checks once when a cold status looks missing', async () => {
    managerMock.checkInstallation.mockImplementationOnce(async () => {
      managerMock.status.installed = true;
      return { ...managerMock.status };
    });
    const host = new Host();
    await expect(host.getSurgeXtStatus()).resolves.toEqual({ installed: true, installing: false });
    expect(managerMock.checkInstallation).toHaveBeenCalledTimes(1);
  });

  it('does not re-check while an install is already running', async () => {
    managerMock.status.installing = true;
    const host = new Host();
    await expect(host.getSurgeXtStatus()).resolves.toEqual({ installed: false, installing: true });
    expect(managerMock.checkInstallation).not.toHaveBeenCalled();
  });
});

describe('installSurgeXt', () => {
  it('reports success', async () => {
    const host = new Host();
    await expect(host.installSurgeXt()).resolves.toEqual({ success: true });
  });

  it('surfaces the manager error on failure', async () => {
    managerMock.installSurge.mockResolvedValueOnce(false);
    managerMock.status.error = 'download failed';
    const host = new Host();
    await expect(host.installSurgeXt()).resolves.toEqual({
      success: false,
      error: 'download failed',
    });
  });

  it('never throws — rejections become {success: false}', async () => {
    managerMock.installSurge.mockRejectedValueOnce(new Error('boom'));
    const host = new Host();
    await expect(host.installSurgeXt()).resolves.toEqual({ success: false, error: 'boom' });
  });
});

describe('onSurgeXtStatus', () => {
  it('seeds with the current status and streams changes until unsubscribed', async () => {
    const host = new Host();
    const seen: Array<{ installed: boolean; installing: boolean }> = [];
    const off = host.onSurgeXtStatus((s) => seen.push({ installed: s.installed, installing: s.installing }));
    await flush();
    expect(seen).toEqual([{ installed: false, installing: false }]); // seed

    managerMock.emit({ installing: true });
    managerMock.emit({ installing: false, installed: true });
    expect(seen).toEqual([
      { installed: false, installing: false },
      { installed: false, installing: true },
      { installed: true, installing: false },
    ]);

    off();
    managerMock.emit({ installed: false });
    expect(seen).toHaveLength(3);
    expect(managerMock.listeners.size).toBe(0);
  });
});
