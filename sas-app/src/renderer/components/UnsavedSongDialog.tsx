import React, { useRef } from 'react';
import { createPortal } from 'react-dom';
import { useDialogFocus } from '../hooks/useKeptFocus';
import { useModalEscape } from '../hooks/useModalEscape';

/** Web: the account has a newer version of a song, and this browser has changes that were not saved there. Nothing is lost until one is chosen. */
export function UnsavedSongDialog({ name, onOpen, onClose }: { name: string; onOpen: (which: 'keep' | 'account') => void; onClose: () => void }): React.ReactElement {
  const panel = useRef<HTMLDivElement>(null);
  useDialogFocus(panel);
  useModalEscape(true, onClose);
  return createPortal(
    <div className="fixed inset-0 bg-sas-bg/70 sas-modal-backdrop flex items-center justify-center z-[70] p-4 overflow-y-auto" role="dialog" data-own-escape aria-modal="true" aria-labelledby="unsaved-song-title" aria-describedby="unsaved-song-words" data-testid="unsaved-song">
      <div ref={panel} tabIndex={-1} className="sas-modal-frame bg-sas-panel border border-sas-border rounded-lg shadow-2xl w-full max-w-md p-5 focus:outline-none">
        <h2 id="unsaved-song-title" className="font-display text-base text-sas-text tracking-wide mb-2 break-words">Two versions of “{name}”</h2>
        <div id="unsaved-song-words" className="text-xs text-sas-text leading-relaxed space-y-2 mb-4">
          <p>Your account has a newer version, saved in another browser. This browser has changes that were not saved to your account.</p>
          <p>To keep both, open the one from this browser and use Save As. If you open the one from your account, the changes in this browser are gone.</p>
        </div>
        <div className="flex flex-col gap-2">
          <button type="button" className="sas-btn-primary min-h-[36px]" onClick={() => onOpen('keep')}>Open the one from this browser</button>
          <button type="button" className="sas-btn-secondary min-h-[36px]" onClick={() => onOpen('account')}>Open the one from my account</button>
          <button type="button" className="sas-btn-secondary min-h-[36px]" onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
