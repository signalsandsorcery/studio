/**
 * The <audio src> binding rules, extracted so they can be tested: presigned
 * urls rotate on every draft refetch while the bytes never change, so a
 * binding follows the DRAFT — rebinding on a mere signature rotation makes
 * the browser drop its media buffer and restart the download mid-play. The
 * one exception is an expired signature: after a media error the url swaps
 * in place, but only once a refetch delivers a genuinely different one.
 */
export interface AudioBinding {
  draftId: string;
  url: string | undefined;
}

/** Keep the existing binding for the same draft; bind fresh for a new one. */
export function bindingForDraft(
  prev: AudioBinding | null,
  draftId: string,
  url: string | undefined
): AudioBinding {
  if (prev && prev.draftId === draftId) return prev;
  return { draftId, url };
}

/**
 * After a media error: a rotated url replaces the dead one in place; the
 * same (or a missing) url returns null — keep waiting for a refetch rather
 * than thrashing the element with a rebind that cannot help.
 */
export function rebindAfterError(
  current: AudioBinding,
  url: string | undefined
): AudioBinding | null {
  if (!url || url === current.url) return null;
  return { draftId: current.draftId, url };
}
