/**
 * Unit tests for PluginManagerPanel component
 *
 * Tests plugin list rendering, enable/disable toggle, remove, refresh,
 * open folder, install from GitHub, error display, and empty state.
 */

import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';

const mockList = jest.fn();
const mockSetEnabled = jest.fn();
const mockRemove = jest.fn();
const mockRefresh = jest.fn();
const mockOpenFolder = jest.fn();
const mockInstall = jest.fn();
const mockInstallMissing = jest.fn();
const mockRelaunchApp = jest.fn();
const mockReorder = jest.fn();

// Mock the ipc-plugin-management module to avoid pulling in main process dependencies
jest.mock('../../../main/ipc-plugin-management', () => ({}));

const mockElectronAPI = {
  pluginManager: {
    list: mockList,
    setEnabled: mockSetEnabled,
    remove: mockRemove,
    refresh: mockRefresh,
    openFolder: mockOpenFolder,
    install: mockInstall,
    installMissing: mockInstallMissing,
    relaunchApp: mockRelaunchApp,
    reorder: mockReorder,
  },
};

// Assign electronAPI and confirm on window (jsdom environment)
(window as unknown as Record<string, unknown>).electronAPI = mockElectronAPI;
(window as unknown as Record<string, unknown>).confirm = jest.fn().mockReturnValue(true);

import { PluginManagerPanel } from '../PluginManagerPanel';

// ---------- Test Data ----------

const builtInPlugin = {
  id: '@signalsandsorcery/synth-generator',
  displayName: 'Synth Generator',
  version: '1.0.0',
  description: 'Generate synth tracks',
  generatorType: 'midi',
  status: 'active',
  enabled: true,
  sortOrder: 0,
  builtIn: true,
  capabilities: {},
  rendererUrl: null,
  sourceUrl: null,
  installMethod: 'builtin',
};

const externalPlugin = {
  id: '@ext/my-plugin',
  displayName: 'My Plugin',
  version: '2.0.0',
  description: 'An external plugin',
  generatorType: 'midi',
  status: 'active',
  enabled: true,
  sortOrder: 1,
  builtIn: false,
  capabilities: {},
  rendererUrl: null,
  sourceUrl: 'https://github.com/user/my-plugin',
  installMethod: 'git',
};

const failedPlugin = {
  id: '@ext/broken',
  displayName: 'Broken Plugin',
  version: '0.1.0',
  description: 'This plugin is broken',
  generatorType: 'midi',
  status: 'failed',
  enabled: false,
  sortOrder: 2,
  error: 'Failed to load module',
  builtIn: false,
  capabilities: {},
  rendererUrl: null,
  sourceUrl: null,
  installMethod: 'manual',
};

// ---------- Tests ----------

