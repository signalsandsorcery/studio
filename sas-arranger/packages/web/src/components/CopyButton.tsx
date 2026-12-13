/**
 * A small "Copy" beside an error or a note (S-180, D-075): the exact text to
 * the clipboard, so ids and messages can be pasted into a report. When the
 * browser refuses, it says so — the text beside it stays selectable.
 */
import { useEffect, useState } from 'react';

export function CopyButton({ text }: { text: string }): JSX.Element {
  const [state, setState] = useState<'idle' | 'copied' | 'refused'>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    const timer = setTimeout(() => setState('idle'), 1500);
    return () => clearTimeout(timer);
  }, [state]);
  const copy = (): void => {
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (!clipboard?.writeText) {
      setState('refused');
      return;
    }
    clipboard.writeText(text).then(
      () => setState('copied'),
      () => setState('refused')
    );
  };
  return (
    <button type="button" className="copy-button" title="Copy this message" aria-label={`Copy: ${text}`} onClick={copy}>
      {state === 'copied' ? 'Copied' : state === 'refused' ? 'Select it to copy' : 'Copy'}
    </button>
  );
}
