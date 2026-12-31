/** The places that tell the user where to point an assistant say so when that is another copy of the app. */
import { afterEach, describe, expect, it } from '@jest/globals';
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';

jest.mock('../../contexts/ConnectionContext', () => ({
  useConnection: () => ({
    connectionStatus: { bridge: 'connected' },
    surgeStatus: { installed: true },
    apiKeyStatus: 'valid',
    presetsStatus: { installed: true, status: 'ready' },
    audioToolStatus: { installed: true },
    audioEngineStatus: { status: 'running' },
    sampleLibraryStatus: { installed: true },
    installProgress: '',
    flashTrigger: 0,
    isAllSystemsConnected: true,
    notReady: null,
  }),
}));

import ConnectionStatus from '../ConnectionStatus';
import Settings from '../Settings';
import { CliIntegrationSection } from '../Settings/CliIntegrationSection';
import { APP_DISPLAY_NAME } from '../../../shared/constants/app-display-name';
import type { ToolPortStatus } from '../../../shared/types/tool-port';

const SAID = 'Another copy of Studio on this computer has the tool port (19100). Assistants set to it work in that one.';
const win = window as unknown as Record<string, unknown>;
const before = win.electronAPI;
afterEach(() => {
  win.electronAPI = before;
});
const api = (status: ToolPortStatus): void => {
  win.electronAPI = {
    logging: { isEnabled: async () => ({ enabled: false }), getPath: async () => ({ path: '' }) },
    store: { get: async () => ({}), set: async () => undefined },
    setup: { toolPortStatus: async () => status },
  };
};
const store = configureStore({ reducer: { auth: () => ({ clerkUser: null, isAuthenticating: false, needsLoginAttention: false }) } });

describe.each([
  ['taken', { state: 'taken', port: 19100, byStudio: true }, 1],
  ['open', { state: 'open', port: 19100 }, 0],
] as Array<[string, ToolPortStatus, number]>)('the tool port %s', (_name, status, times) => {
  it('Settings', async () => {
    api(status);
    await act(async () => {
      render(<Provider store={store}><Settings isOpen onClose={() => undefined} initialSection="AI Agent Workflows" /></Provider>);
    });
    expect(screen.queryAllByText(SAID)).toHaveLength(times);
  });

  it('the CLI section, where it names the port (not on macOS)', async () => {
    api(status);
    let shown: HTMLElement | undefined;
    await act(async () => {
      shown = render(<CliIntegrationSection />).container;
    });
    expect(shown?.textContent).toContain(`drive ${APP_DISPLAY_NAME} via the local HTTP API`);
    expect(screen.queryAllByText(SAID)).toHaveLength(times);
  });

  it('Connection status', async () => {
    api(status);
    render(<ConnectionStatus />);
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button')[0]);
    });
    expect(screen.queryAllByText(SAID)).toHaveLength(times);
    expect(screen.queryAllByText('Port taken')).toHaveLength(times);
    expect(screen.getByText('AI Agent Bridge')).toBeTruthy();
  });
});

it('the places that name the port name the one this app has', async () => {
  api({ state: 'open', port: 12713 });
  const settings = await act(async () => render(<Provider store={store}><Settings isOpen onClose={() => undefined} initialSection="AI Agent Workflows" /></Provider>));
  expect(document.body.textContent).toContain('http://localhost:12713/sse');
  expect(document.body.textContent).not.toContain('19100');
  settings.unmount();
  await act(async () => { render(<ConnectionStatus />); });
  await act(async () => { fireEvent.click(screen.getByTestId('connection-status-pill')); });
  expect(document.body.textContent).toContain('SSE on port 12713');
  expect(document.body.textContent).not.toContain('19100');
});
