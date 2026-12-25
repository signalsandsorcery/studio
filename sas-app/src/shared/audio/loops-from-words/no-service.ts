/**
 * A test build cannot spend money unless it was built for that: its requests to the account's service are sent to an address
 * that cannot exist. Reading stays, everything else goes there, whichever model it is for. A test answers them with its own.
 */
export const NOWHERE = 'https://not-connected.invalid';
/** The answer when nothing stands in for the service. */
export const NOT_CONNECTED = 501;

export function withoutService(real: typeof fetch, base?: () => string): typeof fetch {
  return async (input, init) => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request ? request.url : String(input), base?.());
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    if (!/^\/+v1\//.test(url.pathname) || method === 'GET' || method === 'HEAD') return real(input, init);
    const address = `${NOWHERE}${url.pathname}${url.search}`;
    try {
      return await real(request ? new Request(address, request) : address, init);
    } catch (error) {
      if ((init?.signal ?? request?.signal)?.aborted) throw error;
      return new Response('{}', { status: NOT_CONNECTED });
    }
  };
}
