/**
 * S-591C (item 4, the DB layer): `plugin:list` / `plugin:get` (registrationToInfo) took a plugin's sourceUrl and
 * installMethod from the retired music DB's `plugins` table. That require named a path outside src (always
 * MODULE_NOT_FOUND, caught), and the DB is retired at start-up anyway (D-672), so production always answered the
 * defaults: sourceUrl = the manifest's repository (else null), installMethod = 'builtin' for a built-in, else 'manual'.
 * The lookup is gone; these pin the defaults as the only answer, with a music DB that WOULD answer a row.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import type { GeneratorPlugin, PluginManifest } from '../../shared/types/plugin-sdk.types';

const ipcHandlers: Record<string, (...args: unknown[]) => unknown> = {};

jest.mock('electron', () => ({
  ipcMain: {
    handle: jest.fn((channel: unknown, fn: unknown): void => {
      ipcHandlers[channel as string] = fn as (...args: unknown[]) => unknown;
    }),
  },
  app: {},
  shell: { openPath: jest.fn() },
}));
jest.mock('../services/plugin-installer', () => ({ installFromGitHub: jest.fn() }));
jest.mock('../services/plugin-enabled-store', () => ({ setPersistedEnabled: jest.fn() }));
jest.mock('../services/plugin-sort-order-store', () => ({ setPersistedSortOrder: jest.fn() }));
jest.mock('../services/plugin-host-impl', () => ({ PluginHostImpl: jest.fn() }));
jest.mock('../services/domain-event-bus', () => ({ DomainEventBus: { getInstance: jest.fn(() => ({ emit: jest.fn() })) } }));

// A music DB that would answer every plugin with a DB-only source and install method: never asked.
const mockGetDatabase = jest.fn(() => ({
  prepare: (): unknown => ({ get: (): unknown => ({ source_url: 'https://db.example/repo', install_method: 'github' }) }),
}));

import { PluginRegistry } from '../services/plugin-registry';
import { registerPluginManagementHandlers, type PluginInfo } from '../ipc-plugin-management';

function plugin(id: string): GeneratorPlugin {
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

function manifest(id: string, extra: Partial<PluginManifest>): PluginManifest {
  return { id, displayName: id, version: '1.0.0', description: 'test plugin', generatorType: 'midi', main: 'index.js', ...extra };
}

describe('S-591C: plugin:list / plugin:get answer the manifest defaults only', () => {
  const registry = PluginRegistry.getInstance();

  beforeEach(() => {
    registry.clear();
    mockGetDatabase.mockClear();
    registry.register(plugin('@sas/built'), manifest('@sas/built', { builtIn: true }), { sortOrder: 0, enabled: true });
    registry.register(
      plugin('@user/external'),
      manifest('@user/external', { repository: 'https://example.com/user/external', renderer: 'dist/ui.bundle.js' }),
      { sortOrder: 1, enabled: true }
    );
    registry.register(plugin('@user/no-repo'), manifest('@user/no-repo', {}), { sortOrder: 2, enabled: true });
    registerPluginManagementHandlers();
  });

  it('plugin:list: builtin with no repository, manual with the repository, manual with none', () => {
    const list = ipcHandlers['plugin:list'](null) as PluginInfo[];
    expect(list.map((p) => [p.id, p.sourceUrl, p.installMethod, p.rendererUrl])).toEqual([
      ['@sas/built', null, 'builtin', null],
      ['@user/external', 'https://example.com/user/external', 'manual', 'sas-plugin://plugins/@user/external/dist/ui.bundle.js'],
      ['@user/no-repo', null, 'manual', 'sas-plugin://plugins/@user/no-repo/index.js?panelOf=%40user%2Fno-repo'],
    ]);
    expect(mockGetDatabase).not.toHaveBeenCalled();
  });

  it('plugin:get: the same defaults for one plugin; an unknown id is null', () => {
    const one = ipcHandlers['plugin:get'](null, '@user/external') as PluginInfo;
    expect(one).toMatchObject({ id: '@user/external', sourceUrl: 'https://example.com/user/external', installMethod: 'manual', builtIn: false });
    const built = ipcHandlers['plugin:get'](null, '@sas/built') as PluginInfo;
    expect(built).toMatchObject({ sourceUrl: null, installMethod: 'builtin', builtIn: true });
    expect(ipcHandlers['plugin:get'](null, '@user/nope')).toBeNull();
    expect(mockGetDatabase).not.toHaveBeenCalled();
  });
});
