/**
 * S-395 (SDK 3.23.0) — the address rule for `PluginHost.fetchUrlText`: a plugin may read a PUBLIC address only.
 *
 * Two checks, both needed:
 * - before any socket: hostnames that are local by name (`localhost`, `*.localhost`, `*.local`) and IP literals in a
 *   blocked range (Node's `net.connect` skips `lookup` for an IP literal, so the connect-time guard never sees one);
 * - AT CONNECT TIME: {@link createGuardedLookup} wraps the DNS lookup the undici Agent's sockets use and fails when ANY
 *   resolved address is blocked. A check-then-fetch would let DNS rebinding through (the name resolves to a public
 *   address for the check and to 127.0.0.1 for the connect).
 *
 * Pure apart from the injected `lookupAll` (tests never touch DNS).
 */
import * as dns from 'dns';
import * as net from 'net';

/** The error code the guarded lookup fails with; the fetch service maps it to `blocked-address`. */
export const BLOCKED_ADDRESS_CODE = 'SAS_URL_TEXT_BLOCKED_ADDRESS';

const BLOCKED_IPV4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

const BLOCKED_IPV6: ReadonlyArray<readonly [string, number]> = [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
];

function buildBlockList(): net.BlockList {
  const list = new net.BlockList();
  for (const [prefix, bits] of BLOCKED_IPV4) list.addSubnet(prefix, bits, 'ipv4');
  for (const [prefix, bits] of BLOCKED_IPV6) list.addSubnet(prefix, bits, 'ipv6');
  return list;
}

const BLOCK_LIST = buildBlockList();

/** `[::1]` → `::1` (a URL's hostname keeps an IPv6 literal's brackets). */
export function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

/** The 8 hextets of an IPv6 address (an embedded dotted IPv4 tail expanded), or null when it does not parse. */
function ipv6Hextets(address: string): number[] | null {
  let addr = address.toLowerCase();
  const zone = addr.indexOf('%');
  if (zone >= 0) addr = addr.slice(0, zone);
  const dotted = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
  if (dotted) {
    const o = dotted.slice(1).map(Number);
    if (o.some((n: number) => n > 255)) return null;
    addr = `${addr.slice(0, dotted.index)}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string): number[] => (part === '' ? [] : part.split(':').map((h: string) => parseInt(h, 16)));
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return null;
  const out = [...head, ...new Array<number>(fill).fill(0), ...tail];
  if (out.length !== 8 || out.some((n: number) => !Number.isFinite(n) || n < 0 || n > 0xffff)) return null;
  return out;
}

/** `::ffff:a.b.c.d` (in either spelling, e.g. `::ffff:7f00:1`) as its IPv4 address; null for any other address. */
export function mappedIpv4(address: string): string | null {
  const h = ipv6Hextets(address);
  if (!h) return null;
  if (h[0] || h[1] || h[2] || h[3] || h[4] || h[5] !== 0xffff) return null;
  return `${h[6] >> 8}.${h[6] & 0xff}.${h[7] >> 8}.${h[7] & 0xff}`;
}

/**
 * Whether an IP address is in a blocked (non-public) range. An IPv4-mapped IPv6 address is checked as its IPv4
 * address. Anything that is not an IP address at all counts as blocked (callers pass resolved addresses only).
 */
export function isBlockedIp(address: string): boolean {
  const bare = stripBrackets(address);
  const kind = net.isIP(bare);
  if (kind === 4) return BLOCK_LIST.check(bare, 'ipv4');
  if (kind === 6) {
    const v4 = mappedIpv4(bare);
    if (v4 !== null) return BLOCK_LIST.check(v4, 'ipv4');
    return BLOCK_LIST.check(bare, 'ipv6');
  }
  return true;
}

/** Hostnames that are local by name: `localhost`, `*.localhost`, `*.local` (mDNS). */
export function isLocalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === 'local' || h.endsWith('.local');
}

/**
 * The pre-socket check on a URL's hostname: true when it is local by name or an IP literal in a blocked range. A DNS
 * name that is not local by name passes here and is checked at connect time.
 */
export function isBlockedHostname(hostname: string): boolean {
  if (isLocalHostname(hostname)) return true;
  const bare = stripBrackets(hostname);
  return net.isIP(bare) !== 0 && isBlockedIp(bare);
}

export interface ResolvedAddress {
  address: string;
  family: number;
}

/** Resolve every address of a hostname (the injected seam; production is `dns.lookup(…, { all: true })`). */
export type LookupAllFn = (hostname: string) => Promise<ResolvedAddress[]>;

export const defaultLookupAll: LookupAllFn = async (hostname: string): Promise<ResolvedAddress[]> => {
  const found = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return found.map((a: dns.LookupAddress) => ({ address: a.address, family: a.family }));
};

/** The error the guard fails a connect with. */
export class BlockedAddressError extends Error {
  readonly code = BLOCKED_ADDRESS_CODE;
  constructor(readonly hostname: string, readonly address: string) {
    super(`${hostname} resolves to a non-public address (${address})`);
    this.name = 'BlockedAddressError';
  }
}

/** The `lookup` signature `net.connect` / `tls.connect` call (undici passes `connect.lookup` through to them). */
export type GuardedLookup = net.LookupFunction;

function wantedFamily(options: dns.LookupOptions): number {
  const f = options.family;
  if (f === 4 || f === 6) return f;
  if (f === 'IPv4') return 4;
  if (f === 'IPv6') return 6;
  return 0;
}

/**
 * A connect-time `lookup` that resolves EVERY address of the host and fails with {@link BlockedAddressError} when any
 * one is blocked — so a name with one public and one private address is refused too. Answers both shapes Node asks
 * for: `{ all: true }` (happy-eyeballs, Node ≥ 20 default) gets the whole list, otherwise the first address of the
 * wanted family.
 */
export function createGuardedLookup(lookupAll: LookupAllFn = defaultLookupAll): GuardedLookup {
  return (hostname: string, options: dns.LookupOptions, callback: Parameters<net.LookupFunction>[2]): void => {
    const opts: dns.LookupOptions = typeof options === 'object' && options !== null ? options : {};
    lookupAll(hostname).then(
      (addresses: ResolvedAddress[]) => {
        if (addresses.length === 0) {
          const err: NodeJS.ErrnoException = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
          err.code = 'ENOTFOUND';
          callback(err, '');
          return;
        }
        const blocked = addresses.find((a: ResolvedAddress) => isBlockedIp(a.address));
        if (blocked) {
          callback(new BlockedAddressError(hostname, blocked.address), '');
          return;
        }
        const family = wantedFamily(opts);
        const usable = family === 0 ? addresses : addresses.filter((a: ResolvedAddress) => a.family === family);
        const chosen = usable.length > 0 ? usable : addresses;
        if (opts.all === true) {
          callback(null, chosen.map((a: ResolvedAddress) => ({ address: a.address, family: a.family })));
          return;
        }
        callback(null, chosen[0].address, chosen[0].family);
      },
      (err: unknown) => {
        callback(err instanceof Error ? (err as NodeJS.ErrnoException) : new Error(String(err)), '');
      }
    );
  };
}
