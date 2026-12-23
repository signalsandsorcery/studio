/**
 * How a Web track names a sound from the musician's own files: by the digest of its audio, in the preset id the track
 * already has. The id alone says how to play it, so a song needs no list of packs: `own:drum:<digest>` plays as
 * recorded on every key, `own:<root key>:<digest>` follows the keys.
 *
 * The panels see paths, `browser-own://<kind>/<pack>/…/<digest>/…`; the digest in them is the same one.
 */
const PRESET = /^own:(drum|\d{1,3}):([a-f0-9]{64})$/;
const ROOT = 'browser-own://';
const PATH = /^browser-own:\/\/(drums|instruments)\/[^/]+\/(?:[^/]+\/)?([a-f0-9]{64})\/(?:[^/]+\/)?[^/]+$/;

export interface OwnSound {
  sha256: string;
  /** The key the recording has, or null for a drum. */
  root: number | null;
}

export const ownSoundRoot = (kind: string, slug: string): string => `${ROOT}${kind}/${slug}`;
export const isOwnSoundPath = (path: unknown): path is string => typeof path === 'string' && path.startsWith(ROOT);

/** The digest in a panel's path to an own sample of `kind`, or null. */
export function ownSoundDigest(path: unknown, kind?: 'drums' | 'instruments'): string | null {
  const [, found, digest] = (typeof path === 'string' && PATH.exec(path)) || [];
  return digest && (!kind || kind === found) ? digest : null;
}

export const ownDrumPreset = (sha256: string): string => `own:drum:${sha256}`;
export const ownPitchedPreset = (sha256: string, root: number): string => `own:${Math.min(127, Math.max(0, Math.round(root)))}:${sha256}`;

export function parseOwnSound(presetId: unknown): OwnSound | null {
  const [, how, sha256] = (typeof presetId === 'string' && PRESET.exec(presetId)) || [];
  if (!sha256) return null;
  const root = how === 'drum' ? null : Number(how);
  return root !== null && root > 127 ? null : { sha256, root };
}
