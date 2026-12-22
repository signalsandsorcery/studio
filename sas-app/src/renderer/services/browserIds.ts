/**
 * Ids for things the browser host stores (tracks, scenes, imported projects).
 *
 * The clock alone is not enough: a store counts from 1 again on every page load, so two tabs, or two stores made in the
 * same millisecond, issued the same id and one track's notes could land on another. The random part makes each id its own.
 */
const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';

function randomPart(length: number): string {
  const bytes = new Uint8Array(length);
  const source: Crypto | undefined = globalThis.crypto;
  if (source && typeof source.getRandomValues === 'function') source.getRandomValues(bytes);
  else for (let i = 0; i < length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  let out = '';
  for (const byte of bytes) out += ALPHABET[byte % ALPHABET.length];
  return out;
}

/** `<stem>-<random>`: the stem keeps what the caller wants readable (a prefix, the clock, a counter). */
export function uniqueBrowserId(stem: string): string {
  return `${stem}-${randomPart(8)}`;
}
