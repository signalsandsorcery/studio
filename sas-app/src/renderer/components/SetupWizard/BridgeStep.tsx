import React, { useState, useEffect } from 'react';
import { CheckCircle, AlertCircle } from 'lucide-react';
import { WizardStepProps } from './types';
import { plainError } from '../../../shared/plain-error';
import { ArcaneSpinner } from '../ArcaneSpinner';
import { ArcanePresetsIcon } from '../ArcaneIcons';

type InstallPhase = 'idle' | 'installing' | 'complete' | 'error';

export const BridgeStep: React.FC<WizardStepProps> = ({
  onNext,
  dependencyStatus,
  refreshStatus
}) => {
  const [installPhase, setInstallPhase] = useState<InstallPhase>('idle');
  const [installError, setInstallError] = useState<string>('');

  const { presets } = dependencyStatus;

  // Check if presets are already installed
  const presetsInstalled = presets.installed;
  const stillChecking = presets.checking;

  // Auto-start installation if not already installed
  useEffect(() => {
    if (!stillChecking && !presetsInstalled && installPhase === 'idle') {
      startInstallation();
    }
  }, [stillChecking, presetsInstalled, installPhase]);

  // Auto-advance if everything is installed
  useEffect(() => {
    if (presetsInstalled && !stillChecking && installPhase !== 'error') {
      // Auto-advance after delay
      const timer = setTimeout(() => {
        onNext();
      }, 1500);
      return () => clearTimeout(timer);
    }
  }, [presetsInstalled, stillChecking, installPhase, onNext]);

  const startInstallation = async (): Promise<void> => {
    setInstallPhase('installing');
    setInstallError('');

    try {
      // Add timeout to prevent hanging forever
      const timeoutMs = 60000; // 60 seconds
      const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('Installation timed out after 60 seconds. Please try again.')), timeoutMs);
      });

      const result = await Promise.race([
        window.electronAPI.setup.installBundledDeps(),
        timeoutPromise
      ]);

      if (result.success) {
        setInstallPhase('complete');
        await refreshStatus();
      } else {
        setInstallPhase('error');
        // Build a friendly error message
        const results = result.results as { presets?: { success: boolean; error: string } };
        if (results?.presets && !results.presets.success) {
          setInstallError(`The sound presets were not installed. ${plainError(results.presets.error)}`);
        } else {
          setInstallError('Installation failed. Please try again.');
        }
      }
    } catch (error) {
      setInstallPhase('error');
      const errorMessage = error instanceof Error ? error.message : String(error);
      setInstallError(plainError(errorMessage));
    }
  };

  const handleRetry = (): void => {
    setInstallPhase('idle');
    startInstallation();
  };

  // Checking state
  if (stillChecking) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px] text-center px-8">
        <ArcaneSpinner size="lg" className="mb-6" />
        <h2 className="font-display text-xl text-sas-text tracking-wide">
          Checking installation status...
        </h2>
      </div>
    );
  }

  // Already installed - auto-advancing
  if (presetsInstalled) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px] text-center px-8">
        <div className="mb-6 p-4 bg-sas-accent/15 border border-sas-accent/35 rounded-full">
          <CheckCircle className="w-12 h-12 text-sas-accent" />
        </div>
        <h2 className="font-display text-2xl text-sas-text tracking-wide mb-3">
          Sound presets are ready!
        </h2>
        <p className="text-sas-muted mb-4">
          All components are installed and configured.
        </p>
        <div className="flex items-center gap-2.5 text-sas-accent">
          <ArcaneSpinner size="xs" />
          <span className="text-sm">Moving to next step...</span>
        </div>
      </div>
    );
  }

  // Error state
  if (installPhase === 'error') {
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px] text-center px-8">
        <div className="mb-6 p-4 bg-sas-danger/15 border border-sas-danger/35 rounded-full">
          <AlertCircle className="w-12 h-12 text-sas-danger" />
        </div>

        <h2 className="font-display text-2xl text-sas-text tracking-wide mb-3">
          Something went wrong
        </h2>

        <p className="text-sas-muted mb-4 max-w-md">
          We couldn&apos;t install the sound presets. Let&apos;s try again.
        </p>

        {installError && (
          <div className="bg-sas-danger/10 border border-sas-danger/30 rounded-md p-4 max-w-md mb-6 text-left">
            <pre className="text-sm text-sas-danger whitespace-pre-wrap">{installError}</pre>
          </div>
        )}

        <button
          onClick={handleRetry}
          className="flex items-center gap-2 px-6 py-3 bg-sas-accent text-sas-bg font-semibold rounded-md hover:bg-sas-accent-hover transition-colors"
        >
          Try Again
        </button>
      </div>
    );
  }

  // Installing state
  return (
    <div className="flex flex-col items-center justify-center min-h-[400px] text-center px-8">
      {/* Bespoke Grimoire Presets Medallion */}
      <div className="mb-6 relative">
        <div className="p-3.5 bg-sas-panel-alt/90 border border-sas-brass/35 rounded-full shadow-[0_0_24px_rgba(125,227,180,0.14)]">
          <ArcanePresetsIcon size={52} />
        </div>
      </div>

      <h2 className="font-display text-2xl text-sas-text tracking-wide mb-3">
        Installing sound presets...
      </h2>

      <p className="text-sas-muted max-w-md mb-6">
        Setting up the sounds for music generation. Just a few seconds!
      </p>

      {/* Progress indicator */}
      <div className="bg-sas-panel-alt border border-sas-border rounded-md p-4 max-w-md w-full">
        <div className="flex items-center gap-3">
          <ArcaneSpinner size="sm" />
          <span className="text-sm text-sas-text">
            Installing Surge XT presets...
          </span>
        </div>
      </div>

      <p className="text-xs text-sas-muted mt-4">
        This usually takes just a few seconds
      </p>
    </div>
  );
};

export default BridgeStep;
