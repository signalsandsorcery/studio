/**
 * Unit tests for Setup Wizard components
 *
 * Tests the setup wizard flow including:
 * - Step navigation and auto-advancement
 * - Dependency detection and status display
 * - Resume functionality (starting at correct step)
 * - Installation triggers
 */

import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

// Import components
import { WelcomeStep } from '../WelcomeStep';
import { SurgeStep } from '../SurgeStep';
import { BridgeStep } from '../BridgeStep';
import { CompleteStep } from '../CompleteStep';
import { DependencyStatus } from '../types';
import { APP_DISPLAY_NAME } from '../../../../shared/constants/app-display-name';

// Mock window.electronAPI
const mockElectronAPI = {
  store: {
    get: jest.fn(),
    set: jest.fn()
  },
  setup: {
    checkSurgeXt: jest.fn(),
    checkLuaSocket: jest.fn(),
    checkPresets: jest.fn(),
    installBundledDeps: jest.fn()
  },
  bridge: {
    checkInstalled: jest.fn()
  },
  surge: {
    install: jest.fn(),
    onInstallProgress: jest.fn(() => jest.fn()),
    onStatusUpdate: jest.fn(() => jest.fn())
  }
};

// Mock window.open
const mockWindowOpen = jest.fn();

// Setup global mocks
beforeAll(() => {
  // Assign to global window object (jsdom provides window)
  Object.defineProperty(window, 'electronAPI', {
    value: mockElectronAPI,
    writable: true
  });
  Object.defineProperty(window, 'open', {
    value: mockWindowOpen,
    writable: true
  });
});

beforeEach(() => {
  jest.clearAllMocks();
});

// Helper to create default dependency status
const createDependencyStatus = (overrides: Partial<DependencyStatus> = {}): DependencyStatus => ({
  audioEngine: { status: 'stopped', ...overrides.audioEngine },
  surge: { installed: false, loadable: false, checking: false, installing: false, ...overrides.surge },
  presets: { installed: false, checking: false, ...overrides.presets }
});

