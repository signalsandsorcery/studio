import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { SurgeStep } from '../SurgeStep';
import type { DependencyStatus, WizardStepProps } from '../types';

const downloads = 'https://surge-synthesizer.github.io/downloads/';
const missing: DependencyStatus = {
  audioEngine: { status: 'running' },
  surge: { installed: false, loadable: false, checking: false, installing: false },
  presets: { installed: false, checking: false },
};

function renderLinuxStep(props: Partial<WizardStepProps> = {}) {
  const openExternal = jest.fn().mockResolvedValue(undefined);
  const install = jest.fn();
  const statusUpdate = jest.fn().mockReturnValue(jest.fn());
  const stepProps: WizardStepProps = {
    onNext: jest.fn(),
    refreshStatus: jest.fn().mockResolvedValue(undefined),
    dependencyStatus: missing,
    ...props,
  };
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      setup: { linuxSurgeSetup: true },
      shell: { openExternal },
      surge: { install, onStatusUpdate: statusUpdate, onInstallProgress: () => jest.fn() },
    },
  });
  const view = render(<SurgeStep {...stepProps} />);
  return {
    openExternal,
    install,
    onNext: stepProps.onNext,
    updateInstallStatus: (status: { installed: boolean; installing: boolean; installNotice?: string }) => {
      act(() => statusUpdate.mock.calls[0][0](status));
    },
    updateSurge: (surge: Partial<DependencyStatus['surge']>) => {
      view.rerender(<SurgeStep {...stepProps} dependencyStatus={{ ...missing, surge: { ...missing.surge, ...surge } }} />);
    },
  };
}

it('keeps the official download available and shows the URL if the browser does not open', async () => {
  const { openExternal } = renderLinuxStep();
  openExternal.mockRejectedValueOnce(new Error('No browser handler'));

  fireEvent.click(screen.getByRole('button', { name: /download surge xt/i }));

  expect(openExternal).toHaveBeenCalledWith(downloads);
  expect((await screen.findByRole('alert')).textContent).toContain(downloads);
});

it('lets the user reopen the package installer after cancelling the file picker', () => {
  const { install, onNext, updateInstallStatus, updateSurge } = renderLinuxStep();

  fireEvent.click(screen.getByRole('button', { name: 'Open Package Installer' }));
  updateSurge({ installing: true });
  expect(screen.getByRole('button', { name: 'Open Package Installer' }).hasAttribute('disabled')).toBe(true);
  updateInstallStatus({ installed: false, installing: false });
  updateSurge({ installing: false });

  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByText('Starting installation...')).toBeNull();
  expect(screen.getByRole('button', { name: 'Check Again' }).hasAttribute('disabled')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Open Package Installer' }));
  expect(install).toHaveBeenCalledTimes(2);
  expect(onNext).not.toHaveBeenCalled();
});

it('checks again once at a time and advances only after engine verification', async () => {
  jest.useFakeTimers();
  try {
    let finishCheck!: () => void;
    const refreshStatus = jest.fn().mockReturnValueOnce(new Promise<void>(resolve => { finishCheck = resolve; }))
      .mockResolvedValue(undefined);
    const { onNext, updateSurge } = renderLinuxStep({ refreshStatus });

    fireEvent.click(screen.getByRole('button', { name: 'Check Again' }));
    const checking = screen.getByRole('button', { name: 'Checking…' });
    expect(checking.hasAttribute('disabled')).toBe(true);
    fireEvent.click(checking);
    expect(refreshStatus).toHaveBeenCalledTimes(1);

    await act(async () => finishCheck());
    updateSurge({ installed: true });
    act(() => jest.advanceTimersByTime(1500));
    expect(screen.getByRole('heading', { name: 'Verify Surge XT' })).toBeTruthy();
    expect(onNext).not.toHaveBeenCalled();

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Check Again' })));
    expect(refreshStatus).toHaveBeenCalledTimes(2);
    updateSurge({ installed: true, loadable: true });
    act(() => jest.advanceTimersByTime(1500));
    expect(onNext).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});

it('exposes the check again action after a failed scan request', async () => {
  const refreshStatus = jest.fn().mockRejectedValueOnce(new Error('IPC cancelled')).mockResolvedValue(undefined);
  renderLinuxStep({ refreshStatus });

  fireEvent.click(screen.getByRole('button', { name: 'Check Again' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Select Check Again to retry');
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Check Again' })));
  expect(refreshStatus).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('alert')).toBeNull();
});
