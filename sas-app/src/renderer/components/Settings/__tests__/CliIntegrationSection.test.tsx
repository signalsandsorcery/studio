/** @jest-environment jsdom */

import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';

const originalPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
const { CliIntegrationSection } = jest.requireActual<typeof import('../CliIntegrationSection')>('../CliIntegrationSection');

function statusFromIpc(status: object) {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { cli: { getStatus: jest.fn().mockResolvedValue(status) } },
  });
  render(<CliIntegrationSection />);
}

afterEach(() => Reflect.deleteProperty(window, 'electronAPI'));
afterAll(() => {
  if (originalPlatform) Object.defineProperty(navigator, 'platform', originalPlatform);
  else Reflect.deleteProperty(navigator, 'platform');
});

it('shows the existing repair action and app repair guidance for an unavailable bundled entry', async () => {
  statusFromIpc({ state: 'stale', location: 'user', reason: 'cli-entry-unavailable' });
  expect(await screen.findByText(/bundled CLI entry is unavailable/i)).toBeTruthy();
  expect(screen.getByText(/update or reinstall .* then reinstall the CLI/i)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Reinstall' })).toBeTruthy();
});

it('shows an installed wrapper with unchecked version and the existing user-local PATH hint', async () => {
  statusFromIpc({ state: 'installed', location: 'user', version: null, requiresPathManualAdd: true });
  expect(await screen.findByText('installed')).toBeTruthy();
  expect(screen.getByText(/isn.t on PATH by default/)).toBeTruthy();
  expect(screen.queryByText(/Status: stale/)).toBeNull();
});

it('says in plain words that installing did not work', async () => {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { cli: {
      getStatus: jest.fn().mockResolvedValue({ state: 'stale', location: 'user', reason: 'cli-entry-unavailable' }),
      install: jest.fn().mockResolvedValue({ ok: false, code: 'error', error: "EACCES: permission denied, open '/usr/local/bin/sas'" }),
    } },
  });
  render(<CliIntegrationSection />);
  fireEvent.click(await screen.findByRole('button', { name: 'Reinstall' }));
  expect(await screen.findByText(/did not work\. That folder or file may not be written/)).toBeTruthy();
  expect(screen.queryByText(/EACCES|permission denied/)).toBeNull();
});
