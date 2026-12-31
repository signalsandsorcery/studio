/**
 * SamplePackDownloader Component
 *
 * Displays available sample packs and allows downloading/installing them.
 * Shows progress during download, mount, and import phases.
 */

import React, { useState, useEffect, useCallback } from 'react';
import type {
  SamplePackProgress,
  SamplePackMetadata,
  SamplePackInstallInfo,
} from '../../shared/types/sample-pack.types';
import { plainError } from '../../shared/plain-error';

/**
 * Format bytes to human-readable string
 */
function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

/**
 * Format date to localized string
 */
function formatDate(isoDate: string): string {
  try {
    return new Date(isoDate).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return isoDate;
  }
}

interface PackState {
  isInstalled: boolean;
  installInfo: SamplePackInstallInfo | null;
  progress: SamplePackProgress | null;
}

export const SamplePackDownloader: React.FC = () => {
  const [packs, setPacks] = useState<SamplePackMetadata[]>([]);
  const [packStates, setPackStates] = useState<Record<string, PackState>>({});
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  /**
   * Load available packs and their installation status
   */
  const loadPacks = useCallback(async (): Promise<void> => {
    try {
      setIsLoading(true);
      setError(null);

      // Get available packs
      const availablePacks = await window.electronAPI.samplePack.getAvailablePacks();
      setPacks(availablePacks);

      // Check installation status for each pack
      const states: Record<string, PackState> = {};
      for (const pack of availablePacks) {
        const isInstalled = await window.electronAPI.samplePack.isPackInstalled(pack.id);
        let installInfo: SamplePackInstallInfo | null = null;

        if (isInstalled) {
          installInfo = await window.electronAPI.samplePack.getPackInstallInfo(pack.id);
        }

        states[pack.id] = {
          isInstalled,
          installInfo,
          progress: null,
        };
      }

      setPackStates(states);
    } catch (err) {
      console.error('[SamplePackDownloader] Failed to load packs:', err);
      setError(plainError(err, 'The sample packs could not be read. Try again.'));
    } finally {
      setIsLoading(false);
    }
  }, []);

  /**
   * Handle download button click
   */
  const handleDownload = useCallback(async (packId: string): Promise<void> => {
    try {
      // Update local state to show downloading
      setPackStates((prev) => ({
        ...prev,
        [packId]: {
          ...prev[packId],
          progress: {
            status: 'downloading',
            progress: 0,
            message: 'Starting download...',
          },
        },
      }));

      // Start download
      const result = await window.electronAPI.samplePack.startDownload(packId);

      if (result.success) {
        // Reload to get updated installation status
        await loadPacks();
      } else {
        setPackStates((prev) => ({
          ...prev,
          [packId]: {
            ...prev[packId],
            progress: {
              status: 'error',
              progress: 0,
              message: 'Download failed',
              error: result.error,
            },
          },
        }));
      }
    } catch (err) {
      console.error('[SamplePackDownloader] Download error:', err);
      setPackStates((prev) => ({
        ...prev,
        [packId]: {
          ...prev[packId],
          progress: {
            status: 'error',
            progress: 0,
            message: 'Download failed',
            error: plainError(err, 'The download did not work. Try again.'),
          },
        },
      }));
    }
  }, [loadPacks]);

  /**
   * Handle cancel button click
   */
  const handleCancel = useCallback(async (): Promise<void> => {
    try {
      await window.electronAPI.samplePack.cancelDownload();
      await loadPacks();
    } catch (err) {
      console.error('[SamplePackDownloader] Cancel error:', err);
    }
  }, [loadPacks]);

  /**
   * Handle retry button click
   */
  const handleRetry = useCallback((packId: string): void => {
    // Clear error state and try again
    setPackStates((prev) => ({
      ...prev,
      [packId]: {
        ...prev[packId],
        progress: null,
      },
    }));
    handleDownload(packId);
  }, [handleDownload]);

  // Load packs on mount
  useEffect(() => {
    loadPacks();
  }, [loadPacks]);

  // Subscribe to progress updates
  useEffect(() => {
    const unsubscribe = window.electronAPI.samplePack.onProgress((progress: SamplePackProgress) => {
      // Update progress for the first pack (we only have one currently)
      setPacks((currentPacks) => {
        if (currentPacks.length > 0) {
          const packId = currentPacks[0].id;
          setPackStates((prev) => ({
            ...prev,
            [packId]: {
              ...prev[packId],
              progress,
            },
          }));
        }
        return currentPacks;
      });
    });

    return unsubscribe;
  }, []);

  if (isLoading) {
    return (
      <div className="text-sm text-sas-muted">
        Loading sample packs...
      </div>
    );
  }

  if (error) {
    return (
      <div className="text-sm text-sas-danger">
        {error}
      </div>
    );
  }

  if (packs.length === 0) {
    return (
      <div className="text-sm text-sas-muted">
        No sample packs available.
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {packs.map((pack) => {
        const state = packStates[pack.id];
        const isInProgress = state?.progress && ['downloading', 'mounting', 'importing'].includes(state.progress.status);
        const hasError = state?.progress?.status === 'error';
        const isComplete = state?.progress?.status === 'complete';
        const isInstalled = state?.isInstalled && !isComplete;

        return (
          <div
            key={pack.id}
            className="p-4 bg-sas-bg border border-sas-border rounded-lg"
          >
            {/* Pack header */}
            <div className="flex items-start justify-between mb-2">
              <div>
                <h4 className="text-sm font-medium text-sas-text">{pack.name}</h4>
                <p className="text-xs text-sas-muted mt-1">{pack.description}</p>
                <p className="text-xs text-sas-muted mt-1">
                  Version {pack.version} - {formatBytes(pack.sizeBytes)}
                </p>
              </div>
            </div>

            {/* Installed state */}
            {isInstalled && state.installInfo && (
              <div className="flex items-center space-x-2 mt-3">
                <svg className="w-4 h-4 text-sas-jade" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
                <span className="text-xs text-sas-jade">
                  Installed on {formatDate(state.installInfo.installedAt)}
                  {' - '}{state.installInfo.samplesImported} samples
                </span>
              </div>
            )}

            {/* Complete state (just installed) */}
            {isComplete && (
              <div className="flex items-center space-x-2 mt-3">
                <svg className="w-4 h-4 text-sas-jade" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
                <span className="text-xs text-sas-jade">
                  {state.progress?.message}
                </span>
              </div>
            )}

            {/* Progress bar */}
            {isInProgress && state.progress && (
              <div className="mt-3 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs text-sas-muted">{state.progress.message}</span>
                  <button
                    onClick={handleCancel}
                    className="text-xs text-sas-danger hover:text-sas-text"
                  >
                    Cancel
                  </button>
                </div>
                <div className="w-full h-2 bg-sas-border rounded-full overflow-hidden">
                  <div
                    className="h-full bg-sas-accent transition-all duration-300 ease-out"
                    style={{ width: `${state.progress.progress}%` }}
                  />
                </div>
              </div>
            )}

            {/* Error state */}
            {hasError && state.progress && (
              <div className="mt-3 space-y-2">
                <div className="flex items-center space-x-2">
                  <svg className="w-4 h-4 text-sas-danger" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                  <span className="text-xs text-sas-danger">{plainError(state.progress.error, 'The download did not work. Try again.')}</span>
                </div>
                <button
                  onClick={() => handleRetry(pack.id)}
                  className="px-3 py-1.5 text-xs font-medium text-sas-bg bg-sas-accent border border-transparent rounded hover:bg-sas-accent-hover"
                >
                  Retry
                </button>
              </div>
            )}

            {/* Download button */}
            {!isInstalled && !isInProgress && !hasError && !isComplete && (
              <button
                onClick={() => handleDownload(pack.id)}
                className="mt-3 px-4 py-2 text-sm font-medium text-sas-bg bg-sas-accent border border-transparent rounded-md hover:bg-sas-accent-hover transition-colors"
              >
                Download
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
};

export default SamplePackDownloader;
