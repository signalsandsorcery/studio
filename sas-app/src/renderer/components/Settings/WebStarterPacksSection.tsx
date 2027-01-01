import React, { useCallback, useEffect, useState } from 'react';
import { formatSamplePackSize } from '../../services/browserSamplePackCache';
import type { WebStarterPackSummary } from '../../services/browserStarterPacks';
import type { SamplePackCategory } from '../../../shared/audio/webSamplePackManifest';
import { plainError } from '../../../shared/plain-error';
import { ArcaneSpinner } from '../ArcaneSpinner';

const CATEGORY_LABELS: Readonly<Record<SamplePackCategory, string>> = {
  drums: 'Drums',
  instruments: 'Instruments',
  loops: 'Loops',
};

const COUNT_NOUNS: Readonly<Record<SamplePackCategory, [string, string]>> = {
  drums: ['sound', 'sounds'],
  instruments: ['note', 'notes'],
  loops: ['loop', 'loops'],
};

function describePack(pack: WebStarterPackSummary): string {
  const [one, many] = COUNT_NOUNS[pack.category];
  const parts = [
    CATEGORY_LABELS[pack.category],
    pack.soundCount > 0 ? `${pack.soundCount} ${pack.soundCount === 1 ? one : many}` : '',
    formatSamplePackSize(pack.byteSize),
    pack.installed ? 'Installed' : '',
  ].filter(Boolean);
  return parts.join(' · ');
}

