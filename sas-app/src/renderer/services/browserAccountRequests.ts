/**
 * What a refused request to the account's service means, and who hears of it. As on Desktop: an old sign-in is renewed and
 * the request sent once more before anybody is told, and a used-up allowance comes with its numbers.
 */
import type { TokenUsageInfo, ProfileFetchFailureCategory } from '../../shared/types/gateway-client.types';

/** Several requests fail at once when a sign-in runs out. The musician hears of it once. */
const ONCE_WITHIN_MS = 10_000;
type Unsub = () => void;

const number = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

/** The numbers in the service's refusal, or null when it said no more than "too many requests". */
function usageIn(detail: unknown): TokenUsageInfo | null {
  if (typeof detail !== 'object' || detail === null || !('daily_used' in detail) || !('daily_limit' in detail)) return null;
  const said = detail as Record<string, unknown>;
  const tier = typeof said.tier === 'string' && said.tier ? said.tier : 'unknown';
  return {
    tier, tier_display_name: tier,
    daily_used: number(said.daily_used), daily_limit: number(said.daily_limit), daily_remaining: number(said.daily_remaining),
    monthly_used: number(said.monthly_used), monthly_limit: number(said.monthly_limit), monthly_remaining: number(said.monthly_remaining),
    daily_requests: number(said.daily_requests), monthly_requests: number(said.monthly_requests),
  };
}

export class BrowserAccountRequests {
  private readonly expired = new Set<() => void>();
  private readonly limited = new Set<(usage: TokenUsageInfo) => void>();
  private toldExpired = -Infinity;
  /** When the sign-in was last found to have run out. No request has gone through with one since. */
  private ranOut = -Infinity;

  /** `signIn`: the header of the sign-in that holds now; `renew` asks for a new one. Empty when nobody is signed in. */
  constructor(private readonly signIn: (renew?: boolean) => Promise<Record<string, string>>) {}

  /** The page listens only once a song is open. What it missed just before that, it hears now. */
  onAuthExpired = (cb: () => void, now = Date.now()): Unsub => {
    this.expired.add(cb);
    if (now - this.ranOut < ONCE_WITHIN_MS) cb();
    return () => { this.expired.delete(cb); };
  };

  onTokenLimitExceeded = (cb: (usage: TokenUsageInfo) => void): Unsub => {
    this.limited.add(cb);
    return () => { this.limited.delete(cb); };
  };

  /** Sends a signed request. One that is refused for an old sign-in is sent again with a new one: it was not carried out. */
  async send(header: Record<string, string>, request: (header: Record<string, string>) => Promise<Response>): Promise<Response> {
    const first = await request(header);
    if (!header.Authorization) return first;
    const renewed = first.status === 401 ? await this.signIn(true) : {};
    const response = renewed.Authorization && renewed.Authorization !== header.Authorization ? await request(renewed) : first;
    if (response.status < 400) this.ranOut = -Infinity;
    return response;
  }

  tellExpired(now = Date.now()): void {
    this.ranOut = now;
    if (now - this.toldExpired < ONCE_WITHIN_MS) return;
    this.toldExpired = now;
    for (const cb of [...this.expired]) cb();
  }

  /** Tells of a used-up allowance. Answers the service's own words about it, if it gave any. */
  async tellLimited(response: Response): Promise<string | null> {
    const detail: unknown = await response.json().then((body: { detail?: unknown } | null) => body?.detail, () => null);
    const usage = usageIn(detail);
    if (usage) for (const cb of [...this.limited]) cb(usage);
    const words = (detail as { message?: unknown } | null | undefined)?.message;
    return typeof words === 'string' && words ? words : null;
  }
}

/** A request that the service refused, with its status. */
export class StudioApiError extends Error {
  constructor(readonly status: number, path: string) { super(`Studio API ${status} on ${path}`); }
}

/** Only the service's own "no" is a sign-in that ran out. A service that is down or out of reach says nothing about it. */
export const profileFailure = (error: unknown): ProfileFetchFailureCategory =>
  (error instanceof StudioApiError && (error.status === 401 || error.status === 403) ? 'auth' : 'unreachable');
