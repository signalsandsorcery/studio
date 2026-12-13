/**
 * S-395 (SDK 3.23.0) — `PluginHost.fetchUrlText`, host-free: read ONE web page or document the user linked and return
 * it as plain text. The mixin (`plugin-host-mixins/url-text.ts`) checks the capability and supplies the consent
 * function; everything else is here, with the DNS lookup, the dispatcher and `fetch` injectable so jest never touches
 * the network.
 *
 * The gates run in the SDK's order (`URL_TEXT_FAILURE_REASONS`): invalid-url → unsupported-scheme → blocked-address →
 * denied, again for every redirect target; then too-many-redirects, timeout, network, http-error, not-text, too-large.
 * Every outcome resolves (`{ ok: false, reason }`); nothing here rejects.
 *
 * - The address check runs twice: on the hostname before any socket (`isBlockedHostname`), and at CONNECT time in the
 *   undici Agent's `lookup` (`createGuardedLookup`), so DNS rebinding cannot slip a private address in between.
 * - It uses undici's own `fetch` + `Agent`, never Electron's `net.fetch` / a `session`: those carry the app's cookies
 *   and proxy credentials. No `Cookie` or `Authorization` header is ever sent; the plugin supplies no headers.
 * - One 20 s budget covers the whole fetch (redirects and body included) and pauses while a consent prompt is open.
 * - The log line names the plugin, origin, path (never the query: it can carry tokens), status, bytes, ms and outcome.
 *   The body and the text are never logged.
 */
import { Agent, fetch as undiciFetch, type Dispatcher, type Response } from 'undici';
import {
  URL_TEXT_LIMITS,
  clampUrlTextChars,
  googleDocsExportUrl,
  htmlToReadableText,
  isUrlTextContentType,
} from '@signalsandsorcery/plugin-sdk/url-text';
import type { UrlTextFailureReason, UrlTextRequest, UrlTextResult } from '../../../shared/types/plugin-sdk.types';
import {
  BLOCKED_ADDRESS_CODE,
  createGuardedLookup,
  defaultLookupAll,
  isBlockedHostname,
  type GuardedLookup,
  type LookupAllFn,
} from './address-guard';

/** The headers every hop sends — the only ones. */
export const URL_TEXT_ACCEPT = 'text/html,text/plain;q=0.9,*/*;q=0.1';

/** What the consent function is asked about: one origin of one fetch. */
export interface UrlTextConsentAsk {
  /** `scheme://hostname[:port]` — lowercase punycode hostname, default port omitted (WHATWG `URL.origin`). */
  origin: string;
  hostname: string;
  /** The URL the request goes to (fragment dropped, Google Docs rewrite applied). */
  url: URL;
  /** `http:` — the prompt says the link is not encrypted. */
  insecure: boolean;
}

/** Resolves true to allow this origin for this fetch. Must not reject (a rejection is treated as a refusal). */
export type UrlTextConsentFn = (ask: UrlTextConsentAsk) => Promise<boolean>;

export interface UrlTextFetchInit {
  dispatcher: Dispatcher;
  redirect: 'manual';
  method: 'GET';
  headers: Record<string, string>;
  signal: AbortSignal;
}

export type UrlTextFetchFn = (url: string, init: UrlTextFetchInit) => Promise<Response>;

export interface UrlTextLimits {
  maxBytes: number;
  maxRedirects: number;
  timeoutMs: number;
}

export interface UrlTextLogEntry {
  pluginId: string;
  origin: string | null;
  path: string | null;
  status: number | null;
  bytes: number;
  ms: number;
  outcome: 'ok' | UrlTextFailureReason;
  redirects: number;
}

export interface UrlTextFetchDeps {
  pluginId: string;
  /** `SignalsAndSorcery/<app version>`. */
  userAgent: string;
  consent: UrlTextConsentFn;
  /** DNS seam for the connect-time guard (default: `dns.lookup(…, { all: true })`). */
  lookupAll?: LookupAllFn;
  /** Dispatcher factory (default: an undici `Agent` whose sockets resolve through the guarded lookup). */
  createDispatcher?: (lookup: GuardedLookup) => Dispatcher;
  /** `fetch` seam (default: undici's `fetch`). */
  fetch?: UrlTextFetchFn;
  /** Test seam: smaller caps (production uses `URL_TEXT_LIMITS`). */
  limits?: Partial<UrlTextLimits>;
  now?: () => number;
  log?: (entry: UrlTextLogEntry) => void;
}

