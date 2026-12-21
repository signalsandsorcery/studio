import { describe, it, expect, jest } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';

jest.mock('../../contexts/ConnectionContext', () => ({
  useConnection: () => ({
    connectionStatus: { bridge: 'connected', mcp: 'connected', api: 'connected', engine: 'connected' },
    surgeStatus: { loadable: true, installed: true },
    apiKeyStatus: { configured: false },
    presetsStatus: { status: 'ready', installed: true },
    audioToolStatus: { status: 'installed' },
    audioEngineStatus: { status: 'running' },
    sampleLibraryStatus: { status: 'installed' },
    refreshAudioToolStatus: jest.fn(),
    refreshAudioEngineStatus: jest.fn(),
    refreshSampleLibraryStatus: jest.fn(),
    installProgress: null,
    flashTrigger: 0,
  }),
}));

import ConnectionStatus from '../../components/ConnectionStatus';

describe('Escape key capture-phase close (ProjectMenu, Settings, ConnectionStatus)', () => {
  it('closes ConnectionStatus popover on fireEvent.keyDown(window, { key: "Escape" })', () => {
    render(<ConnectionStatus />);

    const toggleBtn = screen.getByRole('button');
    fireEvent.click(toggleBtn);
    expect(screen.getByText(/Connection Status/i)).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByText(/Connection Status/i)).toBeNull();
  });

  it('registers capture-phase Escape listener in WorkstationPage.tsx and ConnectionStatus.tsx', () => {
    const wpSrc = fs.readFileSync(
      path.resolve(__dirname, '../../pages/WorkstationPage.tsx'),
      'utf8',
    );
    expect(wpSrc).toContain("window.addEventListener('keydown', handleEscapeKey, true)");
    expect(wpSrc).toContain('setShowSettings(false)');
    expect(wpSrc).toContain('setShowProjectMenu(false)');

    const csSrc = fs.readFileSync(
      path.resolve(__dirname, '../../components/ConnectionStatus.tsx'),
      'utf8',
    );
    expect(csSrc).toContain("window.addEventListener('keydown', handleEscapeKey, true)");
  });
});
