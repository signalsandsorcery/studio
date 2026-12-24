import React, { useState, useEffect, useRef } from 'react';
import { CheckCircle, Download, Loader2, Music, AlertCircle } from 'lucide-react';
import { WizardStepProps } from './types';
import { plainError } from '../../../shared/plain-error';

interface InstallProgressData {
  message: string;
  error?: boolean;
}

const LINUX_SURGE_DOWNLOADS = 'https://surge-synthesizer.github.io/downloads/';

export const SurgeStep: React.FC<WizardStepProps> = ({
  onNext,
  dependencyStatus,
  refreshStatus
}) => {
  const [installProgress, setInstallProgress] = useState<string>('');
  const [installError, setInstallError] = useState<string>('');
  const [downloadFailed, setDownloadFailed] = useState(false);
  const [checkingAgain, setCheckingAgain] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);
  const installTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const installingRef = useRef<boolean>(false);
  const lastInstallerBusy = useRef<boolean | null>(null);
  const { surge } = dependencyStatus;
  const linux = window.electronAPI?.setup?.linuxSurgeSetup === true;
  const checkProblem = linux && (checkFailed || surge.error !== undefined);
  const ready = surge.installed && (!linux || (surge.loadable === true && !checkProblem));

  // Keep ref in sync with props for use in timeout callback
  useEffect(() => {
    installingRef.current = surge.installing;
  }, [surge.installing]);

  // Auto-advance if already installed
  useEffect(() => {
    if (ready && !surge.checking && !surge.installing) {
      const timer = setTimeout(() => {
        onNext();
      }, 1500);
      return () => clearTimeout(timer);
    }
  }, [ready, surge.checking, surge.installing, onNext]);

  // Listen for install progress
  useEffect(() => {
    if (!window.electronAPI?.surge) return;

    const cleanupProgress = window.electronAPI.surge.onInstallProgress((data: InstallProgressData) => {
      // Check if this is an error message
      if (data.error || data.message.startsWith('ERROR:')) {
        const errorMsg = data.message.replace(/^ERROR:\s*/, '');
        setInstallError(plainError(errorMsg));
      } else {
        setInstallProgress(data.message);
      }
    });

    const cleanupStatus = window.electronAPI.surge.onStatusUpdate((status: {
      installed: boolean;
      error?: string;
      installing?: boolean;
      installNotice?: string;
    }) => {
      if (status.error) {
        setInstallError(plainError(status.error));
      }
      if (linux && !status.installing) {
        setInstallError(status.error ? plainError(status.error) : '');
        setInstallProgress(status.installNotice ?? '');
      }
      if (linux && typeof status.installing === 'boolean') {
        const afterSurgeInstall = (lastInstallerBusy.current ?? installingRef.current) && !status.installing;
        lastInstallerBusy.current = status.installing;
        void refreshStatus({ afterSurgeInstall });
      } else {
        void refreshStatus();
      }
    });

    return () => {
      cleanupProgress();
      cleanupStatus();
    };
  }, [refreshStatus, linux]);

  // Clear timeout when component unmounts or installation completes
  useEffect(() => {
    if (!surge.installing && installTimeoutRef.current) {
      clearTimeout(installTimeoutRef.current);
      installTimeoutRef.current = null;
    }

    return () => {
      if (installTimeoutRef.current) {
        clearTimeout(installTimeoutRef.current);
      }
    };
  }, [surge.installing]);

  const handleInstall = (): void => {
    setInstallError('');
    setInstallProgress('Starting installation...');

    // Clear any existing timeout
    if (installTimeoutRef.current) {
      clearTimeout(installTimeoutRef.current);
    }

    // Set a timeout in case the installation hangs (2 minutes warning)
    installTimeoutRef.current = setTimeout(() => {
      if (installingRef.current) {
        // After 2 minutes, show a helpful warning but don't error yet
        // The main process has its own 3-minute hard timeout
        setInstallProgress('Installation is taking longer than expected. Check for password dialogs...');
      }
    }, 120000); // 2 minutes

    window.electronAPI?.surge?.install();
  };

  const handleRetry = (): void => {
    setInstallError('');
    setInstallProgress('');
    handleInstall();
  };

  const openLinuxDownload = async (): Promise<void> => {
    setDownloadFailed(false);
    try {
      await window.electronAPI.shell.openExternal(LINUX_SURGE_DOWNLOADS);
    } catch {
      setDownloadFailed(true);
    }
  };

  const checkLinuxAgain = async (): Promise<void> => {
    setCheckingAgain(true);
    setCheckFailed(false);
    try {
      await refreshStatus();
    } catch {
      setCheckFailed(true);
    } finally {
      setCheckingAgain(false);
    }
  };

  // Ready state
  if (ready && !surge.checking && !surge.installing) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px] text-center px-8">
        <div className="mb-6 p-4 bg-sas-accent/20 rounded-full">
          <CheckCircle className="w-12 h-12 text-sas-accent" />
        </div>
        <h2 className="text-2xl font-bold text-sas-text mb-3">
          Your sound engine is ready!
        </h2>
        <p className="text-sas-muted mb-4">
          Surge XT is installed and ready to create amazing sounds.
        </p>
        <div className="flex items-center gap-2 text-sas-accent">
          <Loader2 className="w-4 h-4 animate-spin" />
          <span className="text-sm">Moving to next step...</span>
        </div>
      </div>
    );
  }

  if (linux) {
    const needsVerification = checkProblem || surge.installed;
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px] text-center px-8 py-8">
        <h2 className="text-2xl font-bold text-sas-text mb-3">
          {needsVerification ? 'Verify Surge XT' : 'Install Surge XT'}
        </h2>
        {checkProblem ? (
          <p role="alert" className="text-sas-danger mb-4">Studio could not check for Surge XT. Select Check Again to retry.</p>
        ) : surge.installed ? (
          <p className="text-sas-muted mb-4">Studio found Surge XT. Select Check Again to rescan for the VST3 instrument.</p>
        ) : (
          <>
            <ol className="list-decimal list-inside text-left space-y-3 mb-4 max-w-lg text-sas-muted">
              <li>
                <button className="text-sas-accent underline" onClick={() => void openLinuxDownload()}>
                  Download Surge XT 1.3.4 for Ubuntu (x86-64)
                </button>
                <p>Choose the Linux .deb, including when Studio runs as an AppImage.</p>
              </li>
              <li>
                <button className="text-sas-accent underline" disabled={surge.installing || checkingAgain} onClick={handleInstall}>
                  Open Package Installer
                </button>
                <p>Select the downloaded .deb and finish installing it. If you cancel or the installer does not open, try again or open the .deb in Ubuntu’s package manager.</p>
              </li>
              <li>Return to Studio and select Check Again.</li>
            </ol>
            {downloadFailed && (
              <p role="alert" className="text-sas-danger mb-4">Could not open the download page. Open {LINUX_SURGE_DOWNLOADS} in your browser.</p>
            )}
          </>
        )}
        {installError ? <p role="alert" className="text-sas-danger mb-4">{installError}</p> :
          installProgress && <p role="status" className="text-sas-muted mb-4">{installProgress}</p>}
        <button className="px-6 py-3 bg-sas-accent text-sas-bg rounded-lg" disabled={surge.installing || checkingAgain} onClick={() => void checkLinuxAgain()}>
          {checkingAgain ? 'Checking…' : 'Check Again'}
        </button>
      </div>
    );
  }

  // Installing state
  if (surge.installing) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px] text-center px-8 py-8">
        {/* Icon */}
        <div className="mb-6 p-4 bg-sas-accent/20 rounded-full">
          <Music className="w-12 h-12 text-sas-accent" />
        </div>

        <h2 className="text-2xl font-bold text-sas-text mb-3">
          Installing your sound engine...
        </h2>

        <p className="text-sas-muted mb-4 max-w-md">
          This gives you thousands of professional sounds - synths, pads, basses, and more!
        </p>

        {/* Progress indicator */}
        <div className="bg-sas-panel-alt border border-sas-border rounded-lg p-4 max-w-md w-full">
          <div className="flex items-center gap-3">
            <Loader2 className="w-5 h-5 text-sas-accent animate-spin flex-shrink-0" />
            <p className="text-sm text-sas-text">{installProgress || 'Preparing download...'}</p>
          </div>
        </div>

        <p className="text-xs text-sas-muted mt-4">
          This download is about 150MB and takes 1-2 minutes
        </p>

        {/* Password note */}
        <div className="mt-4 bg-yellow-500/10 border border-yellow-500/30 rounded-lg p-3 max-w-md">
          <p className="text-sm text-yellow-500">
            <span className="font-semibold">Note:</span> Your Mac may ask for your password to complete the installation.
          </p>
        </div>
      </div>
    );
  }

  // Error state
  if (installError) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px] text-center px-8">
        <div className="mb-6 p-4 bg-sas-danger/20 rounded-full">
          <AlertCircle className="w-12 h-12 text-sas-danger" />
        </div>

        <h2 className="text-2xl font-bold text-sas-text mb-3">
          Hmm, something went wrong
        </h2>

        <p className="text-sas-muted mb-4 max-w-md">
          Don&apos;t worry - this happens sometimes. Let&apos;s try again!
        </p>

        <div className="bg-sas-danger/10 border border-sas-danger/30 rounded-lg p-4 max-w-md mb-6">
          <p className="text-sm text-sas-danger">{installError}</p>
        </div>

        <button
          onClick={handleRetry}
          className="flex items-center gap-2 px-6 py-3 bg-sas-accent text-sas-bg font-semibold rounded-lg hover:bg-sas-accent-soft transition-colors mb-4"
        >
          Try Again
        </button>

        <a
          href="https://surge-synthesizer.github.io/"
          target="_blank"
          rel="noopener noreferrer"
          className="text-sm text-sas-accent hover:text-sas-accent-soft"
        >
          Or download manually from surge-synthesizer.github.io
        </a>
      </div>
    );
  }

  // Not installed state - show install button
  return (
    <div className="flex flex-col items-center justify-center min-h-[400px] text-center px-8">
      {/* Icon */}
      <div className="mb-6 p-4 bg-sas-panel-alt border border-sas-border rounded-full">
        <Music className="w-12 h-12 text-sas-accent" />
      </div>

      {/* Headline */}
      <h2 className="text-2xl font-bold text-sas-text mb-3">
        Now let&apos;s add your sound engine
      </h2>

      {/* Friendly explanation */}
      <p className="text-sas-muted max-w-md mb-6">
        This gives you thousands of professional sounds - synths, pads, basses, and more!
      </p>

      {/* Install button */}
      <button
        onClick={handleInstall}
        className="flex items-center gap-2 px-6 py-3 bg-sas-accent text-sas-bg font-semibold rounded-lg hover:bg-sas-accent-soft transition-colors mb-4"
      >
        <Download className="w-5 h-5" />
        Install Sound Engine
      </button>

      {/* Size note */}
      <p className="text-xs text-sas-muted">
        About 150MB download • Takes 1-2 minutes
      </p>
    </div>
  );
};

export default SurgeStep;