function defaultCreateDispatcher(lookup: GuardedLookup): Dispatcher {
  return new Agent({ connect: { lookup } });
}

function defaultLog(entry: UrlTextLogEntry): void {
  console.log(
    `[UrlText] plugin=${entry.pluginId} origin=${entry.origin ?? '-'} path=${entry.path ?? '-'} ` +
      `status=${entry.status ?? '-'} bytes=${entry.bytes} ms=${entry.ms} redirects=${entry.redirects} outcome=${entry.outcome}`
  );
}

type Prepared = { ok: true; url: URL } | { ok: false; reason: UrlTextFailureReason; detail: string };

/**
 * Steps 2–4 for one URL (the first, or a redirect target resolved against the current one): parse, refuse userinfo,
 * drop the fragment, require http(s), apply the Google Docs export rewrite, refuse a hostname that is local by name or
 * a blocked IP literal.
 */
export function prepareUrlTextTarget(raw: unknown, base?: URL): Prepared {
  if (typeof raw !== 'string' || raw.trim() === '') return { ok: false, reason: 'invalid-url', detail: 'No link was given.' };
  let url: URL;
  try {
    url = base ? new URL(raw, base) : new URL(raw.trim());
  } catch {
    return { ok: false, reason: 'invalid-url', detail: 'The link does not parse as a URL.' };
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, reason: 'invalid-url', detail: 'Links with a user name or password in them are not read.' };
  }
  url.hash = '';
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, reason: 'unsupported-scheme', detail: `Only https and http links can be read (got ${url.protocol}).` };
  }
  const docs = googleDocsExportUrl(url.toString());
  if (docs !== null) url = new URL(docs);
  if (isBlockedHostname(url.hostname)) {
    return { ok: false, reason: 'blocked-address', detail: `${url.hostname} is a local or private address.` };
  }
  return { ok: true, url };
}

/** The media type of a Content-Type, without parameters, lowercase ('' when absent). */
export function mediaTypeOf(contentType: string | null | undefined): string {
  return (contentType ?? '').split(';')[0].trim().toLowerCase();
}

function charsetFromContentType(contentType: string | null): string | null {
  const m = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType ?? '');
  return m ? m[1] : null;
}

/** `<meta charset="…">` or `<meta http-equiv="Content-Type" content="…; charset=…">` within the first 1 KB. */
function charsetFromHtmlHead(bytes: Uint8Array): string | null {
  const head = Buffer.from(bytes.subarray(0, 1024)).toString('latin1');
  const direct = /<meta[^>]*?\bcharset\s*=\s*["']?\s*([A-Za-z0-9._:-]+)/i.exec(head);
  return direct ? direct[1] : null;
}

/** Decode with the response's charset (or an HTML meta charset); an unknown label falls back to utf-8. */
export function decodeBody(bytes: Uint8Array, contentType: string | null): string {
  const media = mediaTypeOf(contentType);
  const isHtml = media === 'text/html' || media === 'application/xhtml+xml';
  const label = charsetFromContentType(contentType) ?? (isHtml ? charsetFromHtmlHead(bytes) : null) ?? 'utf-8';
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(label, { fatal: false });
  } catch {
    decoder = new TextDecoder('utf-8', { fatal: false });
  }
  return decoder.decode(bytes);
}

/** Cut `text` to `cap` UTF-16 units without leaving a lone high surrogate at the end. */
export function clampTextToCodePoint(text: string, cap: number): { text: string; truncated: boolean } {
  if (text.length <= cap) return { text, truncated: false };
  let end = cap;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), truncated: true };
}

/** The 20 s budget: one AbortController, paused while a consent prompt is open. */
class FetchBudget {
  private remaining: number;
  private startedAt: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  expired = false;

  constructor(
    timeoutMs: number,
    private readonly controller: AbortController,
    private readonly now: () => number
  ) {
    this.remaining = timeoutMs;
  }

  resume(): void {
    if (this.startedAt !== null || this.expired) return;
    this.startedAt = this.now();
    if (this.remaining <= 0) {
      this.fire();
      return;
    }
    this.timer = setTimeout(() => this.fire(), this.remaining);
  }

