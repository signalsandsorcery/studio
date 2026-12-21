/**
 * Enharmonic-aware musical key comparison — ONE implementation shared by `sas_audition`'s verdict and
 * the S-389 outcome verifier's `key_eq` (moved here from audition-tools.ts unchanged).
 */

/** Pitch-class indices, enharmonic-aware (Db === C#, Cb === B, …). */
const PITCH_CLASS: Record<string, number> = {
  'c': 0, 'b#': 0,
  'c#': 1, 'db': 1,
  'd': 2,
  'd#': 3, 'eb': 3,
  'e': 4, 'fb': 4,
  'f': 5, 'e#': 5,
  'f#': 6, 'gb': 6,
  'g': 7,
  'g#': 8, 'ab': 8,
  'a': 9,
  'a#': 10, 'bb': 10,
  'b': 11, 'cb': 11,
};

/**
 * Normalize Unicode sharp/flat accidentals (♯/♭) to ASCII (#/b).
 */
export function normalizeAccidentals(text: string): string {
  return text.replace(/\u266F/g, '#').replace(/\u266D/g, 'b');
}

export function pitchClassOf(key: string | null | undefined): number | null {
  if (!key) return null;
  const norm = normalizeAccidentals(key.trim().toLowerCase());
  return PITCH_CLASS[norm] ?? null;
}

export function normalizeMode(mode: string | null | undefined): string | null {
  if (!mode) return null;
  const m = mode.trim().toLowerCase();
  if (m.startsWith('maj') || m === 'ionian') return 'major';
  if (m.startsWith('min') || m === 'aeolian') return 'minor';
  return m;
}

/**
 * Enharmonic-aware key comparison. Returns null when either side is
 * unknown (no contract key, or detection failed) — "can't check" must
 * never read as "mismatch".
 */
export function compareKeys(
  measuredKey: string | null,
  measuredMode: string | null,
  contractKey: string | null,
  contractMode: string | null,
): boolean | null {
  const mPc = pitchClassOf(measuredKey);
  const cPc = pitchClassOf(contractKey);
  if (mPc === null || cPc === null) return null;
  if (mPc !== cPc) return false;
  const mMode = normalizeMode(measuredMode);
  const cMode = normalizeMode(contractMode);
  // Same tonic with unknown mode on either side counts as a match — the
  // tonic is the load-bearing constraint users name ("in F minor").
  if (mMode === null || cMode === null) return true;
  return mMode === cMode;
}

/**
 * Parse a key written as text — "F# minor", "Db min", "C#m", "C:min", "A" — into tonic + mode
 * (mode null when not stated). Returns null when no tonic can be read.
 */
export function parseKeyText(text: string): { tonic: string; mode: string | null } | null {
  const trimmed = text.trim();
  const match = /^([A-Ga-g](?:#|b|♯|♭)?)\s*[:\s]?\s*(.*)$/u.exec(trimmed);
  if (!match) return null;
  const tonic = match[1];
  if (pitchClassOf(tonic) === null) return null;
  let rest = match[2].trim();
  if (rest === 'm') rest = 'minor';
  return { tonic, mode: rest === '' ? null : rest };
}