describe('PluginManagerPanel', () => {
  beforeEach(() => {
    mockList.mockReset();
    mockSetEnabled.mockReset();
    mockRemove.mockReset();
    mockRefresh.mockReset();
    mockOpenFolder.mockReset();
    mockInstall.mockReset();
    mockInstallMissing.mockReset();
    mockRelaunchApp.mockReset();
    mockReorder.mockReset();
  });

  it('shows loading state initially', () => {
    // Never-resolving promise keeps the component in loading state
    mockList.mockReturnValue(new Promise(() => {}));
    render(<PluginManagerPanel />);
    expect(screen.getByText('Loading plugins...')).toBeTruthy();
  });

  it('renders plugin list after load', async () => {
    mockList.mockResolvedValue([builtInPlugin, externalPlugin]);
    await act(async () => {
      render(<PluginManagerPanel />);
    });
    expect(screen.getByText('Synth Generator')).toBeTruthy();
    // The whole sentence is there to read, on as many lines as it needs.
    expect(screen.getByText('Generate synth tracks').className).not.toContain('truncate');
    expect(screen.getByText('My Plugin')).toBeTruthy();
  });

  it('enable/disable toggle calls setEnabled', async () => {
    mockList.mockResolvedValue([builtInPlugin]);
    mockSetEnabled.mockResolvedValue(undefined);
    await act(async () => {
      render(<PluginManagerPanel />);
    });
    const toggle = screen.getByTestId('plugin-toggle-@signalsandsorcery/synth-generator');
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(mockSetEnabled).toHaveBeenCalledWith('@signalsandsorcery/synth-generator', false);
  });

  it('Remove button shown only for external plugins', async () => {
    mockList.mockResolvedValue([builtInPlugin, externalPlugin]);
    await act(async () => {
      render(<PluginManagerPanel />);
    });
    // External plugin has a remove button
    expect(screen.getByTestId('plugin-remove-@ext/my-plugin')).toBeTruthy();
    // Built-in plugin does NOT have a remove button
    expect(screen.queryByTestId('plugin-remove-@signalsandsorcery/synth-generator')).toBeNull();
  });

  it('a plug-in that could not be removed stays in the list, and the panel says so until the next try', async () => {
    mockList.mockResolvedValue([externalPlugin]);
    await act(async () => {
      render(<PluginManagerPanel />);
    });
    const press = async (): Promise<void> => {
      await act(async () => {
        fireEvent.click(screen.getByTestId('plugin-remove-@ext/my-plugin'));
      });
    };
    mockRemove.mockResolvedValue({ success: false });
    await press();
    expect(screen.getByTestId('plugin-remove-error').textContent).toContain('was not removed');
    expect(screen.getByTestId('plugin-remove-@ext/my-plugin')).toBeTruthy();
    mockRemove.mockRejectedValue(new Error());
    await press();
    expect(screen.getByTestId('plugin-remove-error').textContent).toContain('was not removed');
    mockRemove.mockResolvedValue({ success: true });
    await press();
    expect(screen.queryByTestId('plugin-remove-error')).toBeNull();
  });

  it('Refresh button calls refresh IPC', async () => {
    mockList.mockResolvedValue([builtInPlugin]);
    mockRefresh.mockResolvedValue(undefined);
    await act(async () => {
      render(<PluginManagerPanel />);
    });
    const refreshBtn = screen.getByTestId('plugin-refresh-button');
    await act(async () => {
      fireEvent.click(refreshBtn);
    });
    expect(mockRefresh).toHaveBeenCalled();
  });

  it('Open Folder button calls openFolder IPC', async () => {
    mockList.mockResolvedValue([builtInPlugin]);
    mockOpenFolder.mockResolvedValue(undefined);
    await act(async () => {
      render(<PluginManagerPanel />);
    });
    const openBtn = screen.getByTestId('plugin-open-folder-button');
    await act(async () => {
      fireEvent.click(openBtn);
    });
    expect(mockOpenFolder).toHaveBeenCalled();
  });

  it('shows error state for failed plugins', async () => {
    mockList.mockResolvedValue([failedPlugin]);
    await act(async () => {
      render(<PluginManagerPanel />);
    });
    expect(screen.getByText('Failed to load module')).toBeTruthy();
    expect(screen.getByText('failed')).toBeTruthy();
  });

  it('empty state when no external plugins', async () => {
    mockList.mockResolvedValue([builtInPlugin]);
    await act(async () => {
      render(<PluginManagerPanel />);
    });
    expect(screen.getByText(/No external plugins installed/)).toBeTruthy();
  });

  // ─── Add Plugin / Install Tests ────────────────────────────────

  it('Add Plugin button renders', async () => {
    mockList.mockResolvedValue([builtInPlugin]);
    await act(async () => {
      render(<PluginManagerPanel />);
    });
    expect(screen.getByTestId('plugin-add-button')).toBeTruthy();
    expect(screen.getByTestId('plugin-add-button').textContent).toBe('Add Plugin');
  });

  it('install form appears and hides on toggle', async () => {
    mockList.mockResolvedValue([builtInPlugin]);
    await act(async () => {
      render(<PluginManagerPanel />);
    });

    // Form not visible initially
    expect(screen.queryByTestId('plugin-install-form')).toBeNull();

    // Click Add Plugin to show form
    await act(async () => {
      fireEvent.click(screen.getByTestId('plugin-add-button'));
    });
    expect(screen.getByTestId('plugin-install-form')).toBeTruthy();
    expect(screen.getByTestId('plugin-install-url-input')).toBeTruthy();

    // Click again to hide form
    await act(async () => {
      fireEvent.click(screen.getByTestId('plugin-add-button'));
    });
    expect(screen.queryByTestId('plugin-install-form')).toBeNull();
  });

  it('Install calls IPC with correct URL', async () => {
    mockList.mockResolvedValue([builtInPlugin]);
    mockInstall.mockResolvedValue({
      success: true,
      pluginId: '@user/test-plugin',
      displayName: 'Test Plugin',
      version: '1.0.0',
      requiresRestart: true,
    });

    await act(async () => {
      render(<PluginManagerPanel />);
    });

    // Show form
    await act(async () => {
      fireEvent.click(screen.getByTestId('plugin-add-button'));
    });

    // Type URL
    const input = screen.getByTestId('plugin-install-url-input');
    await act(async () => {
      fireEvent.change(input, { target: { value: 'https://github.com/user/test-plugin' } });
    });

    // Click Install
    await act(async () => {
      fireEvent.click(screen.getByTestId('plugin-install-button'));
    });

    expect(mockInstall).toHaveBeenCalledWith('https://github.com/user/test-plugin');
  });

  it('shows success message after install', async () => {
    mockList.mockResolvedValue([builtInPlugin]);
    mockInstall.mockResolvedValue({
      success: true,
      pluginId: '@user/test-plugin',
      displayName: 'Test Plugin',
      version: '1.0.0',
      requiresRestart: true,
    });

    await act(async () => {
      render(<PluginManagerPanel />);
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('plugin-add-button'));
    });

    const input = screen.getByTestId('plugin-install-url-input');
    await act(async () => {
      fireEvent.change(input, { target: { value: 'https://github.com/user/test-plugin' } });
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('plugin-install-button'));
    });

    const result = screen.getByTestId('plugin-install-result');
    expect(result.textContent).toContain('Test Plugin');
    expect(result.textContent).toContain('installed');
  });

  it('shows error message on install failure', async () => {
    mockList.mockResolvedValue([builtInPlugin]);
    mockInstall.mockResolvedValue({
      success: false,
      error: 'Git clone failed: repository not found',
      requiresRestart: true,
    });

    await act(async () => {
      render(<PluginManagerPanel />);
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('plugin-add-button'));
    });

    const input = screen.getByTestId('plugin-install-url-input');
    await act(async () => {
      fireEvent.change(input, { target: { value: 'https://github.com/user/bad-plugin' } });
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('plugin-install-button'));
    });

    const result = screen.getByTestId('plugin-install-result');
    expect(result.textContent).toContain('Git clone failed');
  });

  // ─── Restart-required UX ──────────────────────────────────────────

  it('does not show the restart banner or modal on initial render', async () => {
    mockList.mockResolvedValue([builtInPlugin]);
    await act(async () => {
      render(<PluginManagerPanel />);
    });
    expect(screen.queryByTestId('plugin-restart-banner')).toBeNull();
    expect(screen.queryByTestId('plugin-restart-modal')).toBeNull();
  });

  it('shows the restart modal after the first toggle and the banner alongside it', async () => {
    mockList.mockResolvedValue([builtInPlugin]);
    mockSetEnabled.mockResolvedValue(undefined);
    await act(async () => {
      render(<PluginManagerPanel />);
    });

    const toggle = screen.getByTestId('plugin-toggle-@signalsandsorcery/synth-generator');
    await act(async () => {
      fireEvent.click(toggle);
    });

    expect(screen.getByTestId('plugin-restart-modal')).toBeTruthy();
    expect(screen.getByTestId('plugin-restart-banner')).toBeTruthy();
  });

  it('"Later" dismisses the modal but leaves the banner visible', async () => {
    mockList.mockResolvedValue([builtInPlugin]);
    mockSetEnabled.mockResolvedValue(undefined);
    await act(async () => {
      render(<PluginManagerPanel />);
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('plugin-toggle-@signalsandsorcery/synth-generator'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('plugin-restart-modal-later-button'));
    });

    expect(screen.queryByTestId('plugin-restart-modal')).toBeNull();
    expect(screen.getByTestId('plugin-restart-banner')).toBeTruthy();
  });

  it('does not re-open the modal on subsequent toggles — banner is the ongoing reminder', async () => {
    mockList.mockResolvedValue([builtInPlugin, externalPlugin]);
    mockSetEnabled.mockResolvedValue(undefined);
    await act(async () => {
      render(<PluginManagerPanel />);
    });

    // First toggle → modal appears
    await act(async () => {
      fireEvent.click(screen.getByTestId('plugin-toggle-@signalsandsorcery/synth-generator'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('plugin-restart-modal-later-button'));
    });
    expect(screen.queryByTestId('plugin-restart-modal')).toBeNull();

    // Second toggle → modal should stay dismissed; only banner remains
    await act(async () => {
      fireEvent.click(screen.getByTestId('plugin-toggle-@ext/my-plugin'));
    });
    expect(screen.queryByTestId('plugin-restart-modal')).toBeNull();
    expect(screen.getByTestId('plugin-restart-banner')).toBeTruthy();
  });

  it('"Restart Now" in the modal calls relaunchApp IPC', async () => {
    mockList.mockResolvedValue([builtInPlugin]);
    mockSetEnabled.mockResolvedValue(undefined);
    mockRelaunchApp.mockResolvedValue({ success: true });
    await act(async () => {
      render(<PluginManagerPanel />);
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('plugin-toggle-@signalsandsorcery/synth-generator'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('plugin-restart-modal-restart-button'));
    });

    expect(mockRelaunchApp).toHaveBeenCalledTimes(1);
  });

  it('"Restart Now" in the banner also calls relaunchApp IPC', async () => {
    mockList.mockResolvedValue([builtInPlugin]);
    mockSetEnabled.mockResolvedValue(undefined);
    mockRelaunchApp.mockResolvedValue({ success: true });
    await act(async () => {
      render(<PluginManagerPanel />);
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('plugin-toggle-@signalsandsorcery/synth-generator'));
    });
    // Dismiss the modal so only the banner is visible.
    await act(async () => {
      fireEvent.click(screen.getByTestId('plugin-restart-modal-later-button'));
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('plugin-restart-banner-button'));
    });
    expect(mockRelaunchApp).toHaveBeenCalledTimes(1);
  });

  it('surfaces the dev-mode refusal from the main process inline (modal + banner)', async () => {
    mockList.mockResolvedValue([builtInPlugin]);
    mockSetEnabled.mockResolvedValue(undefined);
    mockRelaunchApp.mockResolvedValue({
      success: false,
      message: 'Auto-restart is only available in packaged builds. Quit the app and re-run `npm run electron:dev` manually.',
    });
    await act(async () => {
      render(<PluginManagerPanel />);
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('plugin-toggle-@signalsandsorcery/synth-generator'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('plugin-restart-modal-restart-button'));
    });

    // Modal stays open so the user can read the error.
    const modalError = screen.getByTestId('plugin-restart-modal-error');
    expect(modalError.textContent).toContain('packaged builds');
    // Banner also shows the same error so it's visible after dismissal.
    const bannerError = screen.getByTestId('plugin-restart-banner-error');
    expect(bannerError.textContent).toContain('packaged builds');
  });

  // ─── Reorder (▲/▼) ────────────────────────────────────────────────

  const builtInPlugin2 = {
    ...builtInPlugin,
    id: '@signalsandsorcery/drum-generator',
    displayName: 'Drum Generator',
    sortOrder: 1,
  };

  it('renders move arrows with edges disabled per section', async () => {
    mockList.mockResolvedValue([builtInPlugin, builtInPlugin2, externalPlugin]);
    await act(async () => {
      render(<PluginManagerPanel />);
    });

    // Built-in section: first row's ▲ and last row's ▼ disabled.
    const firstUp = screen.getByTestId(`plugin-move-up-${builtInPlugin.id}`) as HTMLButtonElement;
    const firstDown = screen.getByTestId(`plugin-move-down-${builtInPlugin.id}`) as HTMLButtonElement;
    const lastDown = screen.getByTestId(`plugin-move-down-${builtInPlugin2.id}`) as HTMLButtonElement;
    expect(firstUp.disabled).toBe(true);
    expect(firstDown.disabled).toBe(false);
    expect(lastDown.disabled).toBe(true);

    // External section is its own edge domain: its only row disables both.
    const extUp = screen.getByTestId(`plugin-move-up-${externalPlugin.id}`) as HTMLButtonElement;
    const extDown = screen.getByTestId(`plugin-move-down-${externalPlugin.id}`) as HTMLButtonElement;
    expect(extUp.disabled).toBe(true);
    expect(extDown.disabled).toBe(true);
  });

  it('▼ on a built-in sends the full swapped order (externals appended) and starts the restart flow', async () => {
    mockList.mockResolvedValue([builtInPlugin, builtInPlugin2, externalPlugin]);
    mockReorder.mockResolvedValue({ success: true });
    await act(async () => {
      render(<PluginManagerPanel />);
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId(`plugin-move-down-${builtInPlugin.id}`));
    });

    expect(mockReorder).toHaveBeenCalledWith([
      builtInPlugin2.id,
      builtInPlugin.id,
      externalPlugin.id,
    ]);
    // Reload + same restart-required UX as enable/disable.
    expect(mockList).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('plugin-restart-modal')).toBeTruthy();
    expect(screen.getByTestId('plugin-restart-banner')).toBeTruthy();
  });

  it('▲ on an external swaps within the external section, built-ins stay ahead', async () => {
    mockList.mockResolvedValue([builtInPlugin, externalPlugin, failedPlugin]);
    mockReorder.mockResolvedValue({ success: true });
    await act(async () => {
      render(<PluginManagerPanel />);
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId(`plugin-move-up-${failedPlugin.id}`));
    });

    expect(mockReorder).toHaveBeenCalledWith([
      builtInPlugin.id,
      failedPlugin.id,
      externalPlugin.id,
    ]);
  });

  it('does not start the restart flow when reorder fails', async () => {
    mockList.mockResolvedValue([builtInPlugin, builtInPlugin2]);
    mockReorder.mockResolvedValue({ success: false, error: 'nope' });
    await act(async () => {
      render(<PluginManagerPanel />);
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId(`plugin-move-down-${builtInPlugin.id}`));
    });

    expect(mockReorder).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('plugin-restart-modal')).toBeNull();
    expect(screen.queryByTestId('plugin-restart-banner')).toBeNull();
  });
});
