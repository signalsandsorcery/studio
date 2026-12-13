/**
 * Tempo LABELS carried by a loop's path — the ground truth a fit must trust
 * over the MIR-detected `bpm` column (which is rounded to an integer and is
 * frequently an exact half/double-time error).
 *
 * Two conventions are read, in priority order:
 *   1. FOLDER label — the immediate parent directory is a bare integer
 *      (`…/SAS Sample Library/124/loop.wav`, the distributed library) or an
 *      integer with a bpm suffix (`…/Loops/110bpm/x.wav`, common in Splice
 *      packs).
 *   2. FILENAME label — a delimited token in the basename: an explicit
 *      `150BPM` / `150bpm` always wins; otherwise a bare 2–3 digit token in a
 *      musical tempo range (`JRICK_150_drum_loop…`, `BB3_90_drum_break…`,
 *      `fgdk_drum_loop_pots_percussion_120`) is accepted only when it is the
 *      SINGLE such candidate — two plausible tokens is ambiguous and yields
 *      null (the caller falls back to MIR).
 *
 * Pure path/string parsing, no I/O. Returns null when nothing is labeled.
 */
import path from 'path';

/** Plausible range for a folder label or an explicit `NNNbpm` token. */
export const MIN_LABEL_BPM = 40;
export const MAX_LABEL_BPM = 300;
/**
 * Tighter range for a BARE numeric filename token — wide enough for every
 * common loop tempo, narrow enough to reject `808`, `01`, `2024` and the like.
 */
export const MIN_BARE_TOKEN_BPM = 60;
export const MAX_BARE_TOKEN_BPM = 200;

const FOLDER_LABEL = /^(\d{2,3})\s*(?:bpm)?$/i;
const EXPLICIT_TOKEN = /^(\d{2,3})bpm$/i;
/**
 * Fractional half of a decimal tempo split by the tokenizer: Splice's
 * tempo-synced export writes `94.000bpm` / `_94_000bpm` (→ `94` + `000bpm`).
 */
const FRACTION_TOKEN = /^(\d{3})bpm$/i;
const BARE_TOKEN = /^\d{2,3}$/;
const TOKEN_SPLIT = /[\s_\-.,()[\]]+/;

function inRange(v: number, lo: number, hi: number): boolean {
  return Number.isFinite(v) && v >= lo && v <= hi;
}

/**
 * The immediate parent directory as a tempo label (`124`, `110bpm`), or null.
 * `…/2024/take.wav` and `…/drums/kick.wav` are correctly ignored.
 */
export function parseFolderBpm(originalPath: string | null | undefined): number | null {
  if (!originalPath) return null;
  const parent = path.basename(path.dirname(originalPath));
  const m = FOLDER_LABEL.exec(parent);
  if (!m) return null;
  const bpm = parseInt(m[1], 10);
  return inRange(bpm, MIN_LABEL_BPM, MAX_LABEL_BPM) ? bpm : null;
}

/** One tempo-looking token in a basename. */
export interface BpmCandidate {
  bpm: number;
  /** `explicit` = `150bpm`; `decimal` = `94_000bpm` / `94.000bpm`; `bare` = `150`. */
  kind: 'explicit' | 'decimal' | 'bare';
  /** Token index — later = closer to the end of the name. */
  index: number;
}

/**
 * Every tempo-looking token in the basename, in name order. A decimal pair
 * (`94` + `000bpm`) yields ONE `decimal` candidate and its integer half is not
 * also reported as `bare`.
 */
export function listFilenameBpmCandidates(originalPath: string | null | undefined): BpmCandidate[] {
  if (!originalPath) return [];
  const stem = path.basename(originalPath).replace(/\.[A-Za-z0-9]+$/, '');
  const tokens = stem.split(TOKEN_SPLIT).filter((t) => t.length > 0);
  const consumed = new Set<number>();
  const out: BpmCandidate[] = [];
  tokens.forEach((token: string, i: number): void => {
    const frac = FRACTION_TOKEN.exec(token);
    if (frac && i > 0 && BARE_TOKEN.test(tokens[i - 1])) {
      const bpm = parseFloat(`${tokens[i - 1]}.${frac[1]}`);
      if (inRange(bpm, MIN_LABEL_BPM, MAX_LABEL_BPM)) {
        out.push({ bpm, kind: 'decimal', index: i });
        consumed.add(i - 1);
      }
    }
    const m = EXPLICIT_TOKEN.exec(token);
    if (m) {
      const bpm = parseInt(m[1], 10);
      if (inRange(bpm, MIN_LABEL_BPM, MAX_LABEL_BPM)) out.push({ bpm, kind: 'explicit', index: i });
    }
  });
  tokens.forEach((token: string, i: number): void => {
    if (consumed.has(i) || !BARE_TOKEN.test(token)) return;
    const bpm = parseInt(token, 10);
    if (inRange(bpm, MIN_BARE_TOKEN_BPM, MAX_BARE_TOKEN_BPM)) out.push({ bpm, kind: 'bare', index: i });
  });
  return out.sort((a: BpmCandidate, b: BpmCandidate): number => a.index - b.index);
}

/**
 * A tempo label inside the file's basename, or null. The LAST explicit or
 * decimal token wins — Splice's tempo-synced export appends the RENDERED tempo
 * after the pack's original one (`…_90bpm_94_000bpm` → 94,
 * `…_125bpm_L05_T02_Dry_120bpm` → 120). A bare numeric token counts only when
 * it is unambiguous.
 */
export function parseFilenameBpm(originalPath: string | null | undefined): number | null {
  const candidates = listFilenameBpmCandidates(originalPath);
  const labeled = candidates.filter((c: BpmCandidate): boolean => c.kind !== 'bare');
  if (labeled.length > 0) return labeled[labeled.length - 1].bpm;
  const bare = new Set<number>(
    candidates.filter((c: BpmCandidate): boolean => c.kind === 'bare').map((c: BpmCandidate): number => c.bpm),
  );
  if (bare.size === 1) return [...bare][0];
  return null;
}

/** Folder label → filename label → null. The single entry point callers use. */
export function parseLabeledBpm(originalPath: string | null | undefined): number | null {
  return parseFolderBpm(originalPath) ?? parseFilenameBpm(originalPath);
}
