/** Ends when the window that asked is closed, loads another page or loads this one again: nobody there waits for the answer. */
import type { WebContents } from 'electron';

export function windowGone(sender: WebContents): { signal: AbortSignal; forget(): void } {
  const gone = new AbortController();
  const end = (): void => gone.abort();
  const moved = (details: { isMainFrame?: boolean; isSameDocument?: boolean }): void => {
    if (details?.isMainFrame !== false && details?.isSameDocument !== true) end();
  };
  sender.once('destroyed', end);
  sender.once('render-process-gone', end);
  sender.on('did-start-navigation', moved);
  return { signal: gone.signal, forget: () => {
    sender.removeListener('destroyed', end);
    sender.removeListener('render-process-gone', end);
    sender.removeListener('did-start-navigation', moved);
  } };
}
