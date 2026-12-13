/**
 * S-702: main tells the renderer when the startup preset install finished (success, no-op or failure), so
 * ConnectionContext re-reads `setup:check-presets` instead of keeping its pre-install mount read.
 */
const mockWindows: Array<{ isDestroyed: () => boolean; webContents: { isDestroyed: () => boolean; send: jest.Mock } }> = [];

jest.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => mockWindows },
}));

const mockInstall = jest.fn<Promise<void>, []>();
jest.mock('../engine-preset-installer', () => ({
  EnginePresetInstallerService: { installPresets: () => mockInstall() },
}));

import {
  installPresetsAndNotify,
  notifyPresetsStatusChanged,
  PRESETS_STATUS_CHANGED_CHANNEL,
} from '../presets-status-events';

function addWindow(destroyed = false): jest.Mock {
  const send = jest.fn();
  mockWindows.push({ isDestroyed: () => destroyed, webContents: { isDestroyed: () => destroyed, send } });
  return send;
}

describe('S-702 presets-status-events', () => {
  beforeEach(() => {
    mockWindows.length = 0;
    mockInstall.mockReset();
  });

  it('uses the channel the preload subscribes to', () => {
    expect(PRESETS_STATUS_CHANGED_CHANNEL).toBe('setup:presets-status-changed');
  });

  it('emits to every live window after the install resolves, not before', async () => {
    const a = addWindow();
    const dead = addWindow(true);
    let finish: () => void = () => undefined;
    mockInstall.mockImplementation(() => new Promise<void>((r) => { finish = r; }));
    const p = installPresetsAndNotify();
    await Promise.resolve();
    expect(a).not.toHaveBeenCalled();
    finish();
    await p;
    expect(a).toHaveBeenCalledWith(PRESETS_STATUS_CHANGED_CHANNEL);
    expect(a).toHaveBeenCalledTimes(1);
    expect(dead).not.toHaveBeenCalled();
  });

  it('still emits when the install fails, and rethrows the error', async () => {
    const a = addWindow();
    mockInstall.mockRejectedValue(new Error('copy failed'));
    await expect(installPresetsAndNotify()).rejects.toThrow('copy failed');
    expect(a).toHaveBeenCalledWith(PRESETS_STATUS_CHANGED_CHANNEL);
  });

  it('notify never throws when a window send throws', () => {
    const a = addWindow();
    a.mockImplementation(() => { throw new Error('gone'); });
    const spy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(() => notifyPresetsStatusChanged()).not.toThrow();
    spy.mockRestore();
  });
});
