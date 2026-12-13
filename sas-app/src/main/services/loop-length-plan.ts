/**
 * Loop import planning: a CONFIDENT tempo, then the loop's MUSICAL length.
 *
 * Steve 2026-09-26 (D-006): "an important job of the import algorithm will be
 * to get the bpm ... and figure how many bars the loop/sample is ... if we are
 * confident of the BPM and its the 80% of 2 bars it would make sense to append
 * 20% silence to complete the two bars. conversly if its 110% of two bars and
 * we are sure of the bpm, then we need to trim" · "support *any bar length".
 * D-007: "Trim if over by ≤ ⅛" · sub-bar loops: "Repeat it to fill". The fitted
 * loop is always ¼ / ½ / 1 / 2 / 4 / 8 / 16 bars; ¼- and ½-bar loops tile the
 * scene with no silence.
 *
 * Bars are counted from the FILE's frame 0 (never from trimmed content), so a
 * loop that starts on a rest keeps its downbeat on the grid.
 *
 * Pure — no I/O. The fit service supplies the exact file duration (WAV header).
 */
import {
  parseFolderBpm,
  listFilenameBpmCandidates,
  MIN_LABEL_BPM,
  MAX_LABEL_BPM,
  type BpmCandidate,
} from './loop-bpm-label';

// ─── Musical length ─────────────────────────────────────────────────────────

export const MUSICAL_LOOP_BARS = [0.25, 0.5, 1, 2, 4, 8, 16] as const;
export type MusicalLoopBars = (typeof MUSICAL_LOOP_BARS)[number];
export const MAX_LOOP_BARS = 16;
/** A bar count within a 16th note of a whole count IS that count (render jitter)… */
export const WHOLE_BAR_TOLERANCE = 1 / 16;
/**
 * Trim an overhang past the lower musical length only when it is at most ⅛ of
 * that length (inclusive): 1.1 → 1, 2.2 → 2, 4.5 → 4, 8.3 → 8, 16.4 → 16; a
 * larger overhang pads UP instead (2.5 → 4, 4.9 → 8) so no real bar is lost.
 */
export const TRIM_MAX_FRACTION = 1 / 8;
/**
 * Inside the whole band, a file more than this far OVER its musical length is
 * trimmed with the short fade (the cut lands mid-audio); within it the file is
 * `exact` and windowed bit-exact. The same margin short of it is `pad`.
 */
export const EXACT_LENGTH_SLACK_SEC = 0.001;

/** …scaled down for sub-bar lengths: (1/16)·min(1, m) — ¼ bar ± 1/64, ½ bar ± 1/32. */
export function wholeToleranceBars(lengthBars: number): number {
  return WHOLE_BAR_TOLERANCE * Math.min(1, lengthBars);
}

/**
 * The grid length `rawBars` sits on: a whole count ≥ 1 (musical or not — 3, 6,
 * 17 …) or a ¼ / ½ bar, each within its `wholeToleranceBars`. Null when it is
 * between grid lengths. The bands never overlap.
 */
export function gridLengthBars(rawBars: number): number | null {
  if (!(rawBars > 0)) return null;
  const n = Math.round(rawBars);
  if (n >= 1 && Math.abs(rawBars - n) <= wholeToleranceBars(n)) return n;
  for (const m of [0.25, 0.5]) {
    if (Math.abs(rawBars - m) <= wholeToleranceBars(m)) return m;
  }
  return null;
}

function isMusical(bars: number): bars is MusicalLoopBars {
  return (MUSICAL_LOOP_BARS as readonly number[]).includes(bars);
}

function nextMusicalAbove(bars: number): MusicalLoopBars {
  return (MUSICAL_LOOP_BARS.find((m: number): boolean => m > bars) ?? MAX_LOOP_BARS) as MusicalLoopBars;
}