  pause(): void {
    if (this.startedAt === null) return;
    this.remaining -= this.now() - this.startedAt;
    this.startedAt = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private fire(): void {
    this.expired = true;
    this.controller.abort(new Error('url-text timeout'));
  }
}

function errorCodes(err: unknown): { codes: string[]; messages: string[] } {
  const codes: string[] = [];
  const messages: string[] = [];
  let cur: unknown = err;
  for (let depth = 0; depth < 6 && cur !== null && cur !== undefined; depth += 1) {
    if (typeof cur === 'object') {
      const code = (cur as { code?: unknown }).code;
      if (typeof code === 'string') codes.push(code);
      const message = (cur as { message?: unknown }).message;
      if (typeof message === 'string' && message !== '') messages.push(message);
      const errors = (cur as { errors?: unknown }).errors;
      if (Array.isArray(errors)) {
        for (const e of errors) {
          const c = (e as { code?: unknown } | null)?.code;
          if (typeof c === 'string') codes.push(c);
        }
      }
      cur = (cur as { cause?: unknown }).cause;
    } else {
      messages.push(String(cur));
      break;
    }
  }
  return { codes, messages };
}

/** A thrown fetch / body-read error as a reason: the budget's abort → timeout; the guard → blocked-address; else network. */
export function classifyFetchError(err: unknown, timedOut: boolean): { reason: UrlTextFailureReason; detail: string } {
  if (timedOut) return { reason: 'timeout', detail: `No complete answer within ${URL_TEXT_LIMITS.timeoutMs / 1000} s.` };
  const { codes, messages } = errorCodes(err);
  if (codes.includes(BLOCKED_ADDRESS_CODE)) {
    return { reason: 'blocked-address', detail: messages.find((m: string) => m.includes('non-public')) ?? 'The host resolves to a non-public address.' };
  }
  // The deepest code is the root cause (undici wraps `ECONNREFUSED` / `CERT_HAS_EXPIRED` / `ENOTFOUND` in `fetch failed`).
  const code = codes[codes.length - 1];
  const message = messages[messages.length - 1] ?? 'The request failed.';
  return { reason: 'network', detail: code ? `${code}: ${message}` : message };
}

async function cancelBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    /* already closed */
  }
}

type BodyRead = { ok: true; bytes: Uint8Array } | { ok: false; bytes: number };

/** Read the body with a byte counter; past `maxBytes` the stream is cancelled and the read reports too large. */
async function readCapped(res: Response, maxBytes: number): Promise<BodyRead> {
  const body = res.body;
  if (!body) return { ok: true, bytes: new Uint8Array(0) };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        /* closing anyway */
      }
      return { ok: false, bytes: total };
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return { ok: true, bytes: out };
}

/**
 * Fetch one user-linked page as text (steps 2–10 of the S-395 host brief; the capability check is the caller's).
 * Never rejects.
 */
