/**
 * Ids for things the browser host stores (tracks, scenes, imported projects).
 *
 * The clock alone is not enough: a store counts from 1 again on every page load, so two tabs, or two stores made in the
 * same millisecond, issued the same id and one track's notes could land on another. The random part makes each id its own.
 */
const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';

/** The parts of `crypto` an id is made from. A host may lack either. */
export type RandomSource = Partial<Pick<Crypto, 'randomUUID' | 'getRandomValues'>>;

function randomPart(length: number): string {
  const bytes = new Uint8Array(length);
  const source: Crypto | undefined = globalThis.crypto;
  if (source && typeof source.getRandomValues === 'function') source.getRandomValues(bytes);
  else for (let i = 0; i < length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  let out = '';
  for (const byte of bytes) out += ALPHABET[byte % ALPHABET.length];
  return out;
}

/**
 * The ids of one edit, chosen before it is made: every one follows from `seed`, a random UUID of its own. An edit that
 * is made again from its note then gives the very same scenes and tracks.
 */
export interface EditIds { readonly seed: string; drawn: number }
let editIds: EditIds | null = null;

/** Those of the edit that is being asked for or made right now. */
export const currentEditIds = (): EditIds | null => editIds;

/** Runs `make`, up to its first wait, with the ids of this edit. */
export function withEditIds<T>(ids: EditIds | null, make: () => T): T {
  const outer = editIds;
  editIds = ids;
  try { return make(); } finally { editIds = outer; }
}

/** The seed with its last 48 bits counted on: still a version 4 UUID, and 74 random bits are the edit's own. */
function nthId(ids: EditIds): string {
  ids.drawn += 1;
  const last = (parseInt(ids.seed.slice(-12), 16) + ids.drawn) % 2 ** 48;
  return ids.seed.slice(0, -12) + last.toString(16).padStart(12, '0');
}

/**
 * The id of a new scene or track, created or copied: a random UUID, the shape Desktop gives them. It is 36 bytes of
 * lower-case letters, digits and single hyphens, and it is never made from the id of another thing, a name or the
 * clock. A copy's id used to be its source's id with a suffix, so a copy of a copy of a copy outgrew the 64 bytes
 * a playable file allows (30, 58, 86 bytes).
 */
export function newBrowserEntityId(source: RandomSource | undefined = globalThis.crypto): string {
  if (editIds) return nthId(editIds);
  if (source && typeof source.randomUUID === 'function') return source.randomUUID();
  // A host without randomUUID (an insecure origin, an old engine, a test host): the same version 4 layout.
  const bytes = new Uint8Array(16);
  if (source && typeof source.getRandomValues === 'function') source.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** `<stem>-<random>`: the stem keeps what the caller wants readable (a prefix, the clock, a counter). */
export function uniqueBrowserId(stem: string): string {
  return `${stem}-${randomPart(8)}`;
}
