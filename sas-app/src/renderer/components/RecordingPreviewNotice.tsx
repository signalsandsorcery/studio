/**
 * S-871 P12 (D-714): what a recording panel shows in the 6.0.0 preview, before anything is clicked. The host renders
 * it in place of the panel's own body (PluginAccordionSection), so the panel never mounts: nothing starts playing,
 * no input is opened, and its Record button never exists. The disabled button below says the same thing in place.
 */
import React, { useCallback, useEffect, useState } from 'react';
import type { PluginHost } from '../../shared/types/plugin-sdk.types';
import {
  PREVIEW_SETTINGS_SECTION,
  RECORDING_PREVIEW_MESSAGE,
  RECORDING_PREVIEW_SUBTITLE,
  RECORDING_WINDOWS_MESSAGE,
  RECORDING_WINDOWS_SUBTITLE,
} from '../../shared/preview/preview-limitations';

/**
 * Whether a panel records (its manifest declares `capabilities.audioCapture`): in the preview such a panel shows
 * RecordingPreviewNotice instead of its body. Keyed on the capability, not on one panel's id.
 */
/** S-866 A1+A2, D-878: the store-recording switch, as the preload exposes it (on by default; off on Windows, #556). */
export function storeRecordingLabInRenderer(): boolean {
  return typeof window !== 'undefined' && (window as unknown as { __SAS_STORE_RECORDING_LAB__?: unknown }).__SAS_STORE_RECORDING_LAB__ === true;
}

export function isRecordingPanelManifest(manifest: { capabilities?: { audioCapture?: boolean } } | null | undefined): boolean {
  return manifest?.capabilities?.audioCapture === true;
}

/** Opens Settings at the preview list (WorkstationPage listens for `openSettings`). */
export function openPreviewLimitations(): void {
  window.dispatchEvent(new CustomEvent('openSettings', { detail: { section: PREVIEW_SETTINGS_SECTION } }));
}

function recordingOffOnWindows(): boolean {
  return typeof window !== 'undefined' && (window as unknown as { __SAS_RECORDING_OFF_REASON__?: unknown }).__SAS_RECORDING_OFF_REASON__ === 'windows';
}

/** The recording panel's subtitle: the same reason as the message under it. */
export function recordingOffSubtitle(): string {
  return recordingOffOnWindows() ? RECORDING_WINDOWS_SUBTITLE : RECORDING_PREVIEW_SUBTITLE;
}

/** D-872: why recording is off, in the user's words: Windows (#556) or an opted-out run (the previews' words). */
export function recordingOffMessage(): string {
  return recordingOffOnWindows() ? RECORDING_WINDOWS_MESSAGE : RECORDING_PREVIEW_MESSAGE;
}

export interface RecordingPreviewNoticeProps {
  /** Optional plugin host so the metronome click can always be silenced even when recording is refused. */
  host?: Pick<PluginHost, 'getMetronome' | 'setMetronome' | 'onMetronomeChange'>;
}

export function RecordingPreviewNotice({ host }: RecordingPreviewNoticeProps = {}): React.ReactElement {
  const message = recordingOffMessage();
  const canReadClick = typeof host?.getMetronome === 'function' && typeof host?.setMetronome === 'function';
  const [clickState, setClickState] = useState<{ enabled: boolean; supported: boolean; busy: boolean }>({
    enabled: false,
    supported: false,
    busy: false,
  });

  useEffect(() => {
    if (!canReadClick || !host?.getMetronome) return undefined;
    let cancelled = false;
    const read = async (): Promise<void> => {
      try {
        const next = await host.getMetronome!();
        const supported = Boolean(next?.supported);
        const enabled = supported && Boolean(next?.enabled);
        if (!cancelled) {
          setClickState((prev) => ({ ...prev, enabled, supported }));
        }
      } catch {
        if (!cancelled) {
          setClickState((prev) => ({ ...prev, enabled: false, supported: false }));
        }
      }
    };
    void read();
    const unsub = host.onMetronomeChange?.(() => { if (!cancelled) void read(); });
    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [canReadClick, host]);

  const handleToggleClick = useCallback(async (): Promise<void> => {
    if (!host?.setMetronome || clickState.busy || !clickState.supported) return;
    setClickState((prev) => ({ ...prev, busy: true }));
    try {
      const next = await host.setMetronome(!clickState.enabled);
      const supported = Boolean(next?.supported);
      const enabled = supported && Boolean(next?.enabled);
      setClickState({ enabled, supported, busy: false });
    } catch {
      setClickState((prev) => ({ ...prev, busy: false }));
    }
  }, [clickState.busy, clickState.enabled, clickState.supported, host]);

  return (
    <div className="p-3 space-y-3" data-testid="recording-preview-notice">
      <p className="text-sm text-sas-text">{message}</p>
      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled
          aria-disabled="true"
          data-testid="recording-preview-record-button"
          title={message}
          className="px-3 py-1.5 text-xs rounded-md bg-sas-border text-sas-muted cursor-not-allowed opacity-60"
        >
          Record
        </button>
        {canReadClick && clickState.supported && (
          <button
            type="button"
            onClick={() => { void handleToggleClick(); }}
            disabled={clickState.busy}
            aria-pressed={clickState.enabled}
            data-testid="recording-preview-metronome-toggle"
            className="px-3 py-1.5 text-xs rounded-md border border-sas-border bg-sas-surface text-sas-text hover:border-sas-accent/60 transition-colors disabled:opacity-50"
          >
            {clickState.enabled ? 'Click: On' : 'Click: Off'}
          </button>
        )}
      </div>
      <button
        type="button"
        onClick={openPreviewLimitations}
        data-testid="recording-preview-link"
        className="block text-xs text-left text-sas-accent hover:text-sas-accent-hover hover:underline transition-colors"
      >
        See what this preview does not do yet
      </button>
    </div>
  );
}

export default RecordingPreviewNotice;
