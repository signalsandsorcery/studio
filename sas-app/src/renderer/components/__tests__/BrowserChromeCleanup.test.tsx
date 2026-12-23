import * as fs from 'node:fs';
import * as path from 'node:path';
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, jest, afterEach } from '@jest/globals';

jest.mock('../../store/hooks', () => ({
  useAppSelector: (sel: (s: unknown) => unknown) =>
    sel({ auth: { clerkUser: null, isAuthenticating: false } }),
  useAppDispatch: () => jest.fn(),
}));

jest.mock('../TokenUsageDisplay', () => ({ TokenUsageDisplay: () => <div>TokenUsageDisplay</div> }));
jest.mock('../WebMicrophoneSettings', () => ({ WebMicrophoneSettings: () => <div>WebMicrophoneSettings</div> }));
jest.mock('../AudioRoutingPanel', () => ({ AudioRoutingPanel: () => <div>AudioRoutingPanel</div> }));
jest.mock('../PluginManagerPanel', () => ({ PluginManagerPanel: () => <div>PluginManagerPanel</div> }));
jest.mock('../Settings/CliIntegrationSection', () => ({ CliIntegrationSection: () => <div>CliIntegrationSection</div> }));
jest.mock('../Settings/TrackSyncPanel', () => ({ TrackSyncPanel: () => <div>TrackSyncPanel</div> }));
jest.mock('../Settings/SampleLibrarySection', () => ({ SampleLibrarySection: () => <div>SampleLibrarySection</div> }));
jest.mock('../Settings/DiagnosticsSection', () => ({ DiagnosticsSection: () => <div>DiagnosticsSection</div> }));
jest.mock('../FileLocationsSection', () => ({ __esModule: true, default: () => <div>FileLocationsSection</div> }));
jest.mock('../PreviewLimitationsSection', () => ({ PreviewLimitationsSection: () => <div>PreviewLimitationsSection</div> }));

import Settings from '../Settings';

describe('Browser mode Electron-only chrome cleanup', () => {
  const origElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;

  afterEach(() => {
    if (origElectronApi === undefined) {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    } else {
      (window as unknown as { electronAPI?: unknown }).electronAPI = origElectronApi;
    }
    jest.restoreAllMocks();
  });

  it('hides desktop-only Settings sections in browser shim mode while keeping web-relevant sections', async () => {
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      __isBrowserShim: true,
      store: { get: async () => ({}), set: async () => {} },
      logging: { isEnabled: async () => false, getPath: async () => '' },
    };

    render(<Settings isOpen onClose={jest.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Manage Plugins')).toBeTruthy();
    });
    expect(screen.queryByText('General Settings')).toBeNull(); // the log file alone, and a browser has none

    // The musician's own packs, kept in the browser.
    expect(screen.getByText('Sample Library')).toBeTruthy();
    expect(screen.queryByText('Developer Tools — sas CLI')).toBeNull();
    expect(screen.queryByText('Diagnostics')).toBeNull();
    expect(screen.queryByText('Troubleshooting')).toBeNull();
    // In a browser this section holds the microphone only.
    fireEvent.click(screen.getByText('Audio In / Out'));
    expect(screen.getByText('WebMicrophoneSettings')).toBeTruthy();
    expect(screen.queryByText('AudioRoutingPanel')).toBeNull();
    expect(screen.queryByText('AI Agent Workflows')).toBeNull();
    expect(screen.queryByText('File Locations')).toBeNull();
    expect(screen.queryByText('Enable Application Logs')).toBeNull();
  });

  it('keeps desktop Settings sections visible when __isBrowserShim is not active', async () => {
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      isElectron: true,
      store: { get: async () => ({}), set: async () => {} },
      logging: { isEnabled: async () => true, getPath: async () => '/tmp/app.log' },
    };

    render(<Settings isOpen onClose={jest.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Developer Tools — sas CLI')).toBeTruthy();
    });
    expect(screen.getByText('Diagnostics')).toBeTruthy();
    expect(screen.getByText('Troubleshooting')).toBeTruthy();
    expect(screen.getByText('Audio In / Out')).toBeTruthy();
    expect(screen.getByText('AI Agent Workflows')).toBeTruthy();
    expect(screen.getByText('File Locations')).toBeTruthy();
    expect(screen.getByText('Sample Library')).toBeTruthy();
  });

  it('the log switch shows whether the log runs, whatever an older profile has stored, and switches it', async () => {
    let on = false;
    const set = jest.fn(async () => {});
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      isElectron: true,
      store: { get: async () => ({ loggingEnabled: true, enableConversationTracking: false }), set },
      logging: { isEnabled: async () => on, getPath: async () => '/tmp/app.log', enable: async () => { on = true; }, disable: async () => { on = false; } },
    };
    render(<Settings isOpen onClose={jest.fn()} />);
    fireEvent.click(await screen.findByText('General Settings'));
    const box = screen.getByRole('checkbox', { name: /Enable Application Logs/ }) as HTMLInputElement;
    await waitFor(() => expect(box.checked).toBe(false));
    expect(screen.queryByText(/Conversation/)).toBeNull();
    fireEvent.click(box);
    await waitFor(() => expect(on).toBe(true));
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    await waitFor(() => expect(on).toBe(false));
    expect(set).not.toHaveBeenCalled();
  });

  it('Clear asks first; Cancel and Escape leave the log and the window as they are', async () => {
    const clear = jest.fn(async () => {}), onClose = jest.fn();
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      isElectron: true,
      store: { get: async () => ({}), set: async () => {} },
      logging: { isEnabled: async () => true, getPath: async () => '/tmp/app.log', clear },
    };
    render(<Settings isOpen onClose={onClose} />);
    fireEvent.click(await screen.findByText('General Settings'));
    const ask = async () => { fireEvent.click(await screen.findByTestId('settings-clear-log')); return screen.findByTestId('clear-log-modal'); };
    await ask();
    fireEvent.click(screen.getByTestId('clear-log-cancel'));
    expect(screen.queryByTestId('clear-log-modal')).toBeNull();
    await ask();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('clear-log-modal')).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    await ask();
    fireEvent.click(screen.getByTestId('clear-log-confirm'));
    await waitFor(() => expect(clear).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('clear-log-modal')).toBeNull();
  });

  it('gates Export to Ableton behind !isBrowserMode in WorkstationPage.tsx', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../pages/WorkstationPage.tsx'),
      'utf8',
    );
    expect(src).toContain('isBrowserShimActive(window.electronAPI)');
    expect(src).toMatch(/\{!isBrowserMode && \([\s\S]*?Export to Ableton\.\.\./);
  });
});
