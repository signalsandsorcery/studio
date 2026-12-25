/** Web: another tab changed this project. This page refuses every edit from then on, so it says so at once. */
import React, { useEffect, useState } from 'react';
import { changedInAnotherTab } from '../services/browserProjectSession';
import {
  downloadUnplacedRecording, downloadUnsavedRecording, dropUnsavedRecording, hasUnplacedRecording, hasUnsavedRecording, UNPLACED_RECORDING_EVENT,
} from '../services/browserUnplacedRecording';

export const OtherTabNotice: React.FC = () => {
  const [changed, setChanged] = useState(changedInAnotherTab);
  const [recording, setRecording] = useState(hasUnplacedRecording);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    // The browser sends `storage` to the other tabs only. A write that was refused there puts the old value back.
    const again = (): void => { setChanged(changedInAnotherTab()); setRecording(hasUnplacedRecording()); };
    window.addEventListener('storage', again);
    window.addEventListener('pageshow', again);
    window.addEventListener(UNPLACED_RECORDING_EVENT, again);
    return () => {
      window.removeEventListener('storage', again);
      window.removeEventListener('pageshow', again);
      window.removeEventListener(UNPLACED_RECORDING_EVENT, again);
    };
  }, []);
  if (!changed) return null;
  const download = (): void => { downloadUnplacedRecording().then(() => setFailed(false), () => setFailed(true)); };
  return (
    <div role="alert" data-testid="other-tab-notice"
      className="fixed bottom-24 sm:bottom-4 left-3 right-3 sm:left-auto sm:right-4 sm:max-w-sm z-[9999] rounded border border-sas-accent bg-sas-panel text-sas-text px-3 py-2 shadow-lg text-xs">
      <div className="font-semibold">This project changed in another tab</div>
      <p className="mt-1 text-sas-muted">Nothing you change here is saved until you load the latest version.</p>
      {recording && (
        <p className="mt-1">Your recording is not in the project. Download it first, then add the file to a track in the latest version.</p>
      )}
      {failed && <p className="mt-1 text-red-400">The recording could not be read. Try again.</p>}
      <div className="mt-2 flex gap-2">
        {recording && (
          <button type="button" onClick={download} className="min-h-[36px] sm:min-h-0 px-2 py-1 rounded border border-sas-accent">Download the recording</button>
        )}
        <button type="button" onClick={() => window.location.reload()} className="min-h-[36px] sm:min-h-0 px-2 py-1 rounded border border-sas-border">Load the latest</button>
      </div>
    </div>
  );
};

/** Web: the browser was full, so the last part of a recording is in this page only. */
export const UnsavedRecordingNotice: React.FC = () => {
  const [unsaved, setUnsaved] = useState(hasUnsavedRecording);
  const [downloaded, setDownloaded] = useState(false);
  useEffect(() => {
    const again = (): void => { setUnsaved(hasUnsavedRecording()); setDownloaded(false); };
    window.addEventListener(UNPLACED_RECORDING_EVENT, again);
    return () => { window.removeEventListener(UNPLACED_RECORDING_EVENT, again); };
  }, []);
  if (!unsaved) return null;
  return (
    <div role="alert" data-testid="unsaved-recording-notice"
      className="fixed top-4 left-3 right-3 sm:left-auto sm:right-4 sm:max-w-sm z-[9999] rounded border border-sas-accent bg-sas-panel text-sas-text px-3 py-2 shadow-lg text-xs">
      <div className="font-semibold">Part of your recording is not saved</div>
      <p className="mt-1 text-sas-muted">This browser has no room for it. Download it before you close the page; you can add the file to a track later.</p>
      <div className="mt-2 flex gap-2">
        <button type="button" onClick={() => { downloadUnsavedRecording(); setDownloaded(true); }} className="min-h-[36px] sm:min-h-0 px-2 py-1 rounded border border-sas-accent">Download the recording</button>
        <button type="button" onClick={dropUnsavedRecording} className="min-h-[36px] sm:min-h-0 px-2 py-1 rounded border border-sas-border">{downloaded ? 'Done' : 'Discard it'}</button>
      </div>
    </div>
  );
};
