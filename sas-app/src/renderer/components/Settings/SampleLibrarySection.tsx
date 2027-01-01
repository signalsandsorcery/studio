/**
 * Settings → "Sample Library" section.
 *
 * The management surface for user-imported sample packs: import drums /
 * instruments / loops, see every imported pack, remove one (with a "what will fall
 * silent?" usage check first), put it back or delete it for good, and back up / restore the whole library.
 *
 * Import opens the same app-level wizard the plugin panels' "Import Samples"
 * buttons use, via the OPEN_SAMPLE_IMPORT_WIZARD_EVENT CustomEvent.
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  OPEN_SAMPLE_IMPORT_WIZARD_EVENT,
  USER_SAMPLE_KINDS,
  type UserSampleKind,
} from '../../../shared/constants/user-sample-import';
import type {
  RemovedUserPack,
  UserSamplePackSummary,
  UserSamplePackUsage,
} from '../../../shared/types/user-samples.types';
import { isBrowserShimActive } from '../../services/browserModeAuth';
import { StockLibrariesSection } from './StockLibrariesSection';
import { WebStarterPacksSection } from './WebStarterPacksSection';
import { plainError } from '../../../shared/plain-error';

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export const SampleLibrarySection: React.FC = () => {
  const [packs, setPacks] = useState<UserSamplePackSummary[]>([]);
  const [removed, setRemoved] = useState<RemovedUserPack[]>([]);
  const [factoryAside, setFactoryAside] = useState<UserSampleKind[]>([]);
  const [purging, setPurging] = useState(false);
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ pack: UserSamplePackSummary; usage: UserSamplePackUsage } | null>(null);
  const [busy, setBusy] = useState(false);
  const isWeb = isBrowserShimActive(window.electronAPI);

  const reload = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const res = (await window.electronAPI.invoke('user-samples:list-packs')) as {
        success: boolean;
        packs: UserSamplePackSummary[];
        removed?: RemovedUserPack[];
        factoryAside?: UserSampleKind[];
      };
      setPacks(res?.packs ?? []);
      setRemoved(res?.removed ?? []);
      setFactoryAside(res?.factoryAside ?? []);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
    const unsubs = USER_SAMPLE_KINDS.map((kind) =>
      window.electronAPI.pack.onProgress(`user:${kind}`, (p) => {
        if (p.status === 'complete') void reload();
      }),
    );
    return () => unsubs.forEach((u) => u());
  }, [reload]);

  const openWizard = useCallback((kind: UserSampleKind): void => {
    window.dispatchEvent(new CustomEvent(OPEN_SAMPLE_IMPORT_WIZARD_EVENT, { detail: { kind } }));
  }, []);

  const startRemove = useCallback(async (pack: UserSamplePackSummary): Promise<void> => {
    setStatus(null);
    const res = (await window.electronAPI.invoke('user-samples:check-usage', pack.packId)) as {
      success: boolean;
      usage?: UserSamplePackUsage;
    };
    setConfirm({
      pack,
      usage: res?.usage ?? {
        packId: pack.packId,
        referencingTrackCount: 0,
        currentlyArmedCount: 0,
        projectCount: 0,
        projects: [],
      },
    });
  }, []);

  const confirmRemove = useCallback(async (): Promise<void> => {
    if (!confirm) return;
    setBusy(true);
    try {
      const res = (await window.electronAPI.invoke('user-samples:remove-pack', confirm.pack.packId)) as {
        success: boolean;
        error?: string;
      };
      setStatus(res.success ? `Removed ${confirm.pack.displayName}.` : `It was not removed. ${plainError(res.error)}`);
      setConfirm(null);
      await reload();
    } finally {
      setBusy(false);
    }
  }, [confirm, reload]);

  const act = async (channel: string, done: string, refused: string, arg?: string): Promise<void> => {
    setBusy(true);
    setPurging(false);
    try {
      const res = (await window.electronAPI.invoke(channel, arg)) as { success: boolean; error?: string };
      setStatus(res.success ? done : `${refused} ${plainError(res.error)}`);
      await reload();
    } finally {
      setBusy(false);
    }
  };

  const backup = useCallback(async (): Promise<void> => {
    setBusy(true);
    setStatus(null);
    try {
      const res = (await window.electronAPI.invoke('user-samples:backup')) as {
        success: boolean;
        canceled?: boolean;
        path?: string;
        bytes?: number;
        error?: string;
      };
      if (res.canceled) return;
      setStatus(res.success ? `Backed up to ${res.path} (${formatBytes(res.bytes ?? 0)}).` : `The backup was not made. ${plainError(res.error)}`);
    } finally {
      setBusy(false);
    }
  }, []);

  const restore = useCallback(async (): Promise<void> => {
    setBusy(true);
    setStatus(null);
    try {
      const res = (await window.electronAPI.invoke('user-samples:restore')) as {
        success: boolean;
        canceled?: boolean;
        imported?: number;
        skipped?: number;
        error?: string;
      };
      if (res.canceled) return;
      setStatus(
        res.success
          ? `Restored ${res.imported ?? 0} pack(s)${res.skipped ? `, skipped ${res.skipped} already present` : ''}.`
          : `The backup was not brought back. ${plainError(res.error)}`,
      );
      await reload();
    } finally {
      setBusy(false);
    }
  }, [reload]);

  return (
    <div className="space-y-3">
      {/* What's installed of the shipped libraries (+ compact→complete upgrade) */}
      {isWeb ? <WebStarterPacksSection /> : <StockLibrariesSection />}

      <p className="text-xs text-sas-muted leading-relaxed">
        Import your own sample packs into the drum and instrument plugins{isWeb ? '' : ', or a folder of loops into the loop library'}. Imported samples are kept
        completely separate from the packs we ship{isWeb ? '.' : ' and are safe to back up.'}
      </p>

      {factoryAside.map((kind) => (
        <div key={kind} className="flex items-center justify-between gap-2 text-xs text-sas-muted">
          <span>The {kind === 'drums' ? 'drum' : 'instrument'} library that came with Studio is set aside.</span>
          <button
            onClick={() => void act('user-samples:enable-factory-pack', 'It is back. Restart Studio to use it.', 'It was not brought back.', kind)}
            disabled={busy}
            className="px-2 py-0.5 rounded border border-sas-border text-sas-text hover:border-sas-accent hover:text-sas-accent transition-colors disabled:opacity-50"
          >
            Bring it back
          </button>
        </div>
      ))}

      {/* Import buttons */}
      <div className="flex flex-wrap gap-2">
        <button
          onClick={() => openWizard('drums')}
          className="px-3 py-1.5 text-xs font-mono rounded border border-sas-border bg-sas-panel-alt text-sas-text hover:border-sas-accent hover:text-sas-accent transition-colors"
        >
          Import Drums…
        </button>
        <button
          onClick={() => openWizard('instruments')}
          className="px-3 py-1.5 text-xs font-mono rounded border border-sas-border bg-sas-panel-alt text-sas-text hover:border-sas-accent hover:text-sas-accent transition-colors"
        >
          Import Instruments…
        </button>
        {!isWeb && (
          <button
            onClick={() => openWizard('loops')}
            className="px-3 py-1.5 text-xs font-mono rounded border border-sas-border bg-sas-panel-alt text-sas-text hover:border-sas-accent hover:text-sas-accent transition-colors"
          >
            Import Loops…
          </button>
        )}
      </div>

      {/* Manage Imported Packs */}
      <div className="p-3 bg-sas-panel border border-sas-border/90 rounded-md">
        <p className="text-xs font-semibold uppercase tracking-wider text-sas-text mb-2">Imported Packs</p>
        {loading ? (
          <p className="text-xs text-sas-muted">Loading…</p>
        ) : packs.length === 0 ? (
          <p className="text-xs text-sas-muted">No imported packs yet.</p>
        ) : (
          <div className="space-y-2">
            {packs.map((pack) => (
              <div key={pack.packId}>
                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="min-w-0">
                    <span className="text-sas-text font-medium">{pack.displayName}</span>
                    <span className="text-sas-muted">
                      {' '}· {pack.kind} · {pack.fileCount} files · {formatBytes(pack.totalBytes)}
                    </span>
                    {pack.sourcePath && (
                      <p className="text-[11px] text-sas-muted truncate" title={pack.sourcePath}>
                        Imported from {pack.sourcePath}
                      </p>
                    )}
                  </div>
                  <button
                    onClick={() => void startRemove(pack)}
                    disabled={busy}
                    className="px-2 py-0.5 rounded border border-sas-border text-sas-muted hover:border-sas-danger hover:text-sas-danger transition-colors disabled:opacity-50"
                  >
                    Remove
                  </button>
                </div>

                {/* Inline usage-confirm */}
                {confirm?.pack.packId === pack.packId && (
                  <div className="mt-1.5 p-2.5 bg-sas-danger/10 border border-sas-danger/40 rounded">
                    <p className="text-xs text-sas-text">
                      {confirm.usage.referencingTrackCount > 0 ? (
                        <>
                          <strong>{confirm.usage.referencingTrackCount}</strong> track
                          {confirm.usage.referencingTrackCount === 1 ? '' : 's'} across{' '}
                          <strong>{confirm.usage.projectCount}</strong> project
                          {confirm.usage.projectCount === 1 ? '' : 's'} use this pack
                          {confirm.usage.currentlyArmedCount > 0
                            ? ` — ${confirm.usage.currentlyArmedCount} will fall silent.`
                            : ' (in undo history only).'}
                        </>
                      ) : (
                        `Your songs keep their own copies of its sounds. You can no longer pick them for a track${isWeb ? '' : ' until you put the pack back'}.`
                      )}
                    </p>
                    <div className="flex gap-2 mt-2">
                      <button
                        onClick={() => void confirmRemove()}
                        disabled={busy}
                        className="px-2.5 py-1 text-xs rounded bg-sas-danger text-sas-bg font-medium hover:opacity-90 disabled:opacity-50"
                      >
                        Remove anyway
                      </button>
                      <button
                        onClick={() => setConfirm(null)}
                        disabled={busy}
                        className="px-2.5 py-1 text-xs rounded border border-sas-border text-sas-muted hover:text-sas-text"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {removed.length > 0 && (
        <div className="p-3 bg-sas-panel border border-sas-border/90 rounded-md" data-testid="removed-packs">
          <p className="text-xs font-semibold uppercase tracking-wider text-sas-text mb-2">Removed Packs</p>
          <div className="space-y-2">
            {removed.map((pack) => (
              <div key={pack.rootPath} className="flex items-center justify-between gap-2 text-xs">
                <span className="min-w-0 text-sas-muted">
                  {pack.displayName} · {pack.kind} · {formatBytes(pack.totalBytes)} · removed {new Date(pack.removedAt).toLocaleDateString()}
                </span>
                {removed.find((p) => p.packId === pack.packId) === pack && (
                  <button
                    onClick={() => void act('user-samples:put-back', `Put back ${pack.displayName}.`, 'It was not put back.', pack.packId)}
                    disabled={busy}
                    aria-label={`Put back ${pack.displayName}`}
                    className="px-2 py-0.5 rounded border border-sas-border text-sas-text hover:border-sas-accent hover:text-sas-accent transition-colors disabled:opacity-50"
                  >
                    Put back
                  </button>
                )}
              </div>
            ))}
          </div>
          {purging ? (
            <div className="mt-2 p-2.5 bg-sas-danger/10 border border-sas-danger/40 rounded">
              <p className="text-xs text-sas-text">
                This deletes their sounds from this computer for good. Your songs keep their own copies.
              </p>
              <div className="flex gap-2 mt-2">
                <button
                  onClick={() => void act('user-samples:purge-removed', 'Deleted the removed packs for good.', 'Not all were deleted.')}
                  disabled={busy}
                  className="px-2.5 py-1 text-xs rounded bg-sas-danger text-sas-bg font-medium hover:opacity-90 disabled:opacity-50"
                >
                  Delete for good
                </button>
                <button
                  onClick={() => setPurging(false)}
                  disabled={busy}
                  className="px-2.5 py-1 text-xs rounded border border-sas-border text-sas-muted hover:text-sas-text"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button
              onClick={() => setPurging(true)}
              disabled={busy}
              className="mt-2 px-2 py-0.5 text-xs rounded border border-sas-border text-sas-muted hover:border-sas-danger hover:text-sas-danger transition-colors disabled:opacity-50"
            >
              Free {formatBytes(removed.reduce((sum, pack) => sum + pack.totalBytes, 0))}…
            </button>
          )}
        </div>
      )}

      {/* Backup / Restore */}
      {!isWeb && <div className="flex gap-2">
        <button
          onClick={() => void backup()}
          disabled={busy}
          className="px-3 py-1.5 text-xs font-mono rounded border border-sas-border bg-sas-panel-alt text-sas-text hover:border-sas-accent hover:text-sas-accent transition-colors disabled:opacity-50"
        >
          Back Up My Samples…
        </button>
        <button
          onClick={() => void restore()}
          disabled={busy}
          className="px-3 py-1.5 text-xs font-mono rounded border border-sas-border bg-sas-panel-alt text-sas-text hover:border-sas-accent hover:text-sas-accent transition-colors disabled:opacity-50"
        >
          Restore…
        </button>
      </div>}

      <p className="text-[11px] text-sas-muted leading-relaxed">
        {isWeb
          ? 'Your samples are kept in this browser on this computer. Keep the original folders: on another computer, or after clearing this site\'s data, import them again.'
          : 'Your imported samples are copied into one folder under the app\'s data directory — the original folders you imported from are no longer needed. Use Back Up My Samples… to save a portable zip you can restore on any machine.'}
      </p>

      {status && <p className="text-xs font-mono text-sas-accent">{status}</p>}
    </div>
  );
};

export default SampleLibrarySection;
