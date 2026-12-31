import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { PackConfig } from '../../shared/constants/sample-packs';
import type { PackProgress } from '../../main/services/pack-download-service';
import { plainError } from '../../shared/plain-error';
import { ArcaneSpinner } from './ArcaneSpinner';
import { ArcaneVaultIcon } from './ArcaneIcons';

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
  const pct = Math.max(0, Math.min(100, progress?.progress ?? 0));
  return (
    <li className="rounded-md border border-sas-border/90 bg-sas-bg/65 p-3.5 transition-colors hover:border-sas-border">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="text-sm font-semibold text-sas-text">{config.displayName}</h3>
            {installed && !downloading && (
              <span className="text-[10px] font-mono uppercase tracking-wider px-1.5 py-0.5 rounded bg-sas-accent/15 border border-sas-accent/40 text-sas-accent">
                Installed
              </span>
            )}
          </div>
          <p className="text-xs text-sas-muted mt-0.5 leading-relaxed">{config.description}</p>
          <p className="text-[11px] font-mono text-sas-brass/90 mt-1">
            {formatSize(config.sizeBytes)} download
            {config.installedSizeBytes ? ` · ${formatSize(config.installedSizeBytes)} on disk` : ''}
          </p>
        </div>
        {loading ? (
          <span className="inline-flex items-center gap-1.5 text-xs text-sas-muted shrink-0">
            <ArcaneSpinner size="xs" />
            Checking…
          </span>
        ) : installed && !downloading ? null : (
          <button
            type="button"
            className={`${downloading ? 'sas-btn-secondary' : 'sas-btn-primary'} shrink-0 aria-disabled:opacity-50`}
            aria-disabled={busy}
            onClick={() => void changeDownload()}
          >
            {downloading ? 'Cancel' : error ? 'Try again' : installedVersion ? 'Update' : 'Install'}
          </button>
        )}
      </div>
      {downloading && progress && (
        <div className="mt-3 text-xs text-sas-muted space-y-1.5">
          <progress className="sr-only" value={pct} max={100} aria-label={config.displayName} />
          <div className="relative h-2.5 w-full rounded-full bg-sas-panel border border-sas-border overflow-hidden">
            <div
              className="h-full w-full origin-left will-change-transform bg-gradient-to-r from-sas-accent-soft to-sas-accent sorcery-progress-fill animate-progress-stripes shadow-glow-soft transition-transform duration-300 ease-out"
              style={{ transform: `scaleX(${pct / 100})` }}
            />
          </div>
          <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
            <span className="text-sas-text truncate">{progress.message}</span>
            <span className="text-sas-accent font-semibold tabular-nums shrink-0">{Math.round(pct)}%</span>
          </div>
        </div>
      )}
      {error && <p role="alert" className="mt-2 text-xs text-sas-danger bg-sas-danger/10 border border-sas-danger/30 rounded px-2.5 py-1.5">{error}</p>}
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
        className="m-auto w-[min(34rem,92vw)] max-h-[88dvh] rounded-xl sm:rounded-lg sas-modal-frame p-6 text-sas-text backdrop:bg-sas-bg/75 backdrop:backdrop-blur-sm"
      >
        <div className="flex items-start justify-between gap-3 pb-3 mb-4 border-b border-sas-border/80">
          <div>
            <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-sas-brass mb-0.5">
              ✦ Sound Vault
            </div>
            <h2 id="welcome-sample-packs-title" className="text-lg font-display tracking-wide text-sas-text flex items-center gap-2">
              <ArcaneVaultIcon size={20} />
              <span>Sample packs</span>
            </h2>
          </div>
          <button
            type="button"
            aria-label="Dismiss sample packs"
            onClick={() => dialog.current?.close()}
            className="w-8 h-8 flex items-center justify-center rounded text-sas-muted hover:text-sas-text hover:bg-sas-panel-alt transition-colors"
          >
            ✕
          </button>
        </div>
        {loadError && <p role="alert" className="text-sm text-sas-danger mb-3">Could not load the sample packs.</p>}
        {!loadError && packs === null && (
          <div role="status" className="py-6 flex items-center justify-center gap-2 text-sm text-sas-muted">
            <ArcaneSpinner size="sm" />
            <span>Loading sample packs…</span>
          </div>
        )}
        {packs?.length === 0 && <p className="text-sm text-sas-muted py-4 text-center">No sample packs available.</p>}
        <ul className="space-y-2.5">
          {packs?.map((config) => (
            <SamplePackRow key={config.packId} config={config} api={api} onInstallState={onInstallState} />
          ))}
        </ul>
        <div className="mt-5 pt-3.5 border-t border-sas-border/80 flex items-center justify-between gap-3">
          <p className="text-xs text-sas-muted leading-relaxed">Packs install for every project. Downloads continue when you close this window.</p>
          <button type="button" className="sas-btn-secondary shrink-0" onClick={() => dialog.current?.close()}>Close</button>
        </div>
      </dialog>
    </>
  );
}