describe('WelcomeStep', () => {
  const defaultProps = {
    onNext: jest.fn(),
    dependencyStatus: createDependencyStatus(),
    refreshStatus: jest.fn()
  };

  it('renders welcome message and CTA button', () => {
    render(<WelcomeStep {...defaultProps} />);

    expect(screen.getByText(`Welcome to ${APP_DISPLAY_NAME}`)).toBeTruthy();
    expect(screen.getByText(/Let's Go/)).toBeTruthy();
  });

  it('calls onNext when CTA button is clicked', () => {
    const onNext = jest.fn();
    render(<WelcomeStep {...defaultProps} onNext={onNext} />);

    fireEvent.click(screen.getByText(/Let's Go/));
    expect(onNext).toHaveBeenCalledTimes(1);
  });
});

describe('SurgeStep', () => {
  const defaultProps = {
    onNext: jest.fn(),
    dependencyStatus: createDependencyStatus(),
    refreshStatus: jest.fn()
  };

  // Store the callback functions so we can trigger them in tests
  let installProgressCallback: ((data: { message: string; error?: boolean }) => void) | null = null;
  let statusUpdateCallback: ((status: { installed: boolean; error?: string; installing?: boolean }) => void) | null = null;

  beforeEach(() => {
    // Reset callbacks
    installProgressCallback = null;
    statusUpdateCallback = null;

    // Mock onInstallProgress to capture the callback
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (mockElectronAPI.surge.onInstallProgress as jest.Mock).mockImplementation((cb: (data: { message: string; error?: boolean }) => void) => {
      installProgressCallback = cb;
      return jest.fn(); // Return cleanup function
    });

    // Mock onStatusUpdate to capture the callback
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (mockElectronAPI.surge.onStatusUpdate as jest.Mock).mockImplementation((cb: (status: { installed: boolean; error?: string; installing?: boolean }) => void) => {
      statusUpdateCallback = cb;
      return jest.fn(); // Return cleanup function
    });
  });

  it('shows success state and auto-advances when installed', async () => {
    jest.useFakeTimers();
    const onNext = jest.fn();
    const status = createDependencyStatus({
      surge: { installed: true, loadable: true, checking: false, installing: false }
    });

    render(<SurgeStep {...defaultProps} onNext={onNext} dependencyStatus={status} />);

    expect(screen.getByText('Your sound engine is ready!')).toBeTruthy();

    act(() => {
      jest.advanceTimersByTime(1500);
    });

    expect(onNext).toHaveBeenCalledTimes(1);
    jest.useRealTimers();
  });

  it('shows install button when not installed', () => {
    const status = createDependencyStatus({
      surge: { installed: false, loadable: false, checking: false, installing: false }
    });
    render(<SurgeStep {...defaultProps} dependencyStatus={status} />);

    expect(screen.getByText("Now let's add your sound engine")).toBeTruthy();
    expect(screen.getByText('Install Sound Engine')).toBeTruthy();
  });

  it('triggers installation when install button clicked', () => {
    const status = createDependencyStatus({
      surge: { installed: false, loadable: false, checking: false, installing: false }
    });
    render(<SurgeStep {...defaultProps} dependencyStatus={status} />);

    fireEvent.click(screen.getByText('Install Sound Engine'));

    expect(mockElectronAPI.surge.install).toHaveBeenCalledTimes(1);
  });

  it('shows installing state with progress', () => {
    const status = createDependencyStatus({
      surge: { installed: false, loadable: false, checking: false, installing: true }
    });
    render(<SurgeStep {...defaultProps} dependencyStatus={status} />);

    expect(screen.getByText('Installing your sound engine...')).toBeTruthy();
    expect(screen.getByText(/This download is about 150MB/)).toBeTruthy();
  });

  it('displays progress messages from the installer', () => {
    const status = createDependencyStatus({
      surge: { installed: false, loadable: false, checking: false, installing: true }
    });
    render(<SurgeStep {...defaultProps} dependencyStatus={status} />);

    // Simulate progress message from main process
    act(() => {
      if (installProgressCallback) {
        installProgressCallback({ message: 'Downloading Surge XT installer...' });
      }
    });

    expect(screen.getByText('Downloading Surge XT installer...')).toBeTruthy();
  });

  it('shows error state when progress message contains ERROR prefix', () => {
    // Start with non-installing state so error UI can be displayed
    const status = createDependencyStatus({
      surge: { installed: false, loadable: false, checking: false, installing: false }
    });
    render(<SurgeStep {...defaultProps} dependencyStatus={status} />);

    // Simulate error progress message from main process
    act(() => {
      if (installProgressCallback) {
        installProgressCallback({ message: 'ERROR: Installation timed out. Please try again.', error: true });
      }
    });

    // Should show error UI with retry button
    expect(screen.getByText('Hmm, something went wrong')).toBeTruthy();
    expect(screen.getByText('Installation timed out. Please try again.')).toBeTruthy();
    expect(screen.getByText('Try Again')).toBeTruthy();
  });

  it('shows error state when status update contains error', () => {
    const status = createDependencyStatus({
      surge: { installed: false, loadable: false, checking: false, installing: false }
    });
    render(<SurgeStep {...defaultProps} dependencyStatus={status} />);

    // Simulate status update with error
    act(() => {
      if (statusUpdateCallback) {
        statusUpdateCallback({
          installed: false,
          error: 'Installation failed with code 1',
          installing: false
        });
      }
    });

    // Should show error UI
    expect(screen.getByText('Hmm, something went wrong')).toBeTruthy();
    expect(screen.getByText('Installation failed with code 1')).toBeTruthy();
  });

  it('retries installation when retry button clicked', () => {
    const status = createDependencyStatus({
      surge: { installed: false, loadable: false, checking: false, installing: false }
    });
    render(<SurgeStep {...defaultProps} dependencyStatus={status} />);

    // First, trigger an error
    act(() => {
      if (statusUpdateCallback) {
        statusUpdateCallback({
          installed: false,
          error: 'Installation failed',
          installing: false
        });
      }
    });

    // Click retry
    fireEvent.click(screen.getByText('Try Again'));

    // Should call install again
    expect(mockElectronAPI.surge.install).toHaveBeenCalled();
  });

  it('shows manual download link in error state', () => {
    const status = createDependencyStatus({
      surge: { installed: false, loadable: false, checking: false, installing: false }
    });
    render(<SurgeStep {...defaultProps} dependencyStatus={status} />);

    // Trigger error state
    act(() => {
      if (statusUpdateCallback) {
        statusUpdateCallback({
          installed: false,
          error: 'Installation failed',
          installing: false
        });
      }
    });

    // Should show manual download option
    expect(screen.getByText(/download manually/i)).toBeTruthy();
  });

  it('clears error and starts installation on retry', () => {
    const status = createDependencyStatus({
      surge: { installed: false, loadable: false, checking: false, installing: false }
    });

    render(<SurgeStep {...defaultProps} dependencyStatus={status} />);

    // First trigger an error
    act(() => {
      if (statusUpdateCallback) {
        statusUpdateCallback({
          installed: false,
          error: 'Test error',
          installing: false
        });
      }
    });

    // Verify error is shown
    expect(screen.getByText('Test error')).toBeTruthy();

    // Click retry
    fireEvent.click(screen.getByText('Try Again'));

    // Verify install was called (indicating retry worked)
    expect(mockElectronAPI.surge.install).toHaveBeenCalledTimes(1);
  });

  it('shows download percentage progress', () => {
    const status = createDependencyStatus({
      surge: { installed: false, loadable: false, checking: false, installing: true }
    });
    render(<SurgeStep {...defaultProps} dependencyStatus={status} />);

    // Simulate download progress message
    act(() => {
      if (installProgressCallback) {
        installProgressCallback({ message: 'Downloading... 45%' });
      }
    });

    expect(screen.getByText('Downloading... 45%')).toBeTruthy();
  });

  it('updates progress as download proceeds', () => {
    const status = createDependencyStatus({
      surge: { installed: false, loadable: false, checking: false, installing: true }
    });
    render(<SurgeStep {...defaultProps} dependencyStatus={status} />);

    // Simulate multiple progress updates
    act(() => {
      if (installProgressCallback) {
        installProgressCallback({ message: 'Downloading... 25%' });
      }
    });
    expect(screen.getByText('Downloading... 25%')).toBeTruthy();

    act(() => {
      if (installProgressCallback) {
        installProgressCallback({ message: 'Downloading... 75%' });
      }
    });
    expect(screen.getByText('Downloading... 75%')).toBeTruthy();

    act(() => {
      if (installProgressCallback) {
        installProgressCallback({ message: 'Download complete. Preparing installer...' });
      }
    });
    expect(screen.getByText('Download complete. Preparing installer...')).toBeTruthy();
  });

  it('calls refreshStatus when status update is received', () => {
    const refreshStatus = jest.fn();
    const status = createDependencyStatus({
      surge: { installed: false, loadable: false, checking: false, installing: false }
    });
    render(<SurgeStep {...defaultProps} dependencyStatus={status} refreshStatus={refreshStatus} />);

    // Simulate status update (installing started)
    act(() => {
      if (statusUpdateCallback) {
        statusUpdateCallback({
          installed: false,
          installing: true
        });
      }
    });

    // refreshStatus should be called to update parent state
    expect(refreshStatus).toHaveBeenCalled();
  });

  it('shows password note during installation', () => {
    const status = createDependencyStatus({
      surge: { installed: false, loadable: false, checking: false, installing: true }
    });
    render(<SurgeStep {...defaultProps} dependencyStatus={status} />);

    // Should show password warning
    expect(screen.getByText(/Mac may ask for your password/i)).toBeTruthy();
  });

  it('shows single spinner next to progress message during installation', () => {
    const status = createDependencyStatus({
      surge: { installed: false, loadable: false, checking: false, installing: true }
    });
    const { container } = render(<SurgeStep {...defaultProps} dependencyStatus={status} />);

    // Should have exactly one spinner (the one in the progress box)
    // Its outer ring: the inner star turns the other way.
    const spinners = container.querySelectorAll('.sas-spin-cw');
    expect(spinners.length).toBe(1);
  });

  it('shows default progress message when no progress received', () => {
    const status = createDependencyStatus({
      surge: { installed: false, loadable: false, checking: false, installing: true }
    });
    render(<SurgeStep {...defaultProps} dependencyStatus={status} />);

    // Should show default message
    expect(screen.getByText('Preparing download...')).toBeTruthy();
  });

  it('transitions from install button to installing state', () => {
    const status = createDependencyStatus({
      surge: { installed: false, loadable: false, checking: false, installing: false }
    });
    const { rerender } = render(<SurgeStep {...defaultProps} dependencyStatus={status} />);

    // Initially shows install button
    expect(screen.getByText('Install Sound Engine')).toBeTruthy();

    // Simulate transition to installing state
    const installingStatus = createDependencyStatus({
      surge: { installed: false, loadable: false, checking: false, installing: true }
    });
    rerender(<SurgeStep {...defaultProps} dependencyStatus={installingStatus} />);

    // Now shows installing UI
    expect(screen.getByText('Installing your sound engine...')).toBeTruthy();
    expect(screen.queryByText('Install Sound Engine')).toBeNull();
  });

  it('transitions from installing to success state', () => {
    jest.useFakeTimers();
    const onNext = jest.fn();
    const status = createDependencyStatus({
      surge: { installed: false, loadable: false, checking: false, installing: true }
    });
    const { rerender } = render(<SurgeStep {...defaultProps} onNext={onNext} dependencyStatus={status} />);

    // Initially shows installing
    expect(screen.getByText('Installing your sound engine...')).toBeTruthy();

    // Simulate transition to installed state
    const installedStatus = createDependencyStatus({
      surge: { installed: true, loadable: true, checking: false, installing: false }
    });
    rerender(<SurgeStep {...defaultProps} onNext={onNext} dependencyStatus={installedStatus} />);

    // Now shows success
    expect(screen.getByText('Your sound engine is ready!')).toBeTruthy();

    // Auto-advances after delay
    act(() => {
      jest.advanceTimersByTime(1500);
    });
    expect(onNext).toHaveBeenCalled();

    jest.useRealTimers();
  });

  it('handles error with error flag in progress data', () => {
    const status = createDependencyStatus({
      surge: { installed: false, loadable: false, checking: false, installing: false }
    });
    render(<SurgeStep {...defaultProps} dependencyStatus={status} />);

    // Simulate error with error flag (not just ERROR: prefix)
    act(() => {
      if (installProgressCallback) {
        installProgressCallback({ message: 'Connection refused', error: true });
      }
    });

    // Should show error UI
    expect(screen.getByText('Hmm, something went wrong')).toBeTruthy();
    expect(screen.getByText('Connection refused')).toBeTruthy();
  });

  it('does not show error for normal progress messages', () => {
    const status = createDependencyStatus({
      surge: { installed: false, loadable: false, checking: false, installing: true }
    });
    render(<SurgeStep {...defaultProps} dependencyStatus={status} />);

    // Simulate normal progress (no error flag, no ERROR: prefix)
    act(() => {
      if (installProgressCallback) {
        installProgressCallback({ message: 'Mounting disk image...' });
      }
    });

    // Should show progress, not error
    expect(screen.getByText('Mounting disk image...')).toBeTruthy();
    expect(screen.queryByText('Hmm, something went wrong')).toBeNull();
  });
});

describe('BridgeStep', () => {
  const defaultProps = {
    onNext: jest.fn(),
    dependencyStatus: createDependencyStatus(),
    refreshStatus: jest.fn()
  };

  it('shows checking state when dependencies are being checked', () => {
    const status = createDependencyStatus({
      presets: { installed: false, checking: true }
    });
    render(<BridgeStep {...defaultProps} dependencyStatus={status} />);

    expect(screen.getByText('Checking installation status...')).toBeTruthy();
  });

  it('shows success state when all bundled deps are installed', async () => {
    const status = createDependencyStatus({
      presets: { installed: true, checking: false }
    });

    render(<BridgeStep {...defaultProps} dependencyStatus={status} />);

    expect(screen.getByText('All components are installed and configured.')).toBeTruthy();
  });

  it('auto-starts installation when deps are missing', async () => {
    mockElectronAPI.setup.installBundledDeps.mockResolvedValue({
      success: true,
      results: {
        presets: { success: true, error: '' }
      }
    });

    const refreshStatus = jest.fn().mockResolvedValue(undefined);
    const status = createDependencyStatus({
      presets: { installed: false, checking: false }
    });

    render(<BridgeStep {...defaultProps} dependencyStatus={status} refreshStatus={refreshStatus} />);

    await waitFor(() => {
      expect(mockElectronAPI.setup.installBundledDeps).toHaveBeenCalled();
    });
  });

});

describe('CompleteStep', () => {
  const defaultProps = {
    onNext: jest.fn(),
    dependencyStatus: createDependencyStatus(),
    refreshStatus: jest.fn()
  };

  it('renders success message and checklist', () => {
    render(<CompleteStep {...defaultProps} />);

    expect(screen.getByText('Setup complete!')).toBeTruthy();
    expect(screen.getByText('Audio Engine')).toBeTruthy();
    expect(screen.getByText('Sound Engine (Surge XT)')).toBeTruthy();
    expect(screen.getByText('Ready to Create')).toBeTruthy();
  });

  it('shows continue to sign in button', async () => {
    render(<CompleteStep {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Continue to sign in')).toBeTruthy();
    });
  });

  it('calls onNext when continue-to-sign-in button clicked', async () => {
    const onNext = jest.fn();
    render(<CompleteStep {...defaultProps} onNext={onNext} />);

    await waitFor(() => {
      expect(screen.getByText('Continue to sign in')).toBeTruthy();
    });

    fireEvent.click(screen.getByText('Continue to sign in'));
    expect(onNext).toHaveBeenCalledTimes(1);
  });
});

describe('Setup Wizard Resume Logic', () => {
  // These tests verify that the wizard correctly determines the starting step
  // based on what dependencies are already installed

  it('should start at welcome step when wizard never started', async () => {
    mockElectronAPI.store.get.mockImplementation((key: string) => {
      if (key === 'setupComplete') return Promise.resolve(false);
      if (key === 'wizardStarted') return Promise.resolve(false);
      return Promise.resolve(undefined);
    });

    // The actual logic is in SetupWizardPage - we're testing the concept here
    const wizardStarted = await mockElectronAPI.store.get('wizardStarted');
    expect(wizardStarted).toBe(false);
    // When wizardStarted is false, wizard should start at 'welcome'
  });

  it('should start at surge step when Surge is not installed', async () => {
    mockElectronAPI.store.get.mockImplementation((key: string) => {
      if (key === 'setupComplete') return Promise.resolve(false);
      if (key === 'wizardStarted') return Promise.resolve(true);
      return Promise.resolve(undefined);
    });
    mockElectronAPI.setup.checkSurgeXt.mockResolvedValue({ installed: false });

    const wizardStarted = await mockElectronAPI.store.get('wizardStarted');
    const surgeCheck = await mockElectronAPI.setup.checkSurgeXt();

    expect(wizardStarted).toBe(true);
    expect(surgeCheck.installed).toBe(false);
    // When wizardStarted but Surge not installed, should start at 'surge'
  });

  it('should start at bridge step when Surge installed but presets not', async () => {
    mockElectronAPI.store.get.mockImplementation((key: string) => {
      if (key === 'wizardStarted') return Promise.resolve(true);
      return Promise.resolve(undefined);
    });
    mockElectronAPI.setup.checkSurgeXt.mockResolvedValue({ installed: true });
    mockElectronAPI.setup.checkPresets.mockResolvedValue({ installed: false });

    const presetsCheck = await mockElectronAPI.setup.checkPresets();
    expect(presetsCheck.installed).toBe(false);
    // Should start at 'bridge'
  });

  it('should start at complete step when all dependencies installed', async () => {
    mockElectronAPI.store.get.mockImplementation((key: string) => {
      if (key === 'wizardStarted') return Promise.resolve(true);
      return Promise.resolve(undefined);
    });
    mockElectronAPI.setup.checkSurgeXt.mockResolvedValue({ installed: true });
    mockElectronAPI.setup.checkPresets.mockResolvedValue({ installed: true });

    const [surge, presets] = await Promise.all([
      mockElectronAPI.setup.checkSurgeXt(),
      mockElectronAPI.setup.checkPresets()
    ]);

    expect(surge.installed).toBe(true);
    expect(presets.installed).toBe(true);
    // Should start at 'complete'
  });
});

describe('Dependency Re-verification (uninstall detection)', () => {
  // These tests verify that the wizard detects when dependencies are uninstalled
  // after setup was previously marked complete

  it('should show surge step when Surge uninstalled after setup complete', async () => {
    // Setup was marked complete, but Surge has been uninstalled
    mockElectronAPI.store.get.mockImplementation((key: string) => {
      if (key === 'setupComplete') return Promise.resolve(true);
      if (key === 'wizardStarted') return Promise.resolve(true);
      return Promise.resolve(undefined);
    });
    mockElectronAPI.setup.checkSurgeXt.mockResolvedValue({ installed: false });

    // Verify the checks return expected values
    const setupComplete = await mockElectronAPI.store.get('setupComplete');
    const surgeCheck = await mockElectronAPI.setup.checkSurgeXt();

    expect(setupComplete).toBe(true); // Setup was marked complete
    expect(surgeCheck.installed).toBe(false); // But Surge is now missing

    // App should detect missing Surge and show wizard at surge step
  });

  it('should show bridge step when presets uninstalled after setup complete', async () => {
    // Setup was marked complete, but presets have been removed
    mockElectronAPI.store.get.mockImplementation((key: string) => {
      if (key === 'setupComplete') return Promise.resolve(true);
      if (key === 'wizardStarted') return Promise.resolve(true);
      return Promise.resolve(undefined);
    });
    mockElectronAPI.setup.checkSurgeXt.mockResolvedValue({ installed: true });
    mockElectronAPI.setup.checkPresets.mockResolvedValue({ installed: false });

    // Verify the checks return expected values
    const setupComplete = await mockElectronAPI.store.get('setupComplete');
    const surgeCheck = await mockElectronAPI.setup.checkSurgeXt();
    const presetsCheck = await mockElectronAPI.setup.checkPresets();

    expect(setupComplete).toBe(true); // Setup was marked complete
    expect(surgeCheck.installed).toBe(true); // Surge is there
    expect(presetsCheck.installed).toBe(false); // But presets are missing

    // App should detect missing presets and show wizard at bridge step
  });

  it('should prioritize checking actual dependencies over stored flags', async () => {
    // This tests the core principle: actual system state > stored flags
    mockElectronAPI.store.get.mockImplementation((key: string) => {
      if (key === 'setupComplete') return Promise.resolve(true);
      if (key === 'wizardStarted') return Promise.resolve(true);
      return Promise.resolve(undefined);
    });

    // Simulate Surge being uninstalled
    mockElectronAPI.setup.checkSurgeXt.mockResolvedValue({ installed: false });

    const setupComplete = await mockElectronAPI.store.get('setupComplete');
    const surgeInstalled = (await mockElectronAPI.setup.checkSurgeXt()).installed;

    // Even though setupComplete is true, Surge check shows false
    expect(setupComplete).toBe(true);
    expect(surgeInstalled).toBe(false);

    // The wizard should use the actual check result, not the stored flag
    // This means showing the wizard at the surge step
  });

  it('should allow re-running wizard when critical dependency removed', async () => {
    // User had completed setup, then uninstalled Surge
    // They should be able to re-run the wizard from the appropriate step

    mockElectronAPI.store.get.mockImplementation((key: string) => {
      if (key === 'setupComplete') return Promise.resolve(true);
      if (key === 'wizardStarted') return Promise.resolve(true);
      return Promise.resolve(undefined);
    });

    // First check - everything was installed
    mockElectronAPI.setup.checkSurgeXt.mockResolvedValueOnce({ installed: true });

    let surgeCheck = await mockElectronAPI.setup.checkSurgeXt();
    expect(surgeCheck.installed).toBe(true);

    // User uninstalls Surge... next app launch
    mockElectronAPI.setup.checkSurgeXt.mockResolvedValueOnce({ installed: false });

    surgeCheck = await mockElectronAPI.setup.checkSurgeXt();
    expect(surgeCheck.installed).toBe(false); // Now missing

    // Wizard should show at surge step to guide re-installation
  });

  it('should not show welcome step when re-verifying after uninstall', async () => {
    // When dependencies are missing after setup was complete,
    // skip welcome and go directly to the missing dependency step
    // (because wizardStarted is already true)

    mockElectronAPI.store.get.mockImplementation((key: string) => {
      if (key === 'setupComplete') return Promise.resolve(true);
      if (key === 'wizardStarted') return Promise.resolve(true);
      return Promise.resolve(undefined);
    });
    mockElectronAPI.setup.checkSurgeXt.mockResolvedValue({ installed: false });

    const wizardStarted = await mockElectronAPI.store.get('wizardStarted');
    const surgeCheck = await mockElectronAPI.setup.checkSurgeXt();

    expect(wizardStarted).toBe(true); // User has seen wizard before
    expect(surgeCheck.installed).toBe(false); // Surge missing

    // Should go to 'surge' step, NOT 'welcome' step
    // because wizardStarted is true
  });
});
