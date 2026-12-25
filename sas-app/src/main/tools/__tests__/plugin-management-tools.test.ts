/**
 * Tests for plugin-management-tools — Phase 4 surface.
 *
 * Mocks PluginRegistry singleton + projectBindingService. Verifies the
 * happy path for list/enable/disable/get-skills plus prereq behavior.
 */

const mockGetCurrentProject = jest.fn<any>();
const mockSetEnabled = jest.fn<any>();
const mockGetAllPlugins = jest.fn<any>();
const mockGet = jest.fn<any>();
const mockGetStatus = jest.fn<any>();
const mockGetPluginSkills = jest.fn<any>();
const mockActivate = jest.fn<any>();
const mockSetPersistedEnabled = jest.fn<any>();
const mockHostCtor = jest.fn<any>();

// S-600: plugin_enable / plugin_disable run the Settings toggle's body (plugin-enable-service.ts)
jest.mock('../../services/plugin-enabled-store', () => ({
  setPersistedEnabled: (...args: unknown[]) => mockSetPersistedEnabled(...args),
}));
jest.mock('../../services/plugin-host-impl', () => ({
  PluginHostImpl: class {
    constructor(...args: unknown[]) {
      mockHostCtor(...args);
    }
    _setCapabilities(): void {}
  },
}));

