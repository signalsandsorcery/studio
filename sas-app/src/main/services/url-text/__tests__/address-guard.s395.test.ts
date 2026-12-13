/**
 * @jest-environment node
 *
 * S-395: the public-address rule for fetchUrlText — the blocked ranges (IPv4, IPv6, IPv4-mapped in both spellings),
 * names that are local by name, and the connect-time guarded lookup (every resolved address checked; both lookup
 * shapes Node asks for). DNS is injected: nothing here resolves a real name.
 */
import { describe, it, expect } from '@jest/globals';
import type * as dns from 'dns';
import {
  BLOCKED_ADDRESS_CODE,
  createGuardedLookup,
  isBlockedHostname,
  isBlockedIp,
  isLocalHostname,
  mappedIpv4,
  type ResolvedAddress,
} from '../address-guard';

describe('isBlockedIp', () => {
  it.each([
    '0.0.0.0', '0.1.2.3', '10.0.0.5', '100.64.0.1', '100.127.255.255', '127.0.0.1', '127.255.255.254',
    '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.8', '192.168.1.1', '198.18.0.1', '198.19.255.255',
    '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255',
  ])('IPv4 %s is blocked', (ip: string) => {
    expect(isBlockedIp(ip)).toBe(true);
  });

  it.each(['8.8.8.8', '1.1.1.1', '100.63.255.255', '100.128.0.0', '172.15.255.255', '172.32.0.0', '192.0.1.1', '198.17.255.255', '198.20.0.0', '93.184.216.34'])(
    'IPv4 %s is public',
    (ip: string) => {
      expect(isBlockedIp(ip)).toBe(false);
    }
  );

  it.each(['::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'febf::1', 'ff02::1', '[::1]', 'fe80::1%en0'])('IPv6 %s is blocked', (ip: string) => {
    expect(isBlockedIp(ip)).toBe(true);
  });

  it.each(['2606:4700:4700::1111', '2001:4860:4860::8888'])('IPv6 %s is public', (ip: string) => {
    expect(isBlockedIp(ip)).toBe(false);
  });

  it('checks an IPv4-mapped IPv6 address as its IPv4 address, in either spelling', () => {
    expect(mappedIpv4('::ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(mappedIpv4('::ffff:7f00:1')).toBe('127.0.0.1');
    expect(mappedIpv4('0:0:0:0:0:ffff:0a00:0005')).toBe('10.0.0.5');
    expect(mappedIpv4('2606:4700::1')).toBeNull();
    expect(isBlockedIp('::ffff:127.0.0.1')).toBe(true);
    expect(isBlockedIp('::ffff:7f00:1')).toBe(true);
    expect(isBlockedIp('::ffff:a00:5')).toBe(true);
    expect(isBlockedIp('::ffff:8.8.8.8')).toBe(false);
  });

  it('anything that is not an IP address counts as blocked', () => {
    expect(isBlockedIp('example.com')).toBe(true);
    expect(isBlockedIp('')).toBe(true);
  });
});

describe('hostnames', () => {
  it('local by name: localhost, *.localhost, *.local (any case, trailing dot)', () => {
    for (const h of ['localhost', 'LOCALHOST', 'app.localhost', 'printer.local', 'Printer.Local.', 'localhost.']) {
      expect(isLocalHostname(h)).toBe(true);
      expect(isBlockedHostname(h)).toBe(true);
    }
    expect(isLocalHostname('localhost.example.com')).toBe(false);
    expect(isLocalHostname('local.example.com')).toBe(false);
  });

  it('a blocked IP literal is refused before any socket; a DNS name waits for the connect-time check', () => {
    expect(isBlockedHostname('127.0.0.1')).toBe(true);
    expect(isBlockedHostname('[::1]')).toBe(true);
    expect(isBlockedHostname('[::ffff:7f00:1]')).toBe(true);
    expect(isBlockedHostname('8.8.8.8')).toBe(false);
    expect(isBlockedHostname('example.com')).toBe(false);
  });
});

type LookupResult = { err: NodeJS.ErrnoException | null; address?: string | dns.LookupAddress[]; family?: number };

function runLookup(addresses: ResolvedAddress[] | Error, options: dns.LookupOptions): Promise<LookupResult> {
  const lookup = createGuardedLookup(async (): Promise<ResolvedAddress[]> => {
    if (addresses instanceof Error) throw addresses;
    return addresses;
  });
  return new Promise((resolve) => {
    lookup('host.example', options, (err, address, family) => resolve({ err, address, family }));
  });
}

describe('createGuardedLookup (connect time)', () => {
  it('a public name: the first address (single shape) or every address ({ all: true })', async () => {
    const addrs: ResolvedAddress[] = [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1::248', family: 6 },
    ];
    expect(await runLookup(addrs, {})).toEqual({ err: null, address: '93.184.216.34', family: 4 });
    expect(await runLookup(addrs, { family: 6 })).toEqual({ err: null, address: '2606:2800:220:1::248', family: 6 });
    expect(await runLookup(addrs, { all: true })).toEqual({ err: null, address: addrs, family: undefined });
  });

  it('ANY blocked address fails the connect with the guard code (one public + one private is refused)', async () => {
    const r = await runLookup([{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }], { all: true });
    expect(r.err?.code).toBe(BLOCKED_ADDRESS_CODE);
    expect(r.err?.message).toContain('10.0.0.5');
    const mapped = await runLookup([{ address: '::ffff:127.0.0.1', family: 6 }], {});
    expect(mapped.err?.code).toBe(BLOCKED_ADDRESS_CODE);
  });

  it('a DNS failure passes through as itself (the service maps it to network)', async () => {
    const dnsErr: NodeJS.ErrnoException = Object.assign(new Error('getaddrinfo ENOTFOUND host.example'), { code: 'ENOTFOUND' });
    expect((await runLookup(dnsErr, {})).err?.code).toBe('ENOTFOUND');
    expect((await runLookup([], {})).err?.code).toBe('ENOTFOUND');
  });
});
