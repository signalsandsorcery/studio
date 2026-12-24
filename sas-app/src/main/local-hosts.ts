import { hostHeaderValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import type { RequestHandler } from 'express';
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

/** Refuses (403) whatever is asked by another name than this computer's, before its body is read. */
export const onlyByOwnNames = (bindHost: () => string): RequestHandler =>
  (req, res, next) => hostHeaderValidation(allowedHostNames(bindHost()))(req, res, next);