/**
 * - `exact`: the file spans a musical length to within 1 ms — windowed at frame 0, bit-exact.
 * - `pad`:   short, or a whole-but-odd count (3 → 4, 5–7 → 8, 9–15 → 16) — silence appended to `loopBars`.
 * - `trim`:  an overhang of at most ⅛ of `loopBars` (a decay tail, a late render), or a
 *            whole-band file more than 1 ms over — cut at `loopBars` with a short fade.
 * - `chop`:  longer than 16 bars by more than ⅛ of 16, or a whole count past 16 — keep the
 *            first 16 bars (same fade).
 */
export type LoopLengthAction = 'exact' | 'pad' | 'trim' | 'chop';

export interface LoopLengthPlan {
  /** Bars the planned length spans at the tempo (frame 0 → its end). */
  rawBars: number;
  loopBars: MusicalLoopBars;
  action: LoopLengthAction;
}

function barsIn(fileSec: number, bpm: number): number {
  return (fileSec * bpm) / 240;
}

/**
 * The musical loop length for `lengthSec` at `bpm`. Whole-but-odd counts are
 * checked FIRST and pad up, so the ⅛-trim has one accepted cliff: 8.93 bars
 * trims to 8, but 8.9375+ is a whole 9 and pads to 16.
 */
export function planLoopLength(lengthSec: number, bpm: number): LoopLengthPlan | null {
  if (!(lengthSec > 0) || !(bpm > 0)) return null;
  const rawBars = barsIn(lengthSec, bpm);
  const barSec = 240 / bpm;

  // 1. On the grid (render jitter only): a musical length is exact / trim / pad
  //    by the 1 ms slack; a whole-but-odd count pads up; a whole count past 16
  //    can only be chopped.
  const grid = gridLengthBars(rawBars);
  if (grid != null) {
    if (grid > MAX_LOOP_BARS) return { rawBars, loopBars: MAX_LOOP_BARS, action: 'chop' };
    if (isMusical(grid)) {
      const diffSec = lengthSec - grid * barSec;
      const action: LoopLengthAction =
        diffSec > EXACT_LENGTH_SLACK_SEC ? 'trim' : diffSec < -EXACT_LENGTH_SLACK_SEC ? 'pad' : 'exact';
      return { rawBars, loopBars: grid, action };
    }
    return { rawBars, loopBars: nextMusicalAbove(grid), action: 'pad' };
  }

  // 2. Past 16 bars: a tail of ≤ ⅛ · 16 is trimmed, anything longer chopped.
  if (rawBars > MAX_LOOP_BARS) {
    const over = rawBars - MAX_LOOP_BARS;
    return { rawBars, loopBars: MAX_LOOP_BARS, action: over <= TRIM_MAX_FRACTION * MAX_LOOP_BARS ? 'trim' : 'chop' };
  }

  // 3. Shorter than the smallest musical length → pad up to ¼ bar.
  const lower = [...MUSICAL_LOOP_BARS].reverse().find((m: number): boolean => m <= rawBars);
  if (lower == null) return { rawBars, loopBars: MUSICAL_LOOP_BARS[0], action: 'pad' };

  // 4. Between two musical lengths: trim an overhang ≤ ⅛ of the lower one, else pad up.
  if (rawBars - lower <= TRIM_MAX_FRACTION * lower) {
    return { rawBars, loopBars: lower as MusicalLoopBars, action: 'trim' };
  }
  return { rawBars, loopBars: nextMusicalAbove(rawBars), action: 'pad' };
}

// ─── Tempo confidence ───────────────────────────────────────────────────────

/**
 * - `high`:   a label corroborated by the file length (whole bars) or by MIR (×½/×1/×2).
 * - `medium`: a label on its own; a single bare token or a MIR reading that the
 *             file length corroborates.
 * - `low`:    no label, length not musical, but MIR (at some octave) agrees with
 *             the PROJECT tempo — treat it as already at the project tempo: no
 *             stretch (so no octave risk), pad/trim only.
 * - `none`:   nothing trustworthy — do NOT stretch/pad/trim; place unfitted + warn.
 */