// #527 (D-499): a project made with the new engine is open when mockCoreOpen.value is true
const mockCoreOpen = { value: false };
jest.mock('../../services/core-project-state', () => ({
  ...(jest.requireActual('../../services/core-project-state') as Record<string, unknown>),
  isCoreProjectOpen: () => mockCoreOpen.value,
  isCoreProjectOpening: () => false,
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

jest.mock('../../services/plugin-registry', () => ({
  PluginRegistry: {
    getInstance: () => ({
      getAllPlugins: () => mockGetAllPlugins(),
      get: (id: string) => mockGet(id),
      setEnabled: (id: string, enabled: boolean) => mockSetEnabled(id, enabled),
      activate: (id: string, host: unknown) => mockActivate(id, host),
      getStatus: (id: string) => mockGetStatus(id),
      getPluginSkills: (id: string) => mockGetPluginSkills(id),
    }),
  },
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => {
    throw new Error('Engine unreachable in unit test');
  },
}));

const mockRemovePlugin = jest.fn<any>();
jest.mock('../../services/plugin-loader', () => ({
  removePlugin: (...args: unknown[]) => mockRemovePlugin(...args),
}));

const mockInstallFromGitHub = jest.fn<any>();
jest.mock('../../services/plugin-installer', () => ({
  installFromGitHub: (...args: unknown[]) => mockInstallFromGitHub(...args),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  plugin_list,
  plugin_enable,
  plugin_disable,
  plugin_get_skills,
  plugin_remove,
  plugin_install,
  pluginManagementTools,
} from '../plugin-management-tools';

const PROJECT = { id: 'p1', name: 'Test', activeSceneId: 's1' };
const REGISTRATION = {
  plugin: {
    id: '@signalsandsorcery/stems',
    version: '1.0.0',
    description: 'Generative audio texture',
  },
  manifest: { displayName: 'Stems' },
  enabled: true,
  status: 'active',
  sortOrder: 0,
};

describe('Plugin Management Tools', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCurrentProject.mockReturnValue(PROJECT);
    mockGetAllPlugins.mockReturnValue([REGISTRATION]);
    mockGet.mockImplementation((id: string) =>
      id === REGISTRATION.plugin.id ? REGISTRATION : undefined,
    );
    mockSetEnabled.mockResolvedValue(undefined);
    mockGetStatus.mockReturnValue('active');
    mockGetPluginSkills.mockReturnValue([
      {
        id: 'audio_texture_generate',
        description: 'Generate a textural pad',
        inputSchema: { type: 'object', properties: {} },
      },
    ]);
  });

  it('pluginManagementTools registers all 7 surfaces', () => {
    // 7th: panel_reorder (Tier-B flip — persisted accordion order twin).
    expect(pluginManagementTools).toHaveLength(7);
    expect(pluginManagementTools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        'plugin_list',
        'plugin_enable',
        'plugin_disable',
        'plugin_get_skills',
        'plugin_remove',
        'plugin_install',
      ]),
    );
  });

  describe('plugin_list', () => {
    it('returns plugin descriptors', async () => {
      const result = await plugin_list.handler({});
      expect(result.success).toBe(true);
      const plugins = (result.changes as { plugins: unknown[] }).plugins;
      expect(plugins).toHaveLength(1);
      expect(plugins[0]).toEqual(
        expect.objectContaining({
          id: '@signalsandsorcery/stems',
          enabled: true,
          status: 'active',
        }),
      );
    });

    it('#527: needs no bound project (the registered plugins are machine state)', async () => {
      mockGetCurrentProject.mockReturnValue(null);
      const result = await plugin_list.handler({});
      expect(result.success).toBe(true);
      expect((result.changes as { plugins: unknown[] }).plugins).toHaveLength(1);
    });

    it('#527: answers on a project made with the new engine, in the same shape', async () => {
      mockCoreOpen.value = true;
      try {
        const result = await plugin_list.handler({});
        expect(result.success).toBe(true);
        expect((result.changes as { plugins: unknown[] }).plugins).toEqual([
          {
            id: '@signalsandsorcery/stems',
            displayName: 'Stems',
            version: '1.0.0',
            description: 'Generative audio texture',
            enabled: true,
            status: 'active',
            sortOrder: 0,
          },
        ]);
      } finally {
        mockCoreOpen.value = false;
      }
    });

    it('#527: plugin_install and plugin_remove stay gated on a project made with the new engine', async () => {
      mockCoreOpen.value = true;
      try {
        const installed = await plugin_install.handler({ repoUrl: 'https://github.com/example/plugin' });
        const removed = await plugin_remove.handler({ pluginId: '@signalsandsorcery/stems' });
        expect(installed.success).toBe(false);
        expect(removed.success).toBe(false);
        expect(mockInstallFromGitHub).not.toHaveBeenCalled();
        expect(mockRemovePlugin).not.toHaveBeenCalled();
      } finally {
        mockCoreOpen.value = false;
      }
    });
  });

  describe('plugin_enable', () => {
    it('enables a registered plugin', async () => {
      const result = await plugin_enable.handler({
        pluginId: '@signalsandsorcery/stems',
      });
      expect(result.success).toBe(true);
      expect(mockSetEnabled).toHaveBeenCalledWith(
        '@signalsandsorcery/stems',
        true,
      );
    });

    it('S-600: needs no bound project (Settings → Plugins needs none) and persists + emits like the toggle', async () => {
      mockGetCurrentProject.mockReturnValue(null);
      const result = await plugin_enable.handler({ pluginId: '@signalsandsorcery/stems' });
      expect(result.success).toBe(true);
      expect(mockSetEnabled).toHaveBeenCalledWith('@signalsandsorcery/stems', true);
      expect(mockSetPersistedEnabled).toHaveBeenCalledWith('@signalsandsorcery/stems', true);
      expect(result.events?.map((e) => e.type)).toEqual(['plugin:enabled']);
      expect(result.events?.[0]?.payload).toEqual({ pluginId: '@signalsandsorcery/stems', name: 'Stems' });
    });

    it('S-600: activates a pending plugin with a fresh host (no "No active PluginHost" for its panel)', async () => {
      const pending = { ...REGISTRATION, enabled: false, status: 'disabled' };
      mockGet.mockReturnValue(pending);
      mockSetEnabled.mockImplementation(async () => {
        pending.enabled = true;
        pending.status = 'pending';
      });
      const result = await plugin_enable.handler({ pluginId: '@signalsandsorcery/stems' });
      expect(result.success).toBe(true);
      expect(mockHostCtor).toHaveBeenCalledTimes(1);
      expect(mockActivate).toHaveBeenCalledWith('@signalsandsorcery/stems', expect.anything());
    });

    it('refuses unknown plugin with plugin_not_enabled remediation', async () => {
      const result = await plugin_enable.handler({ pluginId: '@unknown/plugin' });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('plugin_not_enabled');
      expect(mockSetEnabled).not.toHaveBeenCalled();
    });

    it('rejects empty pluginId', async () => {
      const result = await plugin_enable.handler({ pluginId: '' });
      expect(result.success).toBe(false);
      expect(mockSetEnabled).not.toHaveBeenCalled();
    });
  });

  describe('plugin_disable', () => {
    it('disables an enabled plugin', async () => {
      const result = await plugin_disable.handler({
        pluginId: '@signalsandsorcery/stems',
      });
      expect(result.success).toBe(true);
      expect(mockSetEnabled).toHaveBeenCalledWith(
        '@signalsandsorcery/stems',
        false,
      );
    });

    it('S-600: needs no bound project, persists and emits plugin:disabled', async () => {
      mockGetCurrentProject.mockReturnValue(null);
      const result = await plugin_disable.handler({ pluginId: '@signalsandsorcery/stems' });
      expect(result.success).toBe(true);
      expect(mockSetPersistedEnabled).toHaveBeenCalledWith('@signalsandsorcery/stems', false);
      expect(mockActivate).not.toHaveBeenCalled();
      expect(result.events?.map((e) => e.type)).toEqual(['plugin:disabled']);
      expect(result.events?.[0]?.payload).toEqual({ pluginId: '@signalsandsorcery/stems', name: 'Stems' });
    });

    it('refuses to disable a non-enabled plugin (prereq blocks)', async () => {
      mockGet.mockReturnValue({ ...REGISTRATION, enabled: false });
      const result = await plugin_disable.handler({
        pluginId: '@signalsandsorcery/stems',
      });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('plugin_not_enabled');
    });
  });

  describe('plugin_get_skills', () => {
    it('returns skills declared by a plugin', async () => {
      const result = await plugin_get_skills.handler({
        pluginId: '@signalsandsorcery/stems',
      });
      expect(result.success).toBe(true);
      expect(result.changes).toEqual(
        expect.objectContaining({
          pluginId: '@signalsandsorcery/stems',
          skills: [
            expect.objectContaining({ id: 'audio_texture_generate' }),
          ],
        }),
      );
    });

    it('#527: needs no bound project, and answers on a project made with the new engine', async () => {
      mockGetCurrentProject.mockReturnValue(null);
      const none = await plugin_get_skills.handler({ pluginId: '@signalsandsorcery/stems' });
      expect(none.success).toBe(true);
      mockCoreOpen.value = true;
      try {
        const core = await plugin_get_skills.handler({ pluginId: '@signalsandsorcery/stems' });
        expect(core.success).toBe(true);
        expect(core.changes).toEqual(expect.objectContaining({ pluginId: '@signalsandsorcery/stems' }));
      } finally {
        mockCoreOpen.value = false;
      }
    });

    it('refuses for unknown plugin', async () => {
      const result = await plugin_get_skills.handler({ pluginId: '@unknown/plugin' });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('plugin_not_enabled');
    });
  });

  describe('plugin_remove (Phase 5)', () => {
    beforeEach(() => {
      mockRemovePlugin.mockResolvedValue(undefined);
    });

    it('is irreversible + deferred (approval-gated on agent surfaces)', () => {
      expect(plugin_remove.irreversible).toBe(true);
      expect(plugin_remove.deferLoading).toBe(true);
      expect(plugin_remove.scope).toBe('project');
    });

    it('removes an external plugin and emits plugin:removed', async () => {
      const result = await plugin_remove.handler({
        pluginId: '@signalsandsorcery/stems',
      });
      expect(result.success).toBe(true);
      expect(mockRemovePlugin).toHaveBeenCalledWith('@signalsandsorcery/stems');
      expect(result.changes).toMatchObject({
        pluginId: '@signalsandsorcery/stems',
        removed: true,
      });
      expect(result.events?.[0]).toMatchObject({
        type: 'plugin:removed',
        payload: { pluginId: '@signalsandsorcery/stems' },
      });
    });

    it('refuses built-in plugins with unsupported_value pointing at plugin_disable', async () => {
      mockGet.mockReturnValue({
        ...REGISTRATION,
        manifest: { ...REGISTRATION.manifest, builtIn: true },
      });
      const result = await plugin_remove.handler({
        pluginId: '@signalsandsorcery/stems',
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('unsupported_value');
      expect(result.remediation?.category).toBe('unsupported_value');
      expect(result.remediation?.mcp?.tool).toBe('plugin_disable');
      expect(mockRemovePlugin).not.toHaveBeenCalled();
    });

    it('refuses unknown plugin with plugin_not_enabled remediation', async () => {
      const result = await plugin_remove.handler({ pluginId: '@unknown/plugin' });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('plugin_not_enabled');
      expect(mockRemovePlugin).not.toHaveBeenCalled();
    });

    it('refuses without a project', async () => {
      mockGetCurrentProject.mockReturnValue(null);
      const result = await plugin_remove.handler({
        pluginId: '@signalsandsorcery/stems',
      });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('no_project_bound');
    });
  });

  describe('plugin_install (Phase 5)', () => {
    beforeEach(() => {
      mockInstallFromGitHub.mockResolvedValue({
        success: true,
        pluginId: '@a/x',
        displayName: 'X',
        requiresRestart: true,
      });
    });

    it('is irreversible (runs third-party code; approval card shows the URL params)', () => {
      expect(plugin_install.irreversible).toBe(true);
      expect(plugin_install.deferLoading).toBe(true);
    });

    it('installs a single repoUrl and emits plugin:installed', async () => {
      const result = await plugin_install.handler({
        repoUrl: 'https://github.com/a/x',
      });
      expect(result.success).toBe(true);
      expect(mockInstallFromGitHub).toHaveBeenCalledWith('https://github.com/a/x');
      expect(result.changes).toMatchObject({
        installed: [{ pluginId: '@a/x', displayName: 'X' }],
        failed: [],
        requiresRestart: true,
      });
      expect(result.events).toHaveLength(1);
      expect(result.events?.[0]).toMatchObject({
        type: 'plugin:installed',
        payload: { pluginId: '@a/x' },
      });
      // The UI's relaunch guidance is surfaced, never auto-executed.
      expect(result.message).toMatch(/restart the app/i);
    });

    it('aggregates a repoUrls batch per item, keeping success on PARTIAL failure (installMissing semantics)', async () => {
      mockInstallFromGitHub
        .mockResolvedValueOnce({ success: true, pluginId: '@a/x', displayName: 'X', requiresRestart: true })
        .mockResolvedValueOnce({ success: false, error: 'manifest missing', requiresRestart: true });
      const result = await plugin_install.handler({
        repoUrls: ['https://github.com/a/x', 'https://github.com/b/y'],
      });
      expect(result.success).toBe(true);
      expect(mockInstallFromGitHub).toHaveBeenNthCalledWith(1, 'https://github.com/a/x');
      expect(mockInstallFromGitHub).toHaveBeenNthCalledWith(2, 'https://github.com/b/y');
      expect(result.changes).toMatchObject({
        installed: [{ pluginId: '@a/x', displayName: 'X' }],
        failed: [{ repoUrl: 'https://github.com/b/y', error: 'manifest missing' }],
      });
      // One event per INSTALLED plugin only.
      expect(result.events).toHaveLength(1);
      expect(result.message).toMatch(/1 of 2/);
    });

    it('fails outright when EVERY install fails, listing each failure', async () => {
      mockInstallFromGitHub.mockResolvedValue({ success: false, error: 'not a plugin repo', requiresRestart: true });
      const result = await plugin_install.handler({
        repoUrls: ['https://github.com/a/x', 'https://github.com/b/y'],
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain('https://github.com/a/x: not a plugin repo');
      expect((result.changes as { failed: unknown[] }).failed).toHaveLength(2);
      expect(result.events).toBeUndefined();
    });

    it('rejects a call with neither repoUrl nor repoUrls', async () => {
      const result = await plugin_install.handler({});
      expect(result.success).toBe(false);
      expect(result.error).toBe('validation_failed');
      expect(mockInstallFromGitHub).not.toHaveBeenCalled();
    });

    it('refuses without a project', async () => {
      mockGetCurrentProject.mockReturnValue(null);
      const result = await plugin_install.handler({ repoUrl: 'https://github.com/a/x' });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('no_project_bound');
      expect(mockInstallFromGitHub).not.toHaveBeenCalled();
    });
  });
});
