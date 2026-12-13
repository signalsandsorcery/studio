/**
 * Minimal music-theory helpers the brain needs today.
 *
 * DESTINED FOR @signalsandsorcery/music-core (blueprint §9): role buckets and
 * LUFS targets mirror sas-app's instrument-classification / the gateway flat
 * generator VALUE-FOR-VALUE — when music-core is extracted these become
 * imports, not copies. Key parsing is deliberately tolerant: manifest keys
 * are free-ish text from LLM extraction ("A minor", "F# min", "Cmaj").
 */

export const ROLE_BUCKETS: Record<string, number> = {
  kicks: 0, drums: 0, snares: 0, hats: 0, perc: 0, cymbals: 0,
  '808s': 1, bass: 1,
  keys: 2, chords: 2, pads: 2, strings: 2, plucked: 2,
};
export const DEFAULT_BUCKET = 3; // lead/arp/vocals/atmospheres/fx/unknown

/** Pre-master role LUFS-I targets (mirrors gateway flat_generator). */
export const ROLE_LUFS_TARGETS: Record<string, number> = {
  kicks: -13, drums: -14, snares: -15, hats: -19, perc: -19, cymbals: -20,
  '808s': -13, bass: -13, pads: -19, keys: -17, chords: -18, lead: -15,
  arp: -17, plucked: -17, strings: -18, brass: -16, winds: -16, bells: -18,
  vocals: -14, atmospheres: -22, fx: -18,
};

/**
 * RAW → canonical role families. The platform stores tracks.role RAW —
 * drum-kit piece names ('snare-standard', 'hat-closed', 'cymbal-ride',
 * 'foley-perc') and singular forms ('kick') — while the brain's vocabulary
 * is canonical plural family tokens. Without this mapping an entire drum
 * section falls into the color bucket (jazz-funk 2026-08-06: kicks held to
 * the block midpoint by half_entry, no LUFS trims on drums). Mirrors the
 * platform's read-time normalizePluginRole convention: normalize at the
 * boundary, never re-store.
 */
const ROLE_ALIASES: Record<string, string> = {
  kick: 'kicks', snare: 'snares', clap: 'snares', hat: 'hats', hihat: 'hats',
  cymbal: 'cymbals', ride: 'cymbals', crash: 'cymbals', tom: 'drums',
  drum: 'drums', shaker: 'perc', rim: 'perc', foley: 'perc',
  percussion: 'perc', '808': '808s', sub: '808s', pad: 'pads',
  string: 'strings', chord: 'chords', key: 'keys', vocal: 'vocals',
  atmosphere: 'atmospheres', bell: 'bells', wind: 'winds', pluck: 'plucked',
};

const CANONICAL_ROLES: Set<string> = new Set([
  ...Object.keys(ROLE_BUCKETS),
  ...Object.keys(ROLE_LUFS_TARGETS),
]);

export function normalizeRole(role: string | null | undefined): string | null {
  if (!role) return null;
  const raw = role.trim().toLowerCase();
  if (CANONICAL_ROLES.has(raw)) return raw;
  for (const segment of raw.split(/[-_\s]+/)) {
    if (CANONICAL_ROLES.has(segment)) return segment;
    const alias = ROLE_ALIASES[segment];
    if (alias) return alias;
  }
  return raw;
}

export function bucketForRole(role: string | null | undefined): number {
  const normalized = normalizeRole(role);
  if (!normalized) return DEFAULT_BUCKET;
  return ROLE_BUCKETS[normalized] ?? DEFAULT_BUCKET;
}

/** Auto-mix LUFS target for a (raw or canonical) role; undefined = no trim. */
export function lufsTargetForRole(role: string | null | undefined): number | undefined {
  const normalized = normalizeRole(role);
  return normalized ? ROLE_LUFS_TARGETS[normalized] : undefined;
}

const NOTE_TO_PC: Record<string, number> = {
  c: 0, 'c#': 1, db: 1, d: 2, 'd#': 3, eb: 3, e: 4, f: 5, 'f#': 6, gb: 6,
  g: 7, 'g#': 8, ab: 8, a: 9, 'a#': 10, bb: 10, b: 11,
};

export interface ParsedKey {
  pitchClass: number;
  mode: 'major' | 'minor';
}

export function parseKey(raw: string | null | undefined): ParsedKey | null {
  if (!raw) return null;
  const text = raw.trim().toLowerCase();
  // End-anchored: a bare note or note+mode ONLY — otherwise free text like
  // "garbage" would match its leading letter as a key.
  const match = text.match(/^([a-g](?:#|b)?)\s*[:\s-]?\s*(maj(?:or)?|min(?:or)?|m)?\s*$/);
  if (!match) return null;
  const pitchClass = NOTE_TO_PC[match[1]];
  if (pitchClass === undefined) return null;
  const modeToken = match[2] ?? '';
  const mode: 'major' | 'minor' = modeToken.startsWith('maj') || modeToken === '' ? 'major' : 'minor';
  return { pitchClass, mode };
}

/** Relative-major pitch class (A minor → C). */
function relativeMajorPc(key: ParsedKey): number {
  return key.mode === 'major' ? key.pitchClass : (key.pitchClass + 3) % 12;
}

export type KeyRelationship = 'same' | 'relative' | 'near' | 'distant' | 'unknown';

/** Circle-of-fifths distance between relative majors → blend strategy class. */
export function keyRelationship(
  a: string | null | undefined,
  b: string | null | undefined
): KeyRelationship {
  const ka = parseKey(a);
  const kb = parseKey(b);
  if (!ka || !kb) return 'unknown';
  if (ka.pitchClass === kb.pitchClass && ka.mode === kb.mode) return 'same';
  const ra = relativeMajorPc(ka);
  const rb = relativeMajorPc(kb);
  if (ra === rb) return 'relative';
  // Position on the circle of fifths: pc → (pc·7) mod 12 (a bijection, since a
  // fifth is 7 semitones). Distance = circular distance between positions.
  const cof = (pc: number): number => (pc * 7) % 12;
  const delta = Math.abs(cof(ra) - cof(rb));
  const steps = Math.min(delta, 12 - delta);
  return steps <= 2 ? 'near' : 'distant';
}
