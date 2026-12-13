/** Share and deep-link URLs for a desktop arrangement (J18). Pure, tested. */

const join = (origin: string, base: string, path: string): string => `${origin}${base.replace(/\/$/, '')}${path}`;

/** The public link: plays the latest synced mix, no sign-in (opt-in, revocable). */
export function publicShareUrl(origin: string, base: string, token: string): string {
  return join(origin, base, `/s/${encodeURIComponent(token)}`);
}

/** The owner's deep link: this arrangement's page, always at its latest synced checkpoint (sign-in required). */
export function arrangementUrl(origin: string, base: string, projectId: string, arrangementId: string): string {
  return join(origin, base, `/p/${encodeURIComponent(projectId)}/a/${encodeURIComponent(arrangementId)}`);
}

export interface SharedMixFailure {
  /** 'gone': the link is off or never existed. 'retry': it may play in a moment. */
  kind: 'gone' | 'retry';
  text: string;
}

/**
 * Why a public link isn't playing. Only the gateway's 404 means the owner
 * turned it off; a rate limit, an outage or a dropped connection must not
 * tell a visitor the link is dead.
 */
export function sharedMixFailure(error: unknown): SharedMixFailure {
  const status = (error as { status?: unknown } | null)?.status;
  if (error == null || status === 404) {
    return { kind: 'gone', text: 'This link doesn’t play anything — it may have been turned off by its owner.' };
  }
  if (status === 429) {
    return { kind: 'retry', text: 'This link is getting a lot of plays right now — try again in a minute.' };
  }
  return { kind: 'retry', text: 'The mix couldn’t be loaded — check your connection and try again.' };
}
