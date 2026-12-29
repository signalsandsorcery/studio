import React, { useState, useEffect } from 'react';
import { CheckCircle, Volume2, AlertCircle, RefreshCw } from 'lucide-react';
import { WizardStepProps } from './types';
import { APP_DISPLAY_NAME } from '../../../shared/constants/app-display-name';
import { plainError } from '../../../shared/plain-error';
import { ArcaneSpinner } from '../ArcaneSpinner';
import { ArcaneEngineIcon } from '../ArcaneIcons';

export const AudioEngineStep: React.FC<WizardStepProps> = ({
  onNext,
  refreshStatus
}) => {
  const [status, setStatus] = useState<'checking' | 'running' | 'stopped' | 'error' | 'starting'>('checking');
  const [error, setError] = useState<string>('');

  // Check audio engine status
  const checkStatus = async (): Promise<void> => {
    setStatus('checking');
    setError('');

    try {
      const result = await window.electronAPI?.setup?.checkAudioEngine?.();
      if (result) {
        setStatus(result.status);
        if (result.error) {
          setError(plainError(result.error));
        }
      } else {
        setStatus('error');
        setError('Audio engine check not available');
      }
    } catch (err) {
      setStatus('error');
      setError(plainError(err, 'The audio engine could not be checked. Try again.'));
    }
  };

  // Start the audio engine
  const startEngine = async (): Promise<void> => {
    setStatus('starting');
    setError('');

    try {
      const result = await window.electronAPI?.setup?.startAudioEngine?.();
      if (result) {
        setStatus(result.status);
        if (result.error) {
          setError(plainError(result.error));
        }
        // Refresh parent status
        await refreshStatus();
      }
    } catch (err) {
      setStatus('error');
      setError(plainError(err, 'The audio engine did not start. Try again, or quit the app and open it again.'));
    }
  };

  // Check status on mount
  useEffect(() => {
    checkStatus();
  }, []);

  // Auto-advance if running
  useEffect(() => {
    if (status === 'running') {
      const timer = setTimeout(() => {
        onNext();
      }, 1500);
      return () => clearTimeout(timer);
    }
  }, [status, onNext]);

  // Running state - auto-advancing
  if (status === 'running') {
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px] text-center px-8">
        <div className="mb-6 p-4 bg-sas-accent/15 border border-sas-accent/35 rounded-full">
          <CheckCircle className="w-12 h-12 text-sas-accent" />
        </div>
        <h2 className="font-display text-2xl text-sas-text tracking-wide mb-3">
          Audio Engine is ready!
        </h2>
        <p className="text-sas-muted mb-4">
          The audio engine is running and ready for music production.
        </p>
        <div className="flex items-center gap-2.5 text-sas-accent">
          <ArcaneSpinner size="xs" />
          <span className="text-sm">Moving to next step...</span>
        </div>
      </div>
    );
  }

  // Checking state
  if (status === 'checking') {
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px] text-center px-8">
        <ArcaneSpinner size="lg" className="mb-6" />
        <h2 className="font-display text-xl text-sas-text tracking-wide">
          Checking Audio Engine...
        </h2>
      </div>
    );
  }

  // Starting state
  if (status === 'starting') {
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px] text-center px-8">
        <div className="mb-6 p-3.5 bg-sas-panel-alt/90 border border-sas-brass/35 rounded-full shadow-[0_0_24px_rgba(125,227,180,0.14)]">
          <ArcaneEngineIcon size={52} />
        </div>
        <h2 className="font-display text-2xl text-sas-text tracking-wide mb-3">
          Starting Audio Engine...
        </h2>
        <p className="text-sas-muted mb-4 max-w-md">
          Please wait while the audio engine initializes.
        </p>
        <div className="bg-sas-panel-alt border border-sas-border rounded-md p-4 max-w-md w-full">
          <div className="flex items-center gap-3">
            <ArcaneSpinner size="sm" />
            <p className="text-sm text-sas-text">Initializing audio system...</p>
          </div>
        </div>
      </div>
    );
  }

  // Error state
  if (status === 'error') {
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px] text-center px-8">
        <div className="mb-6 p-4 bg-sas-danger/15 border border-sas-danger/35 rounded-full">
          <AlertCircle className="w-12 h-12 text-sas-danger" />
        </div>
        <h2 className="font-display text-2xl text-sas-text tracking-wide mb-3">
          Audio Engine Issue
        </h2>
        <p className="text-sas-muted mb-4 max-w-md">
          There was a problem with the audio engine. Let&apos;s try to fix it.
        </p>
        {error && (
          <div className="bg-sas-danger/10 border border-sas-danger/30 rounded-md p-4 max-w-md mb-6">
            <p className="text-sm text-sas-danger">{error}</p>
          </div>
        )}
        <div className="flex gap-3">
          <button
            onClick={startEngine}
            className="flex items-center gap-2 px-6 py-3 bg-sas-accent text-sas-bg font-semibold rounded-md hover:bg-sas-accent-hover transition-colors"
          >
            <RefreshCw className="w-5 h-5" />
            Start Audio Engine
          </button>
        </div>
      </div>
    );
  }

  // Stopped state - show start button
  return (
    <div className="flex flex-col items-center justify-center min-h-[400px] text-center px-8">
      <div className="mb-6 p-3.5 bg-sas-panel-alt/90 border border-sas-brass/35 rounded-full shadow-[0_0_24px_rgba(224,169,88,0.12)]">
        <ArcaneEngineIcon size={52} />
      </div>
      <h2 className="font-display text-2xl text-sas-text tracking-wide mb-3">
        Let&apos;s start the Audio Engine
      </h2>
      <p className="text-sas-muted max-w-md mb-6">
        The audio engine powers all sound generation in {APP_DISPLAY_NAME}.
      </p>
      <button
        onClick={startEngine}
        className="flex items-center gap-2 px-6 py-3 bg-sas-accent text-sas-bg font-semibold rounded-md hover:bg-sas-accent-hover transition-colors mb-4"
      >
        <Volume2 className="w-5 h-5" />
        Start Audio Engine
      </button>
      <p className="text-xs text-sas-muted">
        This starts the built-in audio processing system
      </p>
    </div>
  );
};

export default AudioEngineStep;
