/**
 * Jest/RTL regression test verifying ConnectionStatus + ConnectionProvider
 * resolve to 'All Systems Connected' (never stuck on 'Connecting...') in browser mode.
 */
import React from 'react';
import { describe, it, beforeEach, jest } from '@jest/globals';
import { render, screen, waitFor } from '@testing-library/react';

jest.mock('../../hooks/useTransitionRenderState', () => ({
  useTransitionRenderState: () => ({ isRendering: false }),
}));

import { ConnectionProvider } from '../../contexts/ConnectionContext';
import ConnectionStatus from '../ConnectionStatus';
import {
  getBrowserConnectionStatus,
  getBrowserAudioEngineStatus,
  getBrowserSurgeStatus,
  subscribeBrowserConnectionStatus,
  subscribeBrowserSurgeStatus,
} from '../../services/browserConnectionStatus';

describe('ConnectionStatus in browser shim mode', () => {
  beforeEach(() => {
    const noopUnsub = () => {};
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      __isBrowserShim: true,
      connection: {
        status: async () => getBrowserConnectionStatus(),
        onStatusChange: (cb?: (s: unknown) => void) => subscribeBrowserConnectionStatus(cb as any, noopUnsub),
        onError: () => noopUnsub,
      },
      engine: {
        onTransportStateChanged: () => noopUnsub,
        onTrackStateChanged: () => noopUnsub,
        onDeckStateChanged: () => noopUnsub,
        onProjectLoaded: () => noopUnsub,
        onGraphReady: () => noopUnsub,
      },
      surge: {
        checkStatus: async () => getBrowserSurgeStatus(),
        onStatusUpdate: (cb?: (s: unknown) => void) => subscribeBrowserSurgeStatus(cb as any, noopUnsub),
        onInstallProgress: () => noopUnsub,
      },
      auth: {
        hasToken: async () => ({ success: true, hasToken: false }),
        isTokenExpired: async () => ({ expired: false }),
      },
      setup: {
        checkAudioTool: async () => ({ installed: true }),
        checkAudioEngine: async () => getBrowserAudioEngineStatus(),
        startAudioEngine: async () => ({ success: true, ...getBrowserAudioEngineStatus() }),
        checkPresets: async () => ({ installed: true, status: 'ready' }),
        onPresetsStatusChanged: () => noopUnsub,
      },
      pack: {
        getAvailable: async () => ({ packs: [] }),
        getInstalledInfo: async () => ({ installed: [], version: null }),
        onProgress: () => noopUnsub,
      },
    };
  });

  it('renders All Systems Connected instead of hanging on Connecting...', async () => {
    render(
      <ConnectionProvider>
        <ConnectionStatus />
      </ConnectionProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('All Systems Connected')).toBeTruthy();
    });
    expect(screen.queryByText('Connecting...')).toBeNull();
  });
});
