/**
 * DownloadSampleLibraryButton Component
 *
 * A compact button for the samples accordion header that downloads the
 * sample library when clicked. Shows progress during download, extraction,
 * and import phases.
 */

import React, { useState, useEffect, useCallback } from 'react';
import type { SamplePackProgress } from '../../shared/types/sample-pack.types';
import { SAMPLE_PACK_ID } from '../../shared/constants/sample-pack';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';
import { plainError } from '../../shared/plain-error';

export interface DownloadSampleLibraryButtonProps {
  /** Called after successful download and import */
  onDownloadComplete?: () => void;
  /** When true, show the error message below the button instead of only in tooltip */
  showErrorInline?: boolean;
}

type ButtonState = 'idle' | 'downloading' | 'extracting' | 'importing' | 'complete' | 'error';

export const DownloadSampleLibraryButton: React.FC<DownloadSampleLibraryButtonProps> = ({
  onDownloadComplete,
  showErrorInline = false,
}) => {
  const [state, setState] = useState<ButtonState>('idle');
  const [progress, setProgress] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Subscribe to progress updates
  useEffect(() => {
    const unsubscribe = window.electronAPI.samplePack.onProgress((progressUpdate: SamplePackProgress) => {
      // Map service status to button state
      switch (progressUpdate.status) {
        case 'downloading':
          setState('downloading');
          setProgress(progressUpdate.progress);
          break;
        case 'mounting':
          // 'mounting' is actually extraction for ZIP files
          setState('extracting');
          setProgress(progressUpdate.progress);
          break;
        case 'importing':
          setState('importing');
          setProgress(progressUpdate.progress);
          break;
        case 'complete':
          setState('complete');
          setProgress(100);
          // Notify parent after a short delay
          setTimeout(() => {
            if (onDownloadComplete) {
              onDownloadComplete();
            }
          }, 500);
          break;
        case 'error':
          setState('error');
          setErrorMessage(plainError(progressUpdate.error, 'The download did not work. Try again.'));
          break;
        default:
          // 'idle' - do nothing
          break;
      }
    });

    return unsubscribe;
  }, [onDownloadComplete]);

  const handleClick = useCallback(async (): Promise<void> => {
    if (state !== 'idle' && state !== 'error') {
      return;
    }

    try {
      setState('downloading');
      setProgress(0);
      setErrorMessage(null);

      const result = await window.electronAPI.samplePack.startDownload(SAMPLE_PACK_ID);

      if (!result.success) {
        setState('error');
        setErrorMessage(plainError(result.error, 'The download did not work. Try again.'));
      }
      // Success state is handled by progress updates
    } catch (error) {
      console.error('[DownloadSampleLibraryButton] Download error:', error);
      setState('error');
      setErrorMessage(plainError(error, 'The download did not work. Try again.'));
    }
  }, [state]);

  const handleRetry = useCallback((): void => {
    setState('idle');
    setProgress(0);
    setErrorMessage(null);
  }, []);

  // Determine button text based on state
  const getButtonText = (): string => {
    switch (state) {
      case 'downloading':
        return `${progress}%`;
      case 'extracting':
        return 'Extracting...';
      case 'importing':
        return 'Importing...';
      case 'complete':
        return 'Done!';
      case 'error':
        return 'Retry';
      default:
        return 'Download';
    }
  };

  // Determine if button is disabled
  const isDisabled = state === 'downloading' || state === 'extracting' || state === 'importing' || state === 'complete';

  // Determine button styling based on state
  const getButtonClassName = (): string => {
    const baseClasses = 'px-2 py-0.5 text-[10px] uppercase tracking-wide rounded-sm border transition-colors';

    if (state === 'error') {
      return `${baseClasses} text-sas-danger border-sas-danger/50 hover:text-sas-text hover:border-sas-danger`;
    }

    if (state === 'complete') {
      return `${baseClasses} text-sas-jade border-sas-jade/50`;
    }

    if (isDisabled) {
      return `${baseClasses} text-sas-accent border-sas-accent/50 cursor-wait`;
    }

    return `${baseClasses} text-sas-muted hover:text-sas-accent border-sas-border hover:border-sas-accent`;
  };

  // Determine title/tooltip
  const getTitle = (): string => {
    switch (state) {
      case 'downloading':
        return `Downloading sample library... ${progress}%`;
      case 'extracting':
        return 'Extracting archive...';
      case 'importing':
        return 'Importing samples...';
      case 'complete':
        return 'Download complete!';
      case 'error':
        return errorMessage || 'Download failed. Click to retry.';
      default:
        return `Download the ${APP_DISPLAY_NAME} sample library`;
    }
  };

  return (
    <div>
      <button
        data-testid="download-sample-library-button"
        onClick={state === 'error' ? handleRetry : handleClick}
        disabled={isDisabled}
        className={getButtonClassName()}
        title={getTitle()}
      >
        {getButtonText()}
      </button>
      {showErrorInline && state === 'error' && errorMessage && (
        <div className="text-xs text-sas-danger mt-1" data-testid="download-error-message">
          {errorMessage}
        </div>
      )}
    </div>
  );
};

export default DownloadSampleLibraryButton;
