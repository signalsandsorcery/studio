/**
 * @jest-environment node
 *
 * S-395: the fetchUrlText service, with `fetch`, the dispatcher and DNS injected — no test here reaches the network.
 * Every reason in URL_TEXT_FAILURE_REASONS but capability-denied (the mixin's gate; see
 * plugin-host-url-text.s395.test.ts), success for HTML / plain text / the Google Docs rewrite, the redirect rules
 * (re-checked targets, a new origin re-consented, https → http a new origin, the 6th redirect refused), the streamed
 * byte cap, maxChars truncation on a code-point boundary, charsets, and no Cookie / Authorization on any hop.
 *
 * One test drives the REAL undici Agent with the guarded lookup against a 127.0.0.1 server it starts itself: it
 * proves undici consults the guard at connect time (DNS rebinding) — the server must see zero requests.
 */
import { describe, it, expect, afterAll } from '@jest/globals';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { ReadableStream, type ReadableStreamDefaultController } from 'stream/web';
import { MockAgent, Response, type Dispatcher } from 'undici';
import { URL_TEXT_FAILURE_REASONS, URL_TEXT_LIMITS } from '@signalsandsorcery/plugin-sdk/url-text';
import {
  fetchUrlText,
  URL_TEXT_ACCEPT,
  type UrlTextConsentAsk,
  type UrlTextFetchDeps,
  type UrlTextFetchInit,
  type UrlTextLogEntry,
} from '../fetch-url-text';
import { BLOCKED_ADDRESS_CODE, type GuardedLookup, type ResolvedAddress } from '../address-guard';
import type { UrlTextFailureReason, UrlTextResult } from '../../../../shared/types/plugin-sdk.types';

const stubDispatcher = new MockAgent();
afterAll(async () => {
  await stubDispatcher.close();
});

type Handler = (init: UrlTextFetchInit) => Response | Promise<Response>;

interface Harness {
  deps: UrlTextFetchDeps;
  calls: Array<{ url: string; headers: Record<string, string>; init: UrlTextFetchInit }>;
  asks: UrlTextConsentAsk[];
  logs: UrlTextLogEntry[];
  lookup: () => GuardedLookup;
}

function harness(
  routes: Record<string, Handler>,
  opts: { consent?: (ask: UrlTextConsentAsk) => Promise<boolean>; resolve?: Record<string, ResolvedAddress[]>; limits?: UrlTextFetchDeps['limits'] } = {}
): Harness {
  const calls: Harness['calls'] = [];
  const asks: UrlTextConsentAsk[] = [];
  const logs: UrlTextLogEntry[] = [];
  let captured: GuardedLookup | null = null;
  const deps: UrlTextFetchDeps = {
    pluginId: 'test-plugin',
    userAgent: 'SignalsAndSorcery/9.9.9',
    consent: async (ask: UrlTextConsentAsk): Promise<boolean> => {
      asks.push(ask);
      return opts.consent ? opts.consent(ask) : true;
    },
    lookupAll: async (hostname: string): Promise<ResolvedAddress[]> => opts.resolve?.[hostname] ?? [{ address: '93.184.216.34', family: 4 }],
    createDispatcher: (lookup: GuardedLookup): Dispatcher => {
      captured = lookup;
      return stubDispatcher;
    },
    fetch: async (url: string, init: UrlTextFetchInit): Promise<Response> => {
      calls.push({ url, headers: { ...init.headers }, init });
      // What undici's connect does first: resolve the host through the dispatcher's lookup.
      const host = new URL(url).hostname;
      if (captured && opts.resolve?.[host]) {
        const err = await new Promise<NodeJS.ErrnoException | null>((resolve) => captured?.(host, { all: true }, (e) => resolve(e)));
        if (err) throw new TypeError('fetch failed', { cause: err });
      }
      const route = routes[url];
      if (!route) throw new TypeError('fetch failed', { cause: Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' }) });
      return route(init);
    },
    log: (entry: UrlTextLogEntry): void => {
      logs.push(entry);
    },
    ...(opts.limits ? { limits: opts.limits } : {}),
  };
  return { deps, calls, asks, logs, lookup: (): GuardedLookup => captured as GuardedLookup };
}

const html = (body: string, headers: Record<string, string> = {}): Handler => (): Response =>
  new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });
