/**
 * S-871 P12 (D-714): what a recording panel shows in the 6.0.0 preview, before anything is clicked. The host renders
 * it in place of the panel's own body (PluginAccordionSection), so the panel never mounts: nothing starts playing,
 * no input is opened, and its Record button never exists. The disabled button below says the same thing in place.
 */
import React from 'react';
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

export function RecordingPreviewNotice(): React.ReactElement {
  const message = recordingOffMessage();
  return (
    <div className="p-3 space-y-3" data-testid="recording-preview-notice">
      <p className="text-sm text-gray-200">{message}</p>
      <button
        type="button"
        disabled
        aria-disabled="true"
        data-testid="recording-preview-record-button"
        title={message}
        className="px-3 py-1.5 text-xs rounded-md bg-gray-700 text-gray-400 cursor-not-allowed opacity-60"
      >
        Record
      </button>
      <button
        type="button"
        onClick={openPreviewLimitations}
        data-testid="recording-preview-link"
        className="block text-xs text-left text-primary hover:text-primary-dark hover:underline transition-colors"
      >
        See what this preview does not do yet
      </button>
    </div>
  );
}

export default RecordingPreviewNotice;
