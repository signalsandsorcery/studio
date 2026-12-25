import React, { useCallback, useEffect, useState } from 'react';
import { formatSamplePackSize } from '../../services/browserSamplePackCache';
import type { WebStarterPackSummary } from '../../services/browserStarterPacks';
import type { SamplePackCategory } from '../../../shared/audio/webSamplePackManifest';
import { plainError } from '../../../shared/plain-error';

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
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const reload = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const res = (await window.electronAPI.invoke('web-starter-packs:list')) as {
        success?: boolean;
        packs?: WebStarterPackSummary[];
      };
      setPacks(Array.isArray(res?.packs) ? res.packs : []);
    } catch (err) {
      setError(plainError(err, 'The starter packs could not be listed. Try again.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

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
    <div className="p-3 bg-dark-bg border border-gray-700 rounded" data-testid="web-starter-packs-section">
      <p className="text-xs font-medium text-gray-300 mb-1">Starter Packs</p>
      <p className="text-[11px] text-gray-500 mb-2">
        Drums, instruments and loops from the sounds we ship. Nothing downloads until you press Download.
      </p>
      {loading ? (
        <p className="text-xs text-gray-500">Loading…</p>
      ) : packs.length === 0 ? (
        <p className="text-xs text-gray-500" data-testid="web-starter-packs-empty">
          No starter packs are offered by this server yet. You can import your own samples below.
        </p>
      ) : (
        <div className="space-y-1.5">
          {packs.map((pack) => {
            const busy = busyId === pack.packId;
            return (
              <div
                key={pack.packId}
                className="flex items-center justify-between gap-2 text-xs"
                data-testid={`web-starter-pack-${pack.packId}`}
              >
                <div className="min-w-0">
                  <span className="text-gray-200">{pack.displayName}</span>
                  <span className="text-gray-500"> · {describePack(pack)}</span>
                  {pack.description && (
                    <p className="text-[11px] text-gray-500 truncate">{pack.description}</p>
                  )}
                </div>
                {pack.installed ? (
                  <button
                    type="button"
                    disabled={busyId !== null}
                    onClick={() => void handleRemove(pack)}
                    data-testid={`web-starter-pack-remove-${pack.packId}`}
                    className="shrink-0 px-2 py-1 text-[11px] rounded border border-gray-600 text-gray-300 hover:border-red-400 hover:text-red-300 disabled:opacity-50 transition-colors"
                  >
                    {busy ? 'Removing…' : 'Remove'}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busyId !== null}
                    onClick={() => void handleDownload(pack)}
                    data-testid={`web-starter-pack-download-${pack.packId}`}
                    className="shrink-0 px-2 py-1 text-[11px] rounded border border-gray-600 text-gray-200 hover:border-teal-400 hover:text-teal-300 disabled:opacity-50 transition-colors"
                  >
                    {busy ? 'Downloading…' : 'Download'}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
      {status && (
        <p className="text-[11px] text-teal-300 mt-1.5" data-testid="web-starter-packs-status">
          {status}
        </p>
      )}
      {error && (
        <p className="text-[11px] text-red-400 mt-1.5" data-testid="web-starter-packs-error">
          {error}
        </p>
      )}
    </div>
  );
};

export default WebStarterPacksSection;
