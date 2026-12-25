/**
 * Jest/RTL regression test verifying ConnectionStatus + ConnectionProvider
 * resolve to 'All Systems Connected' (never stuck on 'Connecting...') in browser mode.
 */
import React from 'react';
import { describe, it, beforeEach, jest } from '@jest/globals';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

jest.mock('../../hooks/useTransitionRenderState', () => ({
  useTransitionRenderState: () => ({ isRendering: false }),
}));

import { ConnectionProvider } from '../../contexts/ConnectionContext';
import ConnectionStatus from '../ConnectionStatus';
import {
  getBrowserConnectionStatus,
  getBrowserAudioEngineStatus,
  getBrowserSurgeStatus,
  setBrowserEngineProbe,
  subscribeBrowserConnectionStatus,
  subscribeBrowserSurgeStatus,
} from '../../services/browserConnectionStatus';

describe('ConnectionStatus in browser shim mode', () => {
  beforeEach(() => {
    const noopUnsub = () => {};
    // jsdom has no Web Audio; a browser does. The status is read from the engine, so give it a working one.
    setBrowserEngineProbe(() => ({ webAudio: true, contextState: null, wasmEngine: false, wasmReady: false }));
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

    const btn = screen.getByRole('button', { name: 'All Systems Connected' });
    expect(btn.className).toContain('whitespace-nowrap');
    expect(btn.className).toContain('px-2');
    expect(btn.className).toContain('sm:px-3');

    const compactLabel = screen.getByText('Connected');
    // On a phone the dot says it; the button's name says it to a screen reader.
    expect(compactLabel.className).toBe('hidden');
    const desktopLabel = screen.getByText('All Systems Connected');
    expect(desktopLabel.className).toContain('hidden');
    expect(desktopLabel.className).toContain('sm:inline');
  });

  it('its details name only what a browser tab has: no plug-in, no presets, no agent port, no download that is refused', async () => {
    render(
      <ConnectionProvider>
        <ConnectionStatus onOpenAgentWorkflows={() => {}} />
      </ConnectionProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'All Systems Connected' }));
    expect(screen.getByText('Audio Engine')).toBeTruthy();
    expect(screen.getByText('Account')).toBeTruthy();
    expect(await screen.findByText('Not signed in')).toBeTruthy();
    const words = document.body.textContent ?? '';
    for (const desktop of [/Surge/, /Presets/, /Audio Tool/, /Agent/, /19100/, /Download/, /Settings →/, /LLM/]) expect(words).not.toMatch(desktop);
  });

  it('does not say All Systems Connected when the synth presets are missing: it says what is missing', async () => {
    // The pill and the workstation's guards share one rule. Before, the pill ignored presets, so it read
    // "All Systems Connected" while Play, scene switch and Duplicate were refused.
    const api = (window as unknown as { electronAPI: { setup: { checkPresets: () => Promise<unknown> } } }).electronAPI;
    api.setup.checkPresets = async () => ({ installed: false, error: 'PRESET_VERSION was not found.' });

    render(
      <ConnectionProvider>
        <ConnectionStatus />
      </ConnectionProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Setup Needed')).toBeTruthy();
    });
    expect(screen.queryByText('All Systems Connected')).toBeNull();
    expect(screen.getByTestId('connection-status-pill').getAttribute('title'))
      .toBe('The synth presets are not installed. PRESET_VERSION was not found.');
  });
});