export async function fetchUrlText(request: UrlTextRequest, deps: UrlTextFetchDeps): Promise<UrlTextResult> {
  const now = deps.now ?? Date.now;
  const limits: UrlTextLimits = {
    maxBytes: deps.limits?.maxBytes ?? URL_TEXT_LIMITS.maxBytes,
    maxRedirects: deps.limits?.maxRedirects ?? URL_TEXT_LIMITS.maxRedirects,
    timeoutMs: deps.limits?.timeoutMs ?? URL_TEXT_LIMITS.timeoutMs,
  };
  const log = deps.log ?? defaultLog;
  const startedAt = now();
  let current: URL | null = null;
  let status: number | null = null;
  let bytes = 0;
  let redirects = 0;

  const finish = (result: UrlTextResult): UrlTextResult => {
    try {
      log({
        pluginId: deps.pluginId,
        origin: current?.origin ?? null,
        path: current?.pathname ?? null,
        status,
        bytes,
        ms: now() - startedAt,
        outcome: result.ok ? 'ok' : (result.reason ?? 'network'),
        redirects,
      });
    } catch {
      /* logging never fails a fetch */
    }
    return result;
  };
  const fail = (reason: UrlTextFailureReason, detail: string, extra: Partial<UrlTextResult> = {}): UrlTextResult =>
    finish({ ok: false, reason, detail, ...extra });

  const first = prepareUrlTextTarget(request?.url);
  if (!first.ok) return fail(first.reason, first.detail);
  current = first.url;

  const controller = new AbortController();
  const budget = new FetchBudget(limits.timeoutMs, controller, now);
  const allowedOrigins = new Set<string>();
  let dispatcher: Dispatcher | null = null;
  try {
    dispatcher = (deps.createDispatcher ?? defaultCreateDispatcher)(createGuardedLookup(deps.lookupAll ?? defaultLookupAll));
    const fetchImpl: UrlTextFetchFn = deps.fetch ?? ((url: string, init: UrlTextFetchInit): Promise<Response> => undiciFetch(url, init));
    const headers: Record<string, string> = { Accept: URL_TEXT_ACCEPT, 'User-Agent': deps.userAgent };

    for (;;) {
      const target: URL = current;
      if (!allowedOrigins.has(target.origin)) {
        budget.pause();
        let allowed = false;
        try {
          allowed = await deps.consent({ origin: target.origin, hostname: target.hostname, url: target, insecure: target.protocol === 'http:' });
        } catch {
          allowed = false;
        }
        if (!allowed) return fail('denied', `Reading from ${target.hostname} was not allowed.`);
        allowedOrigins.add(target.origin);
      }
      budget.resume();

      let res: Response;
      try {
        res = await fetchImpl(target.toString(), { dispatcher, redirect: 'manual', method: 'GET', headers: { ...headers }, signal: controller.signal });
      } catch (err: unknown) {
        const c = classifyFetchError(err, budget.expired);
        return fail(c.reason, c.detail);
      }
      status = res.status;

      const location = res.headers.get('location');
      if (status >= 300 && status < 400 && location) {
        await cancelBody(res);
        if (redirects >= limits.maxRedirects) {
          return fail('too-many-redirects', `More than ${limits.maxRedirects} redirects.`, { status });
        }
        redirects += 1;
        const next = prepareUrlTextTarget(location, target);
        if (!next.ok) return fail(next.reason, next.detail, { status });
        current = next.url;
        continue;
      }

      if (status < 200 || status >= 300) {
        await cancelBody(res);
        return fail('http-error', `The site answered ${status}.`, { status });
      }

      const rawType = res.headers.get('content-type');
      const contentType = mediaTypeOf(rawType);
      if (!isUrlTextContentType(rawType)) {
        await cancelBody(res);
        return fail('not-text', `The link is ${contentType || 'of no stated type'}, not text.`, {
          status,
          ...(contentType ? { contentType } : {}),
        });
      }

      const declared = Number(res.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > limits.maxBytes) {
        await cancelBody(res);
        return fail('too-large', `The page is ${declared} bytes (the cap is ${limits.maxBytes}).`, { status, contentType });
      }

      let read: BodyRead;
      try {
        read = await readCapped(res, limits.maxBytes);
      } catch (err: unknown) {
        const c = classifyFetchError(err, budget.expired);
        return fail(c.reason, c.detail, { status });
      }
      if (!read.ok) {
        bytes = read.bytes;
        return fail('too-large', `The page passed the ${limits.maxBytes}-byte cap.`, { status, contentType });
      }
      bytes = read.bytes.byteLength;
      budget.stop();

      const decoded = decodeBody(read.bytes, rawType);
      const isHtml = contentType === 'text/html' || contentType === 'application/xhtml+xml';
      let text: string;
      let title: string | undefined;
      if (isHtml) {
        const readable = htmlToReadableText(decoded);
        text = readable.text;
        title = readable.title;
      } else {
        text = decoded.replace(/\r\n/g, '\n');
      }
      const clamped = clampTextToCodePoint(text, clampUrlTextChars(request?.maxChars));
      return finish({
        ok: true,
        text: clamped.text,
        ...(title ? { title } : {}),
        finalUrl: target.toString(),
        contentType,
        status,
        ...(clamped.truncated ? { truncated: true } : {}),
      });
    }
  } catch (err: unknown) {
    // Defensive: nothing above should throw, but this method never rejects.
    const c = classifyFetchError(err, budget.expired);
    return fail(c.reason, c.detail);
  } finally {
    budget.stop();
    if (dispatcher && !deps.createDispatcher) {
      dispatcher.close().catch(() => undefined);
    }
  }
}