export const WebStarterPacksSection: React.FC = () => {
  const [packs, setPacks] = useState<WebStarterPackSummary[]>([]);
  const [loading, setLoading] = useState(true);
  /** Why there is no list, as opposed to an empty one. */
  const [listError, setListError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const reload = useCallback(async (): Promise<void> => {
    try {
      const res = (await window.electronAPI.invoke('web-starter-packs:list')) as {
        success?: boolean;
        packs?: WebStarterPackSummary[];
      };
      setPacks(Array.isArray(res?.packs) ? res.packs : []);
      setListError(null);
    } catch (err) {
      setListError(plainError(err, 'The starter packs could not be listed. Try again.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const askAgain = (): void => {
    setLoading(true);
    void reload();
  };

  const handleDownload = useCallback(
    async (pack: WebStarterPackSummary): Promise<void> => {
      setError(null);
      setStatus(null);
      setBusyId(pack.packId);
      try {
        const res = (await window.electronAPI.invoke('web-starter-packs:install', pack.packId)) as {
          success?: boolean;
          error?: string;
        };
        if (!res?.success) {
          setError(plainError(res?.error, 'That starter pack was not downloaded. Try again.'));
        } else {
          setStatus(`Downloaded ${pack.displayName}.`);
          await reload();
        }
      } catch (err) {
        setError(plainError(err, 'That starter pack was not downloaded. Try again.'));
      } finally {
        setBusyId(null);
      }
    },
    [reload],
  );

  const handleRemove = useCallback(
    async (pack: WebStarterPackSummary): Promise<void> => {
      setError(null);
      setStatus(null);
      setBusyId(pack.packId);
      try {
        await window.electronAPI.invoke('web-starter-packs:remove', pack.packId);
        setStatus(`Removed ${pack.displayName}.`);
        await reload();
      } catch (err) {
        setError(plainError(err, 'That starter pack was not removed. Try again.'));
      } finally {
        setBusyId(null);
      }
    },
    [reload],
  );

  return (
    <div className="p-3.5 bg-sas-panel border border-sas-border/90 rounded-md" data-testid="web-starter-packs-section">
      <div className="flex flex-wrap items-center justify-between gap-x-2 mb-1">
        <p className="text-xs font-semibold text-sas-text uppercase tracking-wider">Starter Packs</p>
        {packs.length > 0 && (
          <span className="text-[10px] font-mono text-sas-brass">
            {packs.filter((p) => p.installed).length}/{packs.length} installed
          </span>
        )}
      </div>
      <p className="text-[11px] text-sas-muted mb-3 leading-relaxed">
        Drums, instruments and loops from the sounds we ship. Nothing downloads until you press Download.
      </p>
      {loading ? (
        <div className="py-3 flex items-center gap-2 text-xs text-sas-muted">
          <ArcaneSpinner size="xs" />
          <span>Loading…</span>
        </div>
      ) : packs.length === 0 && listError ? (
        <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2 text-xs">
          <p className="min-w-[9rem] flex-1 text-sas-danger" role="alert" data-testid="web-starter-packs-list-error">{listError}</p>
          <button
            type="button"
            onClick={askAgain}
            data-testid="web-starter-packs-retry"
            className="shrink-0 min-h-[36px] sm:min-h-0 px-2.5 py-1 text-[11px] font-mono font-medium rounded border border-sas-accent/70 bg-sas-accent/10 text-sas-accent hover:bg-sas-accent hover:text-sas-bg transition-colors"
          >
            Try again
          </button>
        </div>
      ) : packs.length === 0 ? (
        <p className="text-xs text-sas-muted" data-testid="web-starter-packs-empty">
          No starter packs are offered by this server yet. You can import your own samples below.
        </p>
      ) : (
        <div className="space-y-2">
          {packs.map((pack) => {
            const busy = busyId === pack.packId;
            return (
              <div
                key={pack.packId}
                className={`flex flex-wrap items-center justify-end gap-x-3 gap-y-2 p-2.5 rounded border text-xs transition-colors ${
                  pack.installed
                    ? 'bg-sas-accent/5 border-sas-accent/35'
                    : 'bg-sas-bg/65 border-sas-border/80 hover:border-sas-border'
                }`}
                data-testid={`web-starter-pack-${pack.packId}`}
              >
                <div className="min-w-[9rem] flex-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-medium text-sas-text">{pack.displayName}</span>
                    {pack.installed && (
                      <span className="text-[9px] font-mono uppercase tracking-wider px-1.5 py-0.5 rounded bg-sas-accent/15 border border-sas-accent/40 text-sas-accent">
                        Installed
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] font-mono text-sas-brass/90 mt-0.5">{describePack(pack)}</div>
                  {pack.description && (
                    <p className="text-[11px] text-sas-muted mt-0.5 leading-snug">{pack.description}</p>
                  )}
                </div>
                {pack.installed ? (
                  <button
                    type="button"
                    disabled={busyId !== null}
                    onClick={() => void handleRemove(pack)}
                    data-testid={`web-starter-pack-remove-${pack.packId}`}
                    aria-label={`${busy ? 'Removing…' : 'Remove'} ${pack.displayName}`}
                    className="shrink-0 min-h-[36px] sm:min-h-0 px-2.5 py-1 text-[11px] font-mono rounded border border-sas-border bg-sas-panel-alt text-sas-muted hover:border-sas-danger hover:text-sas-danger disabled:opacity-50 transition-colors inline-flex items-center gap-1.5"
                  >
                    {busy && <ArcaneSpinner size="xs" />}
                    <span>{busy ? 'Removing…' : 'Remove'}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busyId !== null}
                    onClick={() => void handleDownload(pack)}
                    data-testid={`web-starter-pack-download-${pack.packId}`}
                    aria-label={`${busy ? 'Downloading…' : 'Download'} ${pack.displayName}`}
                    className="shrink-0 min-h-[36px] sm:min-h-0 px-2.5 py-1 text-[11px] font-mono font-medium rounded border border-sas-accent/70 bg-sas-accent/10 text-sas-accent hover:bg-sas-accent hover:text-sas-bg disabled:opacity-50 transition-colors inline-flex items-center gap-1.5"
                  >
                    {busy && <ArcaneSpinner size="xs" />}
                    <span>{busy ? 'Downloading…' : 'Download'}</span>
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
      {status && (
        <p className="text-[11px] font-mono text-sas-accent mt-2" role="status" data-testid="web-starter-packs-status">
          ✦ {status}
        </p>
      )}
      {error && (
        <p className="text-[11px] text-sas-danger mt-2" role="alert" data-testid="web-starter-packs-error">
          {error}
        </p>
      )}
    </div>
  );
};

export default WebStarterPacksSection;
