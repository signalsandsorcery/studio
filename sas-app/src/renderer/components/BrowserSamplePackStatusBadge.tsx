/**
 * Browser-only sample-pack cache status badge (OPFS / Cache / Memory / Synth fallback).
 * Strictly gated on window.__SAS_BROWSER_AUDIO__ so Electron UI is 100% untouched.
 */
import React, { useEffect, useState } from 'react';
import {
  formatSamplePackSize,
  getWebSamplePackStatus,
  type WebSamplePackStatus,
} from '../services/browserSamplePackCache';

const LOCATION_LABELS: Record<WebSamplePackStatus['location'], string> = {
  opfs: 'OPFS',
  cache: 'Cache',
  memory: 'Memory',
  none: 'Synth fallback',
};

export interface BrowserSamplePackStatusBadgeProps {
  packId?: string;
  pluginId?: string;
  className?: string;
}

function isBrowserAudioActive(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__)
  );
}

function resolvePackId(packId?: string, pluginId?: string): string {
  if (packId && packId.trim()) return packId.trim();
  if (pluginId === '@signalsandsorcery/drum-generator') return 'sas-drum-pack';
  return 'sas-instrument-pack';
}

export function BrowserSamplePackStatusBadge({
  packId,
  pluginId,
  className = '',
}: BrowserSamplePackStatusBadgeProps): React.ReactElement | null {
  const active = isBrowserAudioActive();
  const targetPackId = resolvePackId(packId, pluginId);
  const [status, setStatus] = useState<WebSamplePackStatus>({
    cached: false,
    location: 'none',
  });

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void getWebSamplePackStatus(targetPackId).then((next) => {
      if (!cancelled) setStatus(next);
    });
    return () => {
      cancelled = true;
    };
  }, [active, targetPackId]);

  if (!active) return null;

  const label = status.cached
    ? `${LOCATION_LABELS[status.location]} (${formatSamplePackSize(status.byteSize ?? 0)})`
    : 'Synth fallback (0 KB)';

  return (
    <span
      data-testid="web-sample-pack-status-badge"
      data-pack-id={targetPackId}
      data-pack-location={status.location}
      className={`inline-flex items-center px-2 py-0.5 rounded-sm text-[11px] border border-sas-border/60 bg-sas-surface/70 text-sas-muted shrink-0 ${className}`.trim()}
    >
      {label}
    </span>
  );
}

export default BrowserSamplePackStatusBadge;
