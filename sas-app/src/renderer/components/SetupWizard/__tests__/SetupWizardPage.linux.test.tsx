import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import SetupWizardPage from '../../../pages/SetupWizardPage';

type SurgeStatus = { installed: boolean; loadable: boolean; installing?: boolean; error?: string; builtInDefault?: boolean };
type StatusEvent = { installed: boolean; installing: boolean; installNotice?: string };

const missing: SurgeStatus = { installed: false, loadable: false };
const ready: SurgeStatus = { installed: true, loadable: true };

function renderLinuxWizard(checkSurgeXt = jest.fn<Promise<SurgeStatus>, []>().mockResolvedValue(missing)) {
  const statusUpdate = jest.fn().mockReturnValue(jest.fn());
  const onComplete = jest.fn();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      setup: {
        linuxSurgeSetup: true,
        checkAudioEngine: jest.fn().mockResolvedValue({ status: 'running' }),
        checkSurgeXt,
        checkPresets: jest.fn().mockResolvedValue({ installed: true }),
      },
      store: { get: jest.fn().mockResolvedValue(true) },
      surge: { onStatusUpdate: statusUpdate, onInstallProgress: () => jest.fn() },
    },
  });
  render(<SetupWizardPage onComplete={onComplete} />);
  return {
    checkSurgeXt,
    publishStatus: (status: StatusEvent = { installed: false, installing: false }) => {
      act(() => statusUpdate.mock.calls[0][0](status));
    },
  };
}

const checkAgain = (): HTMLElement => screen.getByRole('button', { name: 'Check Again' });

it('distinguishes an IPC rejection from a successful check with no synth installed', async () => {
  const { checkSurgeXt } = renderLinuxWizard();
  await screen.findByRole('heading', { name: 'Install Surge XT' });
  expect(screen.queryByRole('alert')).toBeNull();

  checkSurgeXt.mockRejectedValueOnce(new Error('Status IPC disconnected'));
  fireEvent.click(checkAgain());

  expect((await screen.findByRole('alert')).textContent).toContain('Studio could not check for Surge XT');
  expect(screen.queryByRole('heading', { name: 'Install Surge XT' })).toBeNull();
  await act(async () => fireEvent.click(checkAgain()));
  expect(screen.getByRole('heading', { name: 'Install Surge XT' })).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('surfaces an IPC error response during the initial dependency check', async () => {
  const failedCheck = jest.fn<Promise<SurgeStatus>, []>()
    .mockResolvedValueOnce({ ...missing, error: 'The status handler failed' })
    .mockResolvedValue(missing);
  renderLinuxWizard(failedCheck);

  expect((await screen.findByRole('alert')).textContent).toContain('Select Check Again to retry');
  await act(async () => fireEvent.click(checkAgain()));
  expect(screen.getByRole('heading', { name: 'Install Surge XT' })).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each(['immediate', 'late'])('unblocks Check Again after installer completion even with an %s stale read', async (timing) => {
  const { checkSurgeXt, publishStatus } = renderLinuxWizard();
  await screen.findByRole('heading', { name: 'Install Surge XT' });
  const installing = { ...missing, installing: true };

  checkSurgeXt.mockResolvedValueOnce(installing);
  await act(async () => publishStatus(installing));
  expect(checkAgain().hasAttribute('disabled')).toBe(true);

  // The main process announces that the installer opened before clearing installing.
  // The read triggered by that notice can still return the old installing status.
  let finishStaleRead: (() => void) | undefined;
  if (timing === 'late') {
    checkSurgeXt.mockReturnValueOnce(new Promise(resolve => {
      finishStaleRead = () => resolve(installing);
    }));
  } else {
    checkSurgeXt.mockResolvedValueOnce(installing);
  }
  checkSurgeXt.mockResolvedValueOnce({ installed: true, loadable: false, installing: false });
  await act(async () => {
    publishStatus({ ...installing, installNotice: 'Package installer opened' });
    publishStatus({ installed: false, installing: false, installNotice: 'Package installer opened' });
  });

  if (finishStaleRead) {
    expect(checkSurgeXt).toHaveBeenCalledTimes(3);
    expect(checkAgain().hasAttribute('disabled')).toBe(true);
    await act(async () => finishStaleRead?.());
  }
  expect(checkSurgeXt).toHaveBeenCalledTimes(4);
  expect(checkAgain().hasAttribute('disabled')).toBe(false);
  expect(screen.getByRole('heading', { name: 'Verify Surge XT' })).toBeTruthy();

  checkSurgeXt.mockResolvedValueOnce(ready);
  await act(async () => fireEvent.click(checkAgain()));
  expect(screen.getByRole('heading', { name: 'Your sound engine is ready!' })).toBeTruthy();
});

it.each(['manual check', 'status event'])('shares the in-flight result when the %s starts first', async (first) => {
  jest.useFakeTimers();
  try {
    const { checkSurgeXt, publishStatus } = renderLinuxWizard();
    await screen.findByRole('heading', { name: 'Install Surge XT' });
    let finishCheck!: (status: SurgeStatus) => void;
    checkSurgeXt.mockReturnValueOnce(new Promise(resolve => { finishCheck = resolve; }));

    const manualCheck = (): void => { fireEvent.click(checkAgain()); };
    if (first === 'manual check') {
      manualCheck();
      publishStatus();
    } else {
      publishStatus();
      manualCheck();
    }

    expect(checkSurgeXt).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Checking…' }).hasAttribute('disabled')).toBe(true);
    await act(async () => finishCheck(ready));
    expect(screen.getByRole('heading', { name: 'Your sound engine is ready!' })).toBeTruthy();
    expect(checkSurgeXt).toHaveBeenCalledTimes(2);

    // The transition re-verifies the synth. A real failed verification leaves the user on Surge.
    checkSurgeXt.mockRejectedValueOnce(new Error('Verification request failed'));
    await act(async () => jest.advanceTimersByTime(1500));
    expect((await screen.findByRole('alert')).textContent).toContain('Select Check Again to retry');
    checkSurgeXt.mockResolvedValue(ready);
    await act(async () => fireEvent.click(checkAgain()));
    await act(async () => jest.advanceTimersByTime(1500));
    expect(screen.getByRole('heading', { name: 'Sound presets are ready!' })).toBeTruthy();
  } finally {
    jest.useRealTimers();
  }
});

it('goes on without Surge XT when the built-in synth is there, even if the Surge check fails', async () => {
  for (const status of [missing, { ...missing, error: 'The status handler failed' }]) {
    const { checkSurgeXt } = renderLinuxWizard(jest.fn<Promise<SurgeStatus>, []>().mockResolvedValue({ ...status, builtInDefault: true }));
    await screen.findByRole('heading', { name: 'Setup complete!' });
    expect(checkSurgeXt).toHaveBeenCalled();
    expect(screen.queryByText(/Surge XT/)).toBeNull();
    cleanup();
  }
});
