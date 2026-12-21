/**
 * Browser-only compact Metronome toggle button for the transport bar.
 * Strictly gated on isBrowserAudioActive() so Electron UI is 100% untouched.
 */
import React, { useState } from 'react';
import { getBrowserAudioEngine } from '../services/browserAudioEngine';
import { isBrowserAudioActive } from '../services/browserConnectionStatus';

export interface BrowserMetronomeToggleProps {
  className?: string;
}

export function BrowserMetronomeToggle({
  className = '',
}: BrowserMetronomeToggleProps): React.ReactElement | null {
  const active = isBrowserAudioActive();
  const [enabled, setEnabled] = useState<boolean>(() => {
    if (!active) return false;
    try {
      return getBrowserAudioEngine().isMetronomeEnabled();
    } catch {
      return false;
    }
  });

  if (!active) return null;

  const handleToggle = (): void => {
    try {
      const res = getBrowserAudioEngine().toggleMetronome();
      setEnabled(res.enabled);
    } catch {
      setEnabled((prev) => !prev);
    }
  };

  return (
    <button
      type="button"
      data-testid="web-metronome-toggle"
      aria-label="Toggle metronome"
      aria-pressed={enabled}
      onClick={handleToggle}
      title={enabled ? 'Metronome on' : 'Metronome off'}
      className={`inline-flex items-center gap-1 h-7 px-2 rounded-sm text-[11px] font-mono border transition-colors shrink-0 whitespace-nowrap ${
        enabled
          ? 'border-sas-accent bg-sas-accent/20 text-sas-accent'
          : 'border-sas-border/60 bg-sas-surface/70 text-sas-muted hover:text-sas-text hover:bg-sas-surface'
      } ${className}`.trim()}
    >
      <span aria-hidden="true" className="text-[10px] leading-none">
        {enabled ? '●' : '○'}
      </span>
      <span className="hidden sm:inline">Click</span>
      <span className="sm:hidden">Clk</span>
    </button>
  );
}

export default BrowserMetronomeToggle;