const text = (body: string, type = 'text/plain'): Handler => (): Response => new Response(body, { status: 200, headers: { 'content-type': type } });
const redirect = (location: string, status = 302): Handler => (): Response => new Response(null, { status, headers: { location } });

const failed = (r: UrlTextResult, reason: UrlTextFailureReason): void => {
  expect(r.ok).toBe(false);
  expect(r.reason).toBe(reason);
};

describe('fetchUrlText — success', () => {
  it('an HTML page: readable text and title, finalUrl, contentType without params, status', async () => {
    const h = harness({
      'https://example.com/lore': html('<html><head><title>The Lore</title><script>evil()</script></head><body><nav>Menu</nav><main><h1>Dragons</h1><p>They sleep.</p></main></body></html>'),
    });
    const r = await fetchUrlText({ url: 'https://example.com/lore#part-2', purpose: 'lyrics context' }, h.deps);
    expect(r).toEqual({ ok: true, text: 'Dragons\n\nThey sleep.', title: 'The Lore', finalUrl: 'https://example.com/lore', contentType: 'text/html', status: 200 });
    expect(h.calls.map((c) => c.url)).toEqual(['https://example.com/lore']); // the fragment never leaves
    expect(h.asks.map((a) => a.origin)).toEqual(['https://example.com']);
    expect(h.logs).toEqual([expect.objectContaining({ pluginId: 'test-plugin', origin: 'https://example.com', path: '/lore', status: 200, outcome: 'ok' })]);
  });

  it('plain text: \\r\\n normalised, no title', async () => {
    const h = harness({ 'https://example.com/a.txt': text('one\r\ntwo\r\n') });
    const r = await fetchUrlText({ url: 'https://example.com/a.txt', purpose: 'p' }, h.deps);
    expect(r).toEqual({ ok: true, text: 'one\ntwo\n', finalUrl: 'https://example.com/a.txt', contentType: 'text/plain', status: 200 });
  });

  it('a Google Doc link is fetched as its plain-text export, consented for docs.google.com; its redirect to another origin asks again', async () => {
    const exportUrl = 'https://docs.google.com/document/d/abc_123/export?format=txt';
    const h = harness({
      [exportUrl]: redirect('https://doc-0s-1a-docs.googleusercontent.com/export/xyz'),
      'https://doc-0s-1a-docs.googleusercontent.com/export/xyz': text('\uFEFFChapter one', 'text/plain; charset=utf-8'),
    });
    const r = await fetchUrlText({ url: 'https://docs.google.com/document/d/abc_123/edit?usp=sharing#heading=h.1', purpose: 'story bible' }, h.deps);
    expect(r.ok).toBe(true);
    expect(r.text).toBe('Chapter one');
    expect(h.calls[0].url).toBe(exportUrl);
    expect(h.asks.map((a) => a.origin)).toEqual(['https://docs.google.com', 'https://doc-0s-1a-docs.googleusercontent.com']);
    expect(r.finalUrl).toBe('https://doc-0s-1a-docs.googleusercontent.com/export/xyz');
  });

  it('JSON and XML are text; charsets decode (header, HTML meta, an unknown label falls back to utf-8)', async () => {
    const h = harness({
      'https://example.com/j': text('{"a":1}', 'application/json'),
      'https://example.com/latin': (): Response => new Response(new Uint8Array([0x63, 0x61, 0x66, 0xe9]), { status: 200, headers: { 'content-type': 'text/plain; charset=iso-8859-1' } }),
      'https://example.com/meta': (): Response =>
        new Response(new Uint8Array([...Buffer.from('<meta charset="iso-8859-7"><p>'), 0xe1, 0xe2, ...Buffer.from('</p>')]), {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      'https://example.com/bogus': (): Response => new Response(Buffer.from('hé', 'utf8'), { status: 200, headers: { 'content-type': 'text/plain; charset=x-not-a-charset' } }),
    });
    expect((await fetchUrlText({ url: 'https://example.com/j', purpose: 'p' }, h.deps)).text).toBe('{"a":1}');
    expect((await fetchUrlText({ url: 'https://example.com/latin', purpose: 'p' }, h.deps)).text).toBe('café');
    expect((await fetchUrlText({ url: 'https://example.com/meta', purpose: 'p' }, h.deps)).text).toBe('αβ'); // Greek, from the meta charset
    expect((await fetchUrlText({ url: 'https://example.com/bogus', purpose: 'p' }, h.deps)).text).toBe('hé');
  });

  it('maxChars truncates (truncated: true) on a code-point boundary; the cap is 200 000 whatever is asked', async () => {
    const h = harness({
      'https://example.com/t': text('abcdefghi\u{1F600}xyz'),
      'https://example.com/big': text('x'.repeat(URL_TEXT_LIMITS.maxChars + 50)),
    });
    const r = await fetchUrlText({ url: 'https://example.com/t', purpose: 'p', maxChars: 10 }, h.deps);
    expect(r).toMatchObject({ ok: true, text: 'abcdefghi', truncated: true }); // the emoji's high surrogate is not left alone
    const r2 = await fetchUrlText({ url: 'https://example.com/t', purpose: 'p', maxChars: 11 }, h.deps);
    expect(r2.text).toBe('abcdefghi\u{1F600}');
    const whole = await fetchUrlText({ url: 'https://example.com/t', purpose: 'p', maxChars: 100 }, h.deps);
    expect(whole.truncated).toBeUndefined();
    const big = await fetchUrlText({ url: 'https://example.com/big', purpose: 'p', maxChars: 10_000_000 }, h.deps);
    expect(big.text?.length).toBe(URL_TEXT_LIMITS.maxChars);
    expect(big.truncated).toBe(true);
  });

  it('every hop sends exactly Accept + User-Agent: no Cookie, no Authorization; GET, manual redirects', async () => {
    const h = harness({
      'https://a.example/1': redirect('/2', 301),
      'https://a.example/2': redirect('https://b.example/3', 307),
      'https://b.example/3': text('ok'),
    });
    const r = await fetchUrlText({ url: 'https://a.example/1', purpose: 'p' }, h.deps);
    expect(r.ok).toBe(true);
    expect(h.calls).toHaveLength(3);
    for (const c of h.calls) {
      expect(c.headers).toEqual({ Accept: URL_TEXT_ACCEPT, 'User-Agent': 'SignalsAndSorcery/9.9.9' });
      expect(Object.keys(c.headers).map((k) => k.toLowerCase())).not.toEqual(expect.arrayContaining(['cookie']));
      expect(Object.keys(c.headers).map((k) => k.toLowerCase())).not.toEqual(expect.arrayContaining(['authorization']));
      expect(c.init.method).toBe('GET');
      expect(c.init.redirect).toBe('manual');
      expect(c.init.dispatcher).toBe(stubDispatcher);
    }
  });
});

describe('fetchUrlText — the gates, in order', () => {
  it('invalid-url: unparsable, empty, not a string, user:pass@ — nothing asked or fetched', async () => {
    const h = harness({});
    for (const url of ['not a url', '', '   ', 'https://user:pw@example.com/', 'https://user@example.com/']) {
      failed(await fetchUrlText({ url, purpose: 'p' }, h.deps), 'invalid-url');
    }
    failed(await fetchUrlText({ url: 42 as unknown as string, purpose: 'p' }, h.deps), 'invalid-url');
    expect(h.asks).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  it('unsupported-scheme: ftp, file, data, javascript', async () => {
    const h = harness({});
    for (const url of ['ftp://example.com/x', 'file:///etc/passwd', 'data:text/plain,hi', 'javascript:alert(1)']) {
      failed(await fetchUrlText({ url, purpose: 'p' }, h.deps), 'unsupported-scheme');
    }
    expect(h.calls).toEqual([]);
  });

  it('blocked-address before any socket: local names and private / loopback / link-local / mapped literals', async () => {
    const h = harness({});
    for (const url of [
      'http://localhost:8080/', 'https://printer.local/', 'http://app.localhost/', 'http://127.0.0.1/', 'http://2130706433/',
      'http://10.1.2.3/', 'http://169.254.169.254/latest/meta-data', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[fd00::1]/',
    ]) {
      failed(await fetchUrlText({ url, purpose: 'p' }, h.deps), 'blocked-address');
    }
    expect(h.asks).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  it('blocked-address on a redirect to 127.0.0.1 (the target is re-checked)', async () => {
    const h = harness({ 'https://example.com/go': redirect('http://127.0.0.1:9/admin') });
    const r = await fetchUrlText({ url: 'https://example.com/go', purpose: 'p' }, h.deps);
    failed(r, 'blocked-address');
    expect(h.calls).toHaveLength(1);
  });

  it('blocked-address at connect time: a public name that resolves to 10.0.0.5 (DNS rebinding)', async () => {
    const h = harness({ 'https://rebind.example/': text('secret') }, { resolve: { 'rebind.example': [{ address: '10.0.0.5', family: 4 }] } });
    const r = await fetchUrlText({ url: 'https://rebind.example/', purpose: 'p' }, h.deps);
    failed(r, 'blocked-address');
    expect(r.text).toBeUndefined();
  });

  it('denied: the user refused (nothing is fetched); the consent sees origin, hostname, the url and http as insecure', async () => {
    const h = harness({ 'http://example.com/x?token=1': text('nope') }, { consent: async (): Promise<boolean> => false });
    const r = await fetchUrlText({ url: 'http://Example.COM:80/x?token=1', purpose: 'p' }, h.deps);
    failed(r, 'denied');
    expect(h.calls).toEqual([]);
    expect(h.asks).toEqual([expect.objectContaining({ origin: 'http://example.com', hostname: 'example.com', insecure: true })]);
    expect(h.logs[0]).toMatchObject({ outcome: 'denied', path: '/x' }); // never the query
    expect(JSON.stringify(h.logs)).not.toContain('token');
  });

  it('a consent function that rejects is a refusal', async () => {
    const h = harness({ 'https://example.com/': text('x') }, { consent: async (): Promise<boolean> => Promise.reject(new Error('boom')) });
    failed(await fetchUrlText({ url: 'https://example.com/', purpose: 'p' }, h.deps), 'denied');
  });

  it('https → http on the same host is a new origin: consent is asked again (and its refusal stops the fetch)', async () => {
    const h = harness(
      { 'https://example.com/a': redirect('http://example.com/b'), 'http://example.com/b': text('plain') },
      { consent: async (ask: UrlTextConsentAsk): Promise<boolean> => !ask.insecure }
    );
    const r = await fetchUrlText({ url: 'https://example.com/a', purpose: 'p' }, h.deps);
    failed(r, 'denied');
    expect(h.asks.map((a) => [a.origin, a.insecure])).toEqual([
      ['https://example.com', false],
      ['http://example.com', true],
    ]);
    expect(h.calls.map((c) => c.url)).toEqual(['https://example.com/a']);
  });

  it('a same-origin redirect is not re-consented', async () => {
    const h = harness({ 'https://example.com/a': redirect('/b'), 'https://example.com/b': text('ok') });
    expect((await fetchUrlText({ url: 'https://example.com/a', purpose: 'p' }, h.deps)).ok).toBe(true);
    expect(h.asks).toHaveLength(1);
  });

  it('too-many-redirects: 5 are followed, the 6th is refused', async () => {
    const routes: Record<string, Handler> = {};
    for (let i = 0; i < 6; i += 1) routes[`https://example.com/${i}`] = redirect(`/${i + 1}`);
    routes['https://example.com/6'] = text('end');
    const h = harness(routes);
    const r = await fetchUrlText({ url: 'https://example.com/0', purpose: 'p' }, h.deps);
    failed(r, 'too-many-redirects');
    expect(h.calls).toHaveLength(6);
    const five = harness({ ...routes, 'https://example.com/5': text('end') });
    expect((await fetchUrlText({ url: 'https://example.com/0', purpose: 'p' }, five.deps)).text).toBe('end');
  });

  it('timeout: the budget aborts a stalled fetch', async () => {
    const h = harness(
      {
        'https://slow.example/': (init: UrlTextFetchInit): Promise<Response> =>
          new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))),
      },
      { limits: { timeoutMs: 40 } }
    );
    const r = await fetchUrlText({ url: 'https://slow.example/', purpose: 'p' }, h.deps);
    failed(r, 'timeout');
  });

  it('timeout: time spent in the consent prompt is not counted', async () => {
    const h = harness(
      { 'https://example.com/': text('ok') },
      { consent: (): Promise<boolean> => new Promise((resolve) => setTimeout(() => resolve(true), 120)), limits: { timeoutMs: 60 } }
    );
    const r = await fetchUrlText({ url: 'https://example.com/', purpose: 'p' }, h.deps);
    expect(r.ok).toBe(true);
  });

  it('network: refused, TLS and DNS failures, with the cause in detail', async () => {
    const thrower = (code: string): Handler => (): Response => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error(`connect ${code}`), { code }) });
    };
    const h = harness({ 'https://refused.example/': thrower('ECONNREFUSED'), 'https://tls.example/': thrower('CERT_HAS_EXPIRED') });
    const refused = await fetchUrlText({ url: 'https://refused.example/', purpose: 'p' }, h.deps);
    failed(refused, 'network');
    expect(refused.detail).toContain('ECONNREFUSED');
    const tls = await fetchUrlText({ url: 'https://tls.example/', purpose: 'p' }, h.deps);
    failed(tls, 'network');
    expect(tls.detail).toContain('CERT_HAS_EXPIRED');
    const nxdomain = await fetchUrlText({ url: 'https://nowhere.example/', purpose: 'p' }, h.deps);
    failed(nxdomain, 'network');
    expect(nxdomain.detail).toContain('ENOTFOUND');
  });

  it('http-error: a non-2xx final status, with status', async () => {
    const h = harness({
      'https://example.com/404': (): Response => new Response('missing', { status: 404, headers: { 'content-type': 'text/html' } }),
      'https://example.com/304': (): Response => new Response(null, { status: 304 }),
    });
    expect(await fetchUrlText({ url: 'https://example.com/404', purpose: 'p' }, h.deps)).toMatchObject({ ok: false, reason: 'http-error', status: 404 });
    expect(await fetchUrlText({ url: 'https://example.com/304', purpose: 'p' }, h.deps)).toMatchObject({ ok: false, reason: 'http-error', status: 304 });
  });

  it('not-text: an image is refused with its contentType, and its body is cancelled unread', async () => {
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller: ReadableStreamDefaultController<Uint8Array>): void {
        pulled += 1;
        controller.enqueue(new Uint8Array(1024));
      },
      cancel(): void {
        cancelled = true;
      },
    });
    const h = harness({
      'https://example.com/cat.png': (): Response => new Response(body, { status: 200, headers: { 'content-type': 'image/png' } }),
      // A byte body gets no default Content-Type: a missing type is not text.
      'https://example.com/untyped': (): Response => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    });
    const r = await fetchUrlText({ url: 'https://example.com/cat.png', purpose: 'p' }, h.deps);
    expect(r).toMatchObject({ ok: false, reason: 'not-text', contentType: 'image/png', status: 200 });
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(1); // at most the stream's own first pull, never read through
    failed(await fetchUrlText({ url: 'https://example.com/untyped', purpose: 'p' }, h.deps), 'not-text');
  });

  it('too-large: a declared content-length over the cap, before reading', async () => {
    const h = harness({
      'https://example.com/huge': (): Response =>
        new Response('small really', { status: 200, headers: { 'content-type': 'text/plain', 'content-length': String(URL_TEXT_LIMITS.maxBytes + 1) } }),
    });
    expect(await fetchUrlText({ url: 'https://example.com/huge', purpose: 'p' }, h.deps)).toMatchObject({ ok: false, reason: 'too-large', status: 200 });
  });

  it('too-large: a streamed 2 MiB + 1 byte body with no content-length is cut off by the byte counter', async () => {
    const chunk = 64 * 1024;
    let sent = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller: ReadableStreamDefaultController<Uint8Array>): void {
        const left = URL_TEXT_LIMITS.maxBytes + 1 - sent;
        if (left <= 0) {
          controller.close();
          return;
        }
        const n = Math.min(chunk, left);
        sent += n;
        controller.enqueue(new Uint8Array(n).fill(0x61));
      },
      cancel(): void {
        cancelled = true;
      },
    });
    const h = harness({ 'https://example.com/stream': (): Response => new Response(body, { status: 200, headers: { 'content-type': 'text/plain' } }) });
    const r = await fetchUrlText({ url: 'https://example.com/stream', purpose: 'p' }, h.deps);
    expect(r).toMatchObject({ ok: false, reason: 'too-large' });
    expect(h.logs[0]).toMatchObject({ outcome: 'too-large', bytes: URL_TEXT_LIMITS.maxBytes + 1 });
    // A body that never ends is cut off by the counter too (and the stream is cancelled, not drained).
    cancelled = false;
    let endlessSent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller: ReadableStreamDefaultController<Uint8Array>): void {
        endlessSent += chunk;
        controller.enqueue(new Uint8Array(chunk).fill(0x62));
      },
      cancel(): void {
        cancelled = true;
      },
    });
    const h2 = harness({ 'https://example.com/endless': (): Response => new Response(endless, { status: 200, headers: { 'content-type': 'text/plain' } }) });
    expect(await fetchUrlText({ url: 'https://example.com/endless', purpose: 'p' }, h2.deps)).toMatchObject({ ok: false, reason: 'too-large' });
    expect(cancelled).toBe(true);
    expect(endlessSent).toBeLessThanOrEqual(URL_TEXT_LIMITS.maxBytes + 4 * chunk);
    // Exactly at the cap is fine.
    const exact = harness({ 'https://example.com/exact': text('a'.repeat(URL_TEXT_LIMITS.maxBytes)) });
    expect((await fetchUrlText({ url: 'https://example.com/exact', purpose: 'p' }, exact.deps)).ok).toBe(true);
  });

  it('covers every SDK failure reason but capability-denied (that gate is the mixin\'s)', () => {
    // The reasons asserted above, one block each; this keeps the list honest if the SDK adds one.
    expect([...URL_TEXT_FAILURE_REASONS].filter((r) => r !== 'capability-denied').sort()).toEqual(
      ['blocked-address', 'denied', 'http-error', 'invalid-url', 'network', 'not-text', 'timeout', 'too-large', 'too-many-redirects', 'unsupported-scheme'].sort()
    );
  });
});

describe('the real undici Agent consults the guard at connect time', () => {
  it('a name resolving to 127.0.0.1 never reaches the loopback server listening there', async () => {
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('should never be read');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    try {
      const asks: string[] = [];
      const r = await fetchUrlText(
        { url: `http://rebind.example:${port}/`, purpose: 'p' },
        {
          pluginId: 'test-plugin',
          userAgent: 'SignalsAndSorcery/test',
          consent: async (ask: UrlTextConsentAsk): Promise<boolean> => {
            asks.push(ask.origin);
            return true;
          },
          lookupAll: async (): Promise<ResolvedAddress[]> => [{ address: '127.0.0.1', family: 4 }],
          log: (): void => undefined,
        }
      );
      expect(r).toMatchObject({ ok: false, reason: 'blocked-address' });
      expect(asks).toEqual([`http://rebind.example:${port}`]);
      expect(hits).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('the guard error code is the one the service maps', () => {
    expect(BLOCKED_ADDRESS_CODE).toBe('SAS_URL_TEXT_BLOCKED_ADDRESS');
  });
});
