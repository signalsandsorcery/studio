/** @jest-environment jsdom */
/** The `sas` command on Windows: the wizard's box and the Settings section, with no word of an admin prompt. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';

const originalPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
const { CliIntegrationSection } = jest.requireActual<typeof import('../CliIntegrationSection')>('../CliIntegrationSection');
const { CompleteStep } = jest.requireActual<typeof import('../../SetupWizard/CompleteStep')>('../../SetupWizard/CompleteStep');

const cli = { getStatus: jest.fn(), install: jest.fn(), uninstall: jest.fn() };
beforeEach(() => {
  jest.resetAllMocks();
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { cli } });
  cli.install.mockResolvedValue({ ok: true, location: 'user', installedAt: 'C:\\S\\bin\\sas.cmd' });
});
afterEach(() => Reflect.deleteProperty(window, 'electronAPI'));
afterAll(() => {
  if (originalPlatform) Object.defineProperty(navigator, 'platform', originalPlatform);
  else Reflect.deleteProperty(navigator, 'platform');
});
const installed = (hiddenBy: string | null) => ({ state: 'installed', location: 'user', installedAt: 'C:\\S\\bin\\sas.cmd', version: '6.1.0', requiresPathManualAdd: false, hiddenBy });

it('Settings adds it without an admin prompt, and says what to do next', async () => {
  cli.getStatus.mockResolvedValueOnce({ state: 'not-installed' }).mockResolvedValue(installed(null));
  render(<CliIntegrationSection />);
  fireEvent.click(await screen.findByRole('button', { name: 'Install CLI' }));
  expect(await screen.findByText(/Open a new terminal and run/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Uninstall' })).toBeTruthy();
  expect(screen.queryByText(/admin|another program/i)).toBeNull();
});

it('Settings names the other sas that runs first, and the full path of ours', async () => {
  cli.getStatus.mockResolvedValue(installed('C:\\stats\\sas.exe'));
  render(<CliIntegrationSection />);
  expect((await screen.findByText(/Another program has a command of this name/)).textContent).toMatch(/C:\\stats\\sas\.exe.*C:\\S\\bin\\sas\.cmd/s);
});

const wizard = (onNext: () => void) => {
  const dependencyStatus = { surge: { pluginsDisabled: false } } as React.ComponentProps<typeof CompleteStep>['dependencyStatus'];
  render(<CompleteStep onNext={onNext} dependencyStatus={dependencyStatus} refreshStatus={jest.fn()} />);
};

it('the wizard has the box, ticked, and adds the command on the way on', async () => {
  const onNext = jest.fn();
  wizard(onNext);
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
  expect(screen.queryByText(/admin prompt/)).toBeNull();
  fireEvent.click(screen.getByText('Continue to sign in'));
  await waitFor(() => expect(onNext).toHaveBeenCalledTimes(1));
  expect(cli.install).toHaveBeenCalledTimes(1);
});

it('without the tick nothing is added', async () => {
  const onNext = jest.fn();
  wizard(onNext);
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByText('Continue to sign in'));
  await waitFor(() => expect(onNext).toHaveBeenCalledTimes(1));
  expect(cli.install).not.toHaveBeenCalled();
});