export type TempoConfidence = 'high' | 'medium' | 'low' | 'none';

export interface TempoDecision {
  bpm: number | null;
  source: 'folder' | 'filename' | 'bare' | 'mir' | null;
  confidence: TempoConfidence;
  /** MIR agrees within 2% at ×½ / ×1 / ×2 (null = no MIR reading). */
  mirAgrees: boolean | null;
  /** The file spans a whole bar count (± 1/16 bar) or a ¼ / ½ bar at the chosen tempo. */
  onGrid: boolean;
  reason: string;
}

export interface TempoInputs {
  originalPath: string | null | undefined;
  /** MIR tempo (or the stored `bpm` column, which is MIR when there was no label). */
  mirBpm: number | null;
  /** Exact file duration from the WAV header (frames / sample rate). */
  fileSec: number;
  /**
   * Last audible sample (−60 dBFS floor; TRAILING silence only — the start is
   * always frame 0). Lets a render with a silent tail still corroborate a tempo.
   */
  contentEndSec?: number;
  /** Project tempo — only breaks ties between octave-equivalent MIR readings. */
  targetBpm?: number;
}

/** A trailing-silence tail shorter than this is ignored (one 20 ms analysis window). */
const TAIL_EPSILON_SEC = 0.02;

/**
 * The length to plan with. The FILE length is authoritative whenever it is a
 * whole bar count (a well-cut loop — its silent bars ARE the pattern: a hit in
 * bar 1 and seven silent bars must stay an 8-bar loop). Only when it is not
 * (a render with a silent tail) measure to the last audible sample instead.
 */
export function musicalLengthSec(fileSec: number, contentEndSec: number | undefined, bpm: number): number {
  if (onGrid(fileSec, bpm)) return fileSec;
  if (contentEndSec == null || !(contentEndSec > 0) || contentEndSec >= fileSec - TAIL_EPSILON_SEC) return fileSec;
  return contentEndSec;
}

function lengthsToTest(inp: TempoInputs): number[] {
  const out = [inp.fileSec];
  if (inp.contentEndSec != null && inp.contentEndSec > 0 && inp.contentEndSec < inp.fileSec - TAIL_EPSILON_SEC) {
    out.push(inp.contentEndSec);
  }
  return out;
}

export const MIR_AGREE_TOLERANCE = 0.02;
/** A MIR-only tempo must land the file within 1% of a MUSICAL bar count (¼ … 16). */
export const MIR_LENGTH_TOLERANCE = 0.01;

/** On the bar grid: a whole count (± 1/16 bar) or a ¼ / ½ bar (± its scaled tolerance). */
function onGrid(fileSec: number, bpm: number): boolean {
  return gridLengthBars(barsIn(fileSec, bpm)) != null;
}

function mirAgreesWith(mir: number | null, bpm: number): boolean | null {
  if (mir == null || !(mir > 0)) return null;
  return [0.5, 1, 2].some((k: number): boolean => Math.abs(mir * k - bpm) / bpm <= MIR_AGREE_TOLERANCE);
}

function inRange(v: number): boolean {
  return Number.isFinite(v) && v >= MIN_LABEL_BPM && v <= MAX_LABEL_BPM;
}

