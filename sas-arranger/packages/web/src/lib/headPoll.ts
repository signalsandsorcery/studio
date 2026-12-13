/**
 * How often the arrangement page asks for the head (S-199): every 5 s while
 * the page is seen — another device's edit shows within seconds — and every
 * 60 s while it's hidden. The poll sends its ETag, so an unchanged project
 * answers 304 and costs nothing.
 */
export const HEAD_POLL_VISIBLE_MS = 5_000;
export const HEAD_POLL_HIDDEN_MS = 60_000;

export function headPollMs(visibility: DocumentVisibilityState | undefined = typeof document !== 'undefined' ? document.visibilityState : undefined): number {
  return visibility === 'hidden' ? HEAD_POLL_HIDDEN_MS : HEAD_POLL_VISIBLE_MS;
}
