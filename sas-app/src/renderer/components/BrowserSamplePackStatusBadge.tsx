/**
 * Browser-only sample-pack cache status badge (OPFS / Cache / Memory / Synth fallback).
 * Strictly gated on window.__SAS_BROWSER_AUDIO__ so Electron UI is 100% untouched.
 */
import React, { useEffect, useRef, useState } from 'react';
import {
  formatSamplePackSize,
  getWebSamplePackStatus,
  type WebSamplePackStatus,
} from '../services/browserSamplePackCache';
import { getBrowserAudioEngine } from '../services/browserAudioEngine';
import {
  loadLocalSampleIntoEngine,
  removeLocalSampleFromEngine,
} from '../services/browserSamplePlayer';

const LOCATION_LABELS: Record<WebSamplePackStatus['location'], string> = {
  opfs: 'OPFS',
  cache: 'Cache',
  memory: 'Memory',
  none: 'Synth fallback',
};

const LOCAL_CUSTOM_DRUM_KEY = 'local-custom-drum';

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
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [status, setStatus] = useState<WebSamplePackStatus>({
    cached: false,
    location: 'none',
  });
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [effectivePackId, setEffectivePackId] = useState(targetPackId);

  useEffect(() => {
    setEffectivePackId(targetPackId);
  }, [targetPackId]);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void getWebSamplePackStatus(effectivePackId).then((next) => {
      if (!cancelled) setStatus(next);
    });
    return () => {
      cancelled = true;
    };
  }, [active, effectivePackId, refreshTick]);

  if (!active) return null;

  const label = status.cached
    ? `${LOCATION_LABELS[status.location]} (${formatSamplePackSize(status.byteSize ?? 0)})`
    : 'Synth fallback (0 KB)';

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    let ctx: AudioContext | null = null;
    try {
      ctx = getBrowserAudioEngine().ensureContext();
    } catch {
      ctx = null;
    }

    const res = await loadLocalSampleIntoEngine(LOCAL_CUSTOM_DRUM_KEY, file, ctx);
    if (res.ok) {
      setFeedback({ kind: 'ok', text: `Loaded ${file.name}` });
      setEffectivePackId(LOCAL_CUSTOM_DRUM_KEY);
      setRefreshTick((n) => n + 1);
    } else {
      setFeedback({ kind: 'error', text: res.error });
    }
  };

  const hasLocalSample = effectivePackId === LOCAL_CUSTOM_DRUM_KEY && status.cached;

  const handleClear = async (): Promise<void> => {
    await removeLocalSampleFromEngine(LOCAL_CUSTOM_DRUM_KEY);
    setFeedback(null);
    setEffectivePackId(targetPackId);
    setStatus({ cached: false, location: 'none' });
    setRefreshTick((n) => n + 1);
  };

  return (
    <span className={`inline-flex items-center gap-1.5 flex-wrap shrink-0 ${className}`.trim()}>
      <span
        data-testid="web-sample-pack-status-badge"
        data-pack-id={effectivePackId}
        data-pack-location={status.location}
        className="inline-flex items-center px-2 py-0.5 rounded-sm text-[11px] border border-sas-border/60 bg-sas-surface/70 text-sas-muted shrink-0"
      >
        {label}
      </span>
      <input
        ref={fileInputRef}
        type="file"
        accept="audio/*"
        aria-label="Load local audio sample"
        data-testid="web-local-sample-input"
        className="hidden"
        onChange={(e) => {
          void handleFileChange(e);
        }}
      />
      <button
        type="button"
        data-testid="web-load-sample-button"
        onClick={() => fileInputRef.current?.click()}
        className="inline-flex items-center px-2 py-0.5 rounded-sm text-[11px] border border-sas-border/60 bg-sas-surface/70 text-sas-text hover:bg-sas-surface transition-colors shrink-0"
      >
        Load Sample
      </button>
      {hasLocalSample && (
        <button
          type="button"
          data-testid="web-clear-sample-button"
          onClick={() => {
            void handleClear();
          }}
          className="inline-flex items-center px-2 py-0.5 rounded-sm text-[11px] border border-sas-border/60 bg-sas-surface/70 text-sas-muted hover:text-sas-text hover:bg-sas-surface transition-colors shrink-0"
        >
          Clear
        </button>
      )}
      {feedback && (
        <span
          data-testid="web-load-sample-feedback"
          data-feedback-kind={feedback.kind}
          className={`text-[11px] shrink-0 ${
            feedback.kind === 'error' ? 'text-sas-danger' : 'text-sas-muted'
          }`}
        >
          {feedback.text}
        </span>
      )}
    </span>
  );
}

export default BrowserSamplePackStatusBadge;
