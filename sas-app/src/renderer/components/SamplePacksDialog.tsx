import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { PackConfig } from '../../shared/constants/sample-packs';
import type { PackProgress } from '../../main/services/pack-download-service';
import { plainError } from '../../shared/plain-error';

function formatSize(bytes: number): string {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(bytes / (1024 ** 3)) + ' GB';
}

function SamplePackRow({
  config,
  api,
  onInstallState,
}: {
  config: PackConfig;
  api: Window['electronAPI']['pack'];
  onInstallState: (packId: string, current: boolean) => void;
}): React.ReactElement {
  const { packId } = config;
  const [status, setStatus] = useState<PackProgress['status']>('idle');
  const [progress, setProgress] = useState<PackProgress | null>(null);
  const [installedVersion, setInstalledVersion] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const cancelRequested = useRef(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    let revision = 0;
    const loadVersion = async (): Promise<void> => {
      const atRequest = revision;
      try {
        const version = await api.getInstalledVersion(packId);
        if (active && revision === atRequest) {
          setInstalledVersion(version);
          onInstallState(packId, version === config.expectedVersion);
        }
      } catch {
        if (active) setError('Could not check the installed version.');
      }
    };
    const applyProgress = (value: PackProgress): void => {
      setStatus(value.status);
      setProgress(value);
      setError(value.status === 'error' ? plainError(value.error ?? value.message, 'The download did not work. Try again.') : null);
    };
    const unsubscribe = api.onProgress(packId, (value) => {
      revision += 1;
      applyProgress(value);
      if (value.status === 'complete') void loadVersion();
    });
    const load = async (): Promise<void> => {
      try {
        const value = await api.getStatus(packId);
        if (active && revision === 0) applyProgress(value);
      } catch {
        if (active) setError('Could not check download progress.');
      } finally {
        await loadVersion();
        if (active) setLoading(false);
      }
    };
    void load();
    return () => {
      active = false;
      unsubscribe();
    };
  }, [api, config.expectedVersion, onInstallState, packId]);

  const downloading = status !== 'idle' && status !== 'complete' && status !== 'error';
  const busy = downloading ? cancelling : pending;

  const changeDownload = async (): Promise<void> => {
    if (busy) return;
    if (downloading) {
      cancelRequested.current = true;
      setCancelling(true);
    } else {
      cancelRequested.current = false;
      setPending(true);
    }
    setError(null);
    try {
      const result = await (downloading ? api.cancelDownload(packId) : api.startDownload(packId));
      if (!result.success) {
        if (downloading || !cancelRequested.current) {
          setError(plainError(result.error, downloading ? 'The download was not cancelled. Try again.' : 'The download did not work. Try again.'));
        }
      } else if (downloading) {
        setStatus('idle');
        setProgress(null);
      }
    } catch (err) {
      setError(plainError(err, 'Could not contact the download service.'));
    } finally {
      if (downloading) setCancelling(false);
      else setPending(false);
    }
  };

  const installed = installedVersion === config.expectedVersion;
  return (
    <li className="rounded border border-sas-border bg-sas-panel-alt p-3">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-medium">{config.displayName}</h3>
          <p className="text-xs text-sas-muted">{config.description}</p>
          <p className="text-xs text-sas-muted">
            {formatSize(config.sizeBytes)} download
            {config.installedSizeBytes ? ` · ${formatSize(config.installedSizeBytes)} on disk` : ''}
          </p>
        </div>
        {loading ? <span className="text-xs text-sas-muted">Checking…</span> :
          installed && !downloading ? <span className="text-xs text-sas-muted">Installed</span> : (
            <button
              type="button"
              className="sas-btn-secondary shrink-0 aria-disabled:opacity-50"
              aria-disabled={busy}
              onClick={() => void changeDownload()}
            >
              {downloading ? 'Cancel' : error ? 'Try again' : installedVersion ? 'Update' : 'Install'}
            </button>
          )}
      </div>
      {downloading && progress && (
        <div className="mt-2 text-xs text-sas-muted">
          <progress className="w-full" value={progress.progress} max={100} aria-label={config.displayName} />
          <p>{Math.round(progress.progress)}% · {progress.message}</p>
        </div>
      )}
      {error && <p role="alert" className="mt-2 text-xs text-red-400">{error}</p>}
    </li>
  );
}

export function SamplePacksDialog({ disabled }: { disabled: boolean }): React.ReactElement | null {
  const api = window.electronAPI?.pack;
  const dialog = useRef<HTMLDialogElement>(null);
  const [packs, setPacks] = useState<readonly PackConfig[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [installStates, setInstallStates] = useState<Record<string, boolean>>({});

  const loadPacks = useCallback((): void => {
    if (!api?.getAvailable) return;
    setLoadError(false);
    void api.getAvailable().then((configs) => {
      setPacks(configs.filter(({ installSubdir }) => installSubdir !== 'patch-index'));
    }).catch(() => setLoadError(true));
  }, [api]);
  useEffect(loadPacks, [loadPacks]);

  const onInstallState = useCallback((packId: string, current: boolean): void => {
    setInstallStates((states) => ({ ...states, [packId]: current }));
  }, []);

  const open = (): void => {
    dialog.current?.showModal();
    if (loadError) loadPacks();
  };

  if (!api?.getAvailable) return null;
  const availableCount = packs?.length ?? 0;
  const installedCount = Object.values(installStates).filter(Boolean).length;
  const hasInstallStatus = availableCount > 0 && Object.keys(installStates).length === availableCount;

  return (
    <>
      <button type="button" className="sas-btn-secondary project-selector-action-btn" disabled={disabled} onClick={open}>
        Install sample packs…
      </button>
      {hasInstallStatus && (
        <p className="text-center text-xs text-sas-muted">
          {installedCount === availableCount ? 'All sample packs installed' : `${installedCount} of ${availableCount} sample packs up to date`}
        </p>
      )}
      <dialog
        ref={dialog}
        aria-labelledby="welcome-sample-packs-title"
        data-own-shortcuts
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.close();
        }}
        className="m-auto w-[min(32rem,90vw)] max-h-[90vh] rounded border border-sas-border bg-sas-panel p-4 text-sas-text backdrop:bg-black/60"
      >
        <h2 id="welcome-sample-packs-title" className="mb-2 text-base font-semibold">Sample packs</h2>
        {loadError && <p role="alert" className="text-sm text-red-400">Could not load the sample packs.</p>}
        {!loadError && packs === null && <p role="status" className="text-sm text-sas-muted">Loading sample packs…</p>}
        {packs?.length === 0 && <p className="text-sm text-sas-muted">No sample packs available.</p>}
        <ul className="space-y-2">
          {packs?.map((config) => (
            <SamplePackRow key={config.packId} config={config} api={api} onInstallState={onInstallState} />
          ))}
        </ul>
        <div className="mt-4 flex items-center justify-between gap-3">
          <p className="text-xs text-sas-muted">Packs install for every project. Downloads continue when you close this window.</p>
          <button type="button" className="sas-btn-secondary" onClick={() => dialog.current?.close()}>Close</button>
        </div>
      </dialog>
    </>
  );
}
