/**
 * Settings → "Sample Library" → stock (shipped) libraries block.
 *
 * Shows what's actually installed for each versioned pack — version, size
 * variant (Compact vs Complete), true on-disk size from the install marker —
 * and offers the compact→complete upgrade. The upgrade is a plain full-replace
 * install: the compact pack is a strict subset of the complete one and the
 * installer swaps the whole pack directory atomically, so no duplicates can
 * survive an upgrade.
 */

import React, { useCallback, useEffect, useState } from 'react';
import type { PackConfig } from '../../../shared/constants/sample-packs';
import type { InstalledPackInfo, PackProgress } from '../../../main/services/pack-download-service';
import { plainError } from '../../../shared/plain-error';

function formatBytes(n?: number): string {
  if (!n || n <= 0) return '—';
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(0)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

interface StockPackRow {
  config: PackConfig;
  installed: InstalledPackInfo | null;
}

export const StockLibrariesSection: React.FC = () => {
  const [rows, setRows] = useState<StockPackRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [upgrading, setUpgrading] = useState<string | null>(null);
  const [progress, setProgress] = useState<PackProgress | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Absent on hosts whose preload predates the variant surface (and in tests
  // that mount the parent section with a partial electronAPI mock) — the block
  // simply doesn't render rather than requiring every context to know it.
  const packApi = window.electronAPI?.pack;
  const apiAvailable =
    typeof packApi?.getAvailable === 'function' && typeof packApi?.getInstalledInfo === 'function';

  const reload = useCallback(async (): Promise<void> => {
    if (!apiAvailable) return;
    setLoading(true);
    try {
      const configs = await window.electronAPI.pack.getAvailable();
      const withInstall = await Promise.all(
        configs.map(async (config): Promise<StockPackRow> => ({
          config,
          installed: await window.electronAPI.pack.getInstalledInfo(config.packId),
        })),
      );
      setRows(withInstall);
    } finally {
      setLoading(false);
    }
  }, [apiAvailable]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Follow progress of an in-flight upgrade (or any pack install started elsewhere).
  useEffect(() => {
    if (!upgrading) return;
    const unsub = window.electronAPI.pack.onProgress(upgrading, (p) => {
      setProgress(p);
      if (p.status === 'complete' || p.status === 'error') {
        if (p.status === 'error') setError(plainError(p.error, 'It was not installed. Try again.'));
        setUpgrading(null);
        setProgress(null);
        void reload();
      }
    });
    return unsub;
  }, [upgrading, reload]);

  const startUpgrade = useCallback(async (packId: string): Promise<void> => {
    setError(null);
    setUpgrading(packId);
    const res = await window.electronAPI.pack.startDownload(packId, 'large');
    if (!res.success) {
      setError(plainError(res.error, 'It was not installed. Try again.'));
      setUpgrading(null);
    }
  }, []);

  const describeInstall = (row: StockPackRow): string => {
    if (!row.installed) return 'Not installed';
    const { version, variant, sizeBytesUncompressed, fileCount } = row.installed;
    const variantLabel = row.config.variants?.small ? (variant === 'small' ? 'Compact' : 'Complete') : '';
    const stale = version !== row.config.expectedVersion ? ` — v${row.config.expectedVersion} available` : '';
    const parts = [
      variantLabel,
      `v${version}${stale}`,
      formatBytes(sizeBytesUncompressed),
      fileCount ? `${fileCount.toLocaleString()} files` : '',
    ].filter(Boolean);
    return parts.join(' · ');
  };

  if (!apiAvailable) return null;

  return (
    <div className="p-3 bg-sas-panel border border-sas-border/90 rounded-md" data-testid="stock-libraries-section">
      <p className="text-xs font-semibold uppercase tracking-wider text-sas-text mb-2">Shipped Libraries</p>
      {loading ? (
        <p className="text-xs text-sas-muted">Loading…</p>
      ) : (
        <div className="space-y-1.5">
          {rows.map((row) => {
            const { config, installed } = row;
            const large = config.variants?.large;
            const canUpgrade =
              installed?.variant === 'small' &&
              installed.version === config.expectedVersion &&
              !!config.variants?.small;
            const isUpgrading = upgrading === config.packId;
            return (
              <div
                key={config.packId}
                className="flex items-center justify-between gap-2 text-xs"
                data-testid={`stock-pack-${config.packId}`}
              >
                <div className="min-w-0">
                  <span className="text-sas-text font-medium">{config.displayName}</span>
                  <span className="text-sas-muted"> · {describeInstall(row)}</span>
                </div>
                {canUpgrade && (
                  <button
                    onClick={() => void startUpgrade(config.packId)}
                    disabled={isUpgrading}
                    title={
                      `Replaces the compact library with the complete one ` +
                      `(${formatBytes(large?.sizeBytes ?? config.sizeBytes)} download · ` +
                      `~${formatBytes(large?.installedSizeBytes ?? config.installedSizeBytes)} on disk). ` +
                      `Nothing is duplicated — the install swaps the whole library in place.`
                    }
                    className="shrink-0 px-2.5 py-1 rounded border border-sas-accent/60 bg-sas-accent/10 text-sas-accent hover:bg-sas-accent hover:text-sas-bg transition-colors disabled:opacity-50"
                    data-testid={`upgrade-pack-${config.packId}`}
                  >
                    {isUpgrading
                      ? `${progress?.progress ?? 0}% — ${progress?.message ?? 'Starting…'}`
                      : `Upgrade to Complete (${formatBytes(config.sizeBytes)} download)`}
                  </button>
                )}
              </div>
            );
          })}
          {error && <p className="text-[11px] text-sas-danger">{error}</p>}
        </div>
      )}
    </div>
  );
};

export default StockLibrariesSection;
