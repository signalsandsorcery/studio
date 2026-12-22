/**
 * plugin:reorder IPC handler spec.
 *
 * Locks in the two halves of a reorder:
 *   - in-memory: registry.setSortOrder applied per id → plugin:list order
 *     changes immediately (Settings panel re-renders in the new order).
 *   - persisted: setPersistedSortOrder writes plugin_panel_order rows so
 *     registerBuiltinPlugins restores the order on next launch.
 * And the failure contract: an unknown id fails the call BEFORE any row is
 * persisted, so the DB never diverges from a rejected reorder.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import type { GeneratorPlugin, PluginManifest } from '../../shared/types/plugin-sdk.types';

// ── Captured IPC handlers ──────────────────────────────────────────────

const ipcHandlers: Record<string, (...args: unknown[]) => unknown> = {};

jest.mock('electron', () => ({
  ipcMain: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handle: jest.fn().mockImplementation((...ipcArgs: any[]) => {
      ipcHandlers[ipcArgs[0] as string] = ipcArgs[1] as (...args: unknown[]) => unknown;
    }),
  },
  app: { isPackaged: false, relaunch: jest.fn(), quit: jest.fn() },
  shell: { openPath: jest.fn() },
}));

jest.mock('../services/plugin-installer', () => ({
  installFromGitHub: jest.fn(),
}));

jest.mock('../services/plugin-enabled-store', () => ({
  setPersistedEnabled: jest.fn(),
}));

jest.mock('../services/plugin-sort-order-store', () => ({
  setPersistedSortOrder: jest.fn(),
}));

jest.mock('../services/plugin-host-impl', () => ({
  PluginHostImpl: jest.fn(),
}));

jest.mock('../services/domain-event-bus', () => ({
  DomainEventBus: {
    getInstance: jest.fn(() => ({ emit: jest.fn() })),
  },
}));

/* eslint-disable @typescript-eslint/no-explicit-any */
import { app } from 'electron';
import { makeRestartRequest } from '../window-lifecycle-policy';
import { setPersistedSortOrder } from '../services/plugin-sort-order-store';
import { PluginRegistry } from '../services/plugin-registry';
import { registerPluginManagementHandlers } from '../ipc-plugin-management';
const mockSetPersistedSortOrder = setPersistedSortOrder as unknown as jest.Mock<any>;
/* eslint-enable @typescript-eslint/no-explicit-any */

function makePlugin(id: string): GeneratorPlugin {
  return {
    id,
    displayName: id,
    version: '1.0.0',
    description: 'test plugin',
    generatorType: 'midi',
    activate: async () => {},
    deactivate: async () => {},
    getUIComponent: () => (() => null) as unknown as ReturnType<GeneratorPlugin['getUIComponent']>,
    getSettingsSchema: () => null,
  };
}

function makeManifest(id: string): PluginManifest {
  return {
    id,
    displayName: id,
    version: '1.0.0',
    description: 'test plugin',
    generatorType: 'midi',
    main: 'index.js',
  };
}

type ReorderResult = { success: boolean; error?: string };

describe('plugin:reorder IPC handler', () => {
  const registry = PluginRegistry.getInstance();

  beforeEach(() => {
    registry.clear();
    mockSetPersistedSortOrder.mockReset();
    for (const [i, id] of ['@t/alpha', '@t/beta', '@t/gamma'].entries()) {
      registry.register(makePlugin(id), makeManifest(id), { sortOrder: i, enabled: true });
    }
    registerPluginManagementHandlers();
  });

  it('applies the new order to the in-memory registry', () => {
    const result = ipcHandlers['plugin:reorder'](null, [
      '@t/gamma',
      '@t/alpha',
      '@t/beta',
    ]) as ReorderResult;

    expect(result.success).toBe(true);
    expect(registry.getAllPlugins().map((r) => r.plugin.id)).toEqual([
      '@t/gamma',
      '@t/alpha',
      '@t/beta',
    ]);
  });

  it('persists each id at its new index', () => {
    ipcHandlers['plugin:reorder'](null, ['@t/gamma', '@t/alpha', '@t/beta']);

    expect(mockSetPersistedSortOrder.mock.calls).toEqual([
      ['@t/gamma', 0],
      ['@t/alpha', 1],
      ['@t/beta', 2],
    ]);
  });

  it('fails on an unknown id without persisting anything', () => {
    const result = ipcHandlers['plugin:reorder'](null, [
      '@t/gamma',
      '@t/does-not-exist',
      '@t/alpha',
    ]) as ReorderResult;

    expect(result.success).toBe(false);
    expect(result.error).toContain('not registered');
    expect(mockSetPersistedSortOrder).not.toHaveBeenCalled();
  });
});

describe('plugin:relaunchApp quit ownership', () => {
  const fake = app as unknown as { isPackaged: boolean };
  const run = () => ipcHandlers['plugin:relaunchApp'](null);

  it('refuses development builds without even requesting shutdown', async () => {
    fake.isPackaged = false;
    const request = jest.fn(async () => ({ success: true }));
    registerPluginManagementHandlers(request);
    expect(await run()).toMatchObject({ success: false });
    expect(request).not.toHaveBeenCalled();
  });

  it('never schedules a restart before the main process approves cleanup', async () => {
    fake.isPackaged = true;
    const request = jest.fn(async () => ({ success: false, message: 'Keep Open' }));
    registerPluginManagementHandlers(request);
    expect(await run()).toEqual({ success: false, message: 'Keep Open' });
    expect(request).toHaveBeenCalledTimes(1);
    expect(app.relaunch).not.toHaveBeenCalled();
    expect(app.quit).not.toHaveBeenCalled();
  });

  it('coalesces repeated requests, permits a fresh attempt after cancellation and commits once', async () => {
    const commit = jest.fn();
    let finish!: (ok: boolean) => void;
    const begin = jest.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const request = makeRestartRequest(begin, commit);
    const first = request();
    expect(request()).toBe(first);
    await Promise.resolve();
    expect(begin).toHaveBeenCalledTimes(1);
    finish(false);
    expect((await first).success).toBe(false);
    expect(commit).not.toHaveBeenCalled();
    const second = request();
    await Promise.resolve();
    expect(commit).not.toHaveBeenCalled();
    finish(true);
    expect((await second).success).toBe(true);
    expect((await request()).success).toBe(false);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('cannot schedule a restart on thrown preparation or repeat a failed terminal operation', async () => {
    const commit = jest.fn(() => { throw new Error('native failure'); });
    const failed = makeRestartRequest(async () => { throw new Error('unavailable'); }, commit);
    expect((await failed()).success).toBe(false);
    expect(commit).not.toHaveBeenCalled();
    const terminal = makeRestartRequest(async () => true, commit);
    expect((await terminal()).success).toBe(false);
    expect((await terminal()).success).toBe(false);
    expect(commit).toHaveBeenCalledTimes(1);
  });
});
