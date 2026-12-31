/** Signed requests to the account's service. The token stays in this process: no window ever has it. */
import { GATEWAY_URL } from '../../shared/types/gateway-client.types';
import { assertOnline } from './trial-offline';

export const accountOrigin = (): string => process.env.SAS_GATEWAY_URL || GATEWAY_URL;

/** The sign-in may also come with the environment (as getValidAuthToken has it). */
export const accountSignedIn = async (): Promise<boolean> => !!process.env.CLERK_AUTH_TOKEN || (await import('../auth/token-storage')).hasToken();

/** Whose sign-in is kept here, also when it has run out. Null: nobody's. */
export async function accountId(): Promise<string | null> {
  const token = process.env.CLERK_AUTH_TOKEN || (await (await import('../auth/token-storage')).getToken());
  if (!token) return null;
  const own: unknown = token.split('.').length === 3 ? ((await import('../auth/clerk-oauth')).decodeJWT(token) as { sub?: unknown } | null)?.sub : null;
  return typeof own === 'string' && own ? own : 'account';
}

export async function accountRequest(address: string, init: RequestInit, { what, answerMs }: { what: string; answerMs: number }): Promise<Response> {
  assertOnline(what);
  const token = await (await import('../auth/clerk-oauth')).getValidAuthToken();
  if (!token) return new Response('{}', { status: 401 });
  return fetch(`${accountOrigin()}${address}`, {
    ...init, headers: { ...init.headers as Record<string, string>, Authorization: `Bearer ${token}` },
    signal: AbortSignal.any([...(init.signal ? [init.signal] : []), AbortSignal.timeout(answerMs)]),
  });
}

/** The address that is signed in, to tell one account from another. '' when the service does not say it now. */
export async function accountName(): Promise<string> {
  try {
    const { email } = await (await accountRequest('/v1/me', { method: 'GET' }, { what: 'the account', answerMs: 5_000 })).json() as { email?: unknown };
    return typeof email === 'string' ? email : '';
  } catch {
    return '';
  }
}
