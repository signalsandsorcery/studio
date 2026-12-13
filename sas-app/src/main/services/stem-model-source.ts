import { get, type RequestOptions } from 'node:https';
import type { IncomingMessage } from 'node:http';

export interface StemModelHttpsSource {
  readonly url: string;
  readonly redirects?: readonly string[];
}

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 3;

function httpsUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.hash) return url;
  } catch {
    // Invalid URL from the built-in descriptor.
  }
  return undefined;
}

export function validModelHttpsSource(source: StemModelHttpsSource): boolean {
  const url = httpsUrl(source.url);
  const redirects = source.redirects ?? [];
  return !!url && redirects.length <= MAX_REDIRECTS
    && redirects.every(target => httpsUrl(target)?.origin === url.origin);
}

function requestModel(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
  const options: RequestOptions = { signal, headers: { 'Accept-Encoding': 'identity' } };
  return new Promise((resolve, reject) => {
    const request = get(url, options, resolve);
    request.once('error', reject);
    request.setTimeout(TIMEOUT_MS, () => request.destroy(new Error('The stem model download timed out.')));
  });
}

export async function openStemModelHttpsSource(
  source: StemModelHttpsSource,
  bytes: number,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  const initial = httpsUrl(source.url);
  if (!initial || !validModelHttpsSource(source)) throw new Error('The stem model source is unapproved.');
  const allowed = new Set((source.redirects ?? []).map(value => new URL(value).href));
  const visited = new Set<string>();
  let url = initial;
  while (!visited.has(url.href)) {
    visited.add(url.href);
    const response = await requestModel(url, signal);
    const code = response.statusCode ?? 0;
    if (REDIRECT_CODES.has(code)) {
      const location = response.headers.location;
      response.destroy();
      if (!location) throw new Error('The stem model redirect is unapproved.');
      const target = httpsUrl(new URL(location, url).href);
      if (!target || !allowed.has(target.href)) throw new Error('The stem model redirect is unapproved.');
      url = target;
      continue;
    }
    if (code !== 200) {
      response.destroy();
      throw new Error(`The stem model source returned HTTP ${code}.`);
    }
    const size = response.headers['content-length'];
    const encoding = response.headers['content-encoding'];
    if ((size !== undefined && Number(size) !== bytes) || (encoding !== undefined && encoding !== 'identity')) {
      response.destroy();
      throw new Error('The stem model response does not match the approved file size or encoding.');
    }
    return response;
  }
  throw new Error('The stem model source returned a redirect loop.');
}