export function decideLoopTempo(inp: TempoInputs): TempoDecision {
  const { originalPath, mirBpm } = inp;
  const lengths = lengthsToTest(inp);
  const onGridAny = (bpm: number): boolean => lengths.some((L: number): boolean => onGrid(L, bpm));
  const decided = (
    bpm: number,
    source: TempoDecision['source'],
    corroborated: boolean,
    reason: string,
  ): TempoDecision => ({
    bpm,
    source,
    confidence: corroborated ? 'high' : 'medium',
    mirAgrees: mirAgreesWith(mirBpm, bpm),
    onGrid: onGridAny(bpm),
    reason,
  });

  // 1. Folder label (library /<bpm>/ folders, Splice `110bpm/` folders).
  const folder = parseFolderBpm(originalPath);
  if (folder != null) {
    return decided(folder, 'folder', onGridAny(folder) || mirAgreesWith(mirBpm, folder) === true, 'folder label');
  }

  // 2. Explicit / decimal filename labels are trusted on their own; with several
  //    (original + rendered tempo) prefer the LAST one the file length
  //    corroborates, else simply the last.
  const candidates = listFilenameBpmCandidates(originalPath);
  const labeled = candidates.filter((c: BpmCandidate): boolean => c.kind !== 'bare');
  if (labeled.length > 0) {
    const gridOk = labeled.filter((c: BpmCandidate): boolean => onGridAny(c.bpm));
    const pick = gridOk.length > 0 ? gridOk[gridOk.length - 1] : labeled[labeled.length - 1];
    const strong = onGridAny(pick.bpm) || mirAgreesWith(mirBpm, pick.bpm) === true;
    return decided(pick.bpm, 'filename', strong, `filename ${pick.kind} token`);
  }

  // 3. A single bare number (`JRICK_150_drum…`) may be a kit/take number: accept
  //    it only when the file length or MIR corroborates it.
  const bare = [...new Set(candidates.filter((c: BpmCandidate): boolean => c.kind === 'bare').map((c: BpmCandidate): number => c.bpm))];
  if (bare.length === 1 && (onGridAny(bare[0]) || mirAgreesWith(mirBpm, bare[0]) === true)) {
    return { ...decided(bare[0], 'bare', false, 'single bare filename token, corroborated') };
  }

  // 4. MIR only: confident when MIR, ½·MIR or 2·MIR lands the FILE on a musical
  //    bar count (¼/½/1/2/4/8/16) within 1%; the file length then refines the
  //    rounded reading to the exact tempo. Octave ties → nearest the project tempo.
  if (mirBpm != null && mirBpm > 0) {
    let best: { bpm: number; bars: number; dist: number } | null = null;
    for (const c of [mirBpm, mirBpm / 2, mirBpm * 2]) {
      if (!inRange(c)) continue;
      for (const L of lengths) {
        for (const m of MUSICAL_LOOP_BARS) {
          const refined = (m * 240) / L;
          if (Math.abs(refined - c) / c > MIR_LENGTH_TOLERANCE) continue;
          // The exact FILE length refines the rounded MIR reading; a content end
          // is only window-accurate (20 ms), so it corroborates but does not refine.
          const bpm =
            L === inp.fileSec
              ? Math.abs(refined - Math.round(refined)) <= 0.05 ? Math.round(refined) : Math.round(refined * 100) / 100
              : Math.round(c);
          const dist = Math.abs(Math.log((inp.targetBpm ?? c) / bpm));
          if (!best || dist < best.dist) best = { bpm, bars: m, dist };
        }
      }
    }
    if (best) {
      return decided(best.bpm, 'mir', false, `MIR ${mirBpm} → ${best.bars} bars @${best.bpm} (length-refined)`);
    }
    // 5. The length does not corroborate MIR, but MIR matches the project tempo
    //    at some octave: the loop is already at the project tempo — fit it there
    //    WITHOUT a stretch (pad/trim only). Anything else would stretch on an
    //    unconfirmed tempo (the half/double-time disaster) → unfitted.
    if (inp.targetBpm != null && inp.targetBpm > 0 && mirAgreesWith(mirBpm, inp.targetBpm) === true) {
      return {
        ...decided(inp.targetBpm, 'mir', false, `MIR ${mirBpm} matches the project tempo (length not musical)`),
        confidence: 'low',
      };
    }
  }

  return {
    bpm: null,
    source: null,
    confidence: 'none',
    mirAgrees: null,
    onGrid: false,
    reason: 'no tempo label; MIR neither lands the file on a musical bar count nor matches the project tempo',
  };
}
