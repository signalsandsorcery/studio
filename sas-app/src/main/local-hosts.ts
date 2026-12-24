import { hostHeaderValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import type { RequestHandler } from 'express';
import type { IncomingHttpHeaders } from 'http';
import { isIP } from 'net';
import * as os from 'os';

/**
 * The names by which a program on this computer reaches a port of the app. A page of the open web can point a name of
 * its own at 127.0.0.1 (DNS rebinding) and then counts as the same origin; its requests still carry that name in the
 * Host header, so any other name is refused. `host.docker.internal` is how a container reaches its computer.
 */
const LOCAL = ['localhost', '127.0.0.1', '[::1]', 'host.docker.internal'];

/**
 * The host names a port may be asked by, for `hostHeaderValidation`. A port that was opened to the network on purpose
 * (`bindHost` is no loopback address) is also asked by this computer's name and by its addresses.
 */
export function allowedHostNames(bindHost: string): string[] {
  if (/^(localhost|127(\.\d+){3}|::1)$/.test(bindHost)) return [...LOCAL, bindHost];
  const inUrl = (address: string): string => (isIP(address) === 6 ? `[${address}]` : address);
  const name = os.hostname().toLowerCase();
  const addresses = Object.values(os.networkInterfaces()).flatMap((all) => (all ?? []).map((one) => inUrl(one.address)));
  return [...LOCAL, inUrl(bindHost).toLowerCase(), name, `${name.replace(/\.local$/, '')}.local`, ...addresses];
}

/** A page that this computer itself serves on any port: the dev renderer, a local web tool. A file's page is `null`. */
export const isLocalOrigin = (origin: string): boolean => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);

/**
 * True for a request that a page of the open web makes, even when it asks for 127.0.0.1 itself and does not want the
 * answer (a form, `no-cors`). A browser says so in headers that no page can write. Programs send neither of them. No
 * window of the app asks these ports. Between two ports of `localhost` and `127.0.0.1` a browser says `cross-site`
 * too, so an Origin, where there is one, decides alone.
 */
function fromForeignPage({ origin, 'sec-fetch-site': site }: IncomingHttpHeaders): boolean {
  return origin !== undefined ? !isLocalOrigin(origin) : site === 'cross-site';
}

/** Refuses (403) what is asked by another name than this computer's or by a page from elsewhere, before the body is read. */
export const onlyFromHere = (bindHost: () => string): RequestHandler => (req, res, next) => {
  if (fromForeignPage(req.headers)) {
    res.status(403).json({ success: false, error: 'Web pages from elsewhere may not ask this app.' });
    return;
  }
  hostHeaderValidation(allowedHostNames(bindHost()))(req, res, next);
};
