/**
 * Scene Groove Digest — derives the band's shared rhythmic skeleton (unison
 * accents, shared rests, pushes) from the scene's existing tracks and renders
 * it as a compact prose block for LLM generation prompts.
 *
 * PURE + PULL-ONLY: computed fresh at prompt-build time from tracks.midi_data
 * (via loadConcurrentTrackCandidates). Nothing is persisted and there is no
 * refresh service — regenerating any track self-heals the digest on the next
 * prompt. (Contrast kick-onset-service, which PUSHES derived onsets to the
 * engine and therefore needs sidechain-refresh-service; this module
 * deliberately has no such wiring.)
 *
 * BIAS-ONLY: the digest is prompt context. Nothing enforces hits or rests
 * mechanically — worst case the model ignores it and behavior is status quo.
 *
 * Onsets are counted on a 16th-note lattice via ROUNDING (±0.125 qn ≈ ±62 ms
 * at 120 BPM), so deliberately-unquantized drum micro-timing lands in the
 * same slot as a quantized bass hit — the digest must never punish feel.
 *
 * Kill switch: SAS_GROOVE_DIGEST=0 (checked in deriveSceneGrooveDigestText).
 */

import type { PluginMidiNote } from '../../shared/types/plugin-sdk.types';
import {
  DEFAULT_TIME_SIGNATURE,
  parseTimeSignature,
  strongSlots,
  tryParseTimeSignature,
  type ParsedTimeSignature,
} from '../../shared/utils/time-signature';
import {
  loadConcurrentTrackCandidates,
  loadSceneMusicalCore,
  type GenCtxDb,
} from './generation-context-service';

/** Lattice resolution: one 16th note in quarter-note units. */
export const GROOVE_SLOT_QN = 0.25;
/** A note is an accent when vel >= this ratio × its own track's max vel. */
export const GROOVE_ACCENT_VEL_RATIO = 0.8;
export const GROOVE_MAX_ACCENTS = 4;
export const GROOVE_MAX_RESTS = 2;
/** Minimum length (in 16th slots) for a silence to count as a shared rest. */
export const GROOVE_MIN_REST_SLOTS = 2;
/** Fraction of bars a slot must qualify in to collapse to "every bar". */
export const GROOVE_RECURRING_BAR_RATIO = 0.75;

export function isGrooveDigestEnabled(): boolean {
  return process.env.SAS_GROOVE_DIGEST !== '0';
}

export interface GrooveTrackInput {
  role: string | null;
  notes: readonly PluginMidiNote[];
}

export interface GrooveAccent {
  /** 0-based 16th slot within the bar. */
  slotInBar: number;
  /** 0-based bar index; null = recurring ("every bar"). */
  barIndex: number | null;
  /** Number of distinct tracks accenting this slot. */
  agree: number;
  /** Off-beat accent in the bar's final two 16ths — an anticipation. */
  isPush: boolean;
}

export interface GrooveRest {
  /** Absolute 16th slots, inclusive on both ends. */
  startSlot: number;
  endSlot: number;
}

export interface GrooveDigest {
  accents: GrooveAccent[];
  rests: GrooveRest[];
  /** Tracks that contributed (had at least one note). */
  trackCount: number;
  /** Canonical "N/D" meter the slot math used. */
  meter: string;
  bars: number;
}

function slotsPer16thBar(parsed: ParsedTimeSignature): number {
  return Math.round(parsed.quarterNotesPerBar / GROOVE_SLOT_QN);
}

function isPushSlot(slotInBar: number, parsed: ParsedTimeSignature, slots16PerBar: number): boolean {
  const slotsPerDenBeat = Math.round(16 / parsed.den);
  return (
    slotInBar >= slots16PerBar - 2 &&
    slotsPerDenBeat > 1 &&
    slotInBar % slotsPerDenBeat !== 0
  );
}

/**
 * Compute the shared onset lattice. Returns null when there is nothing worth
 * saying: fewer than two sounding tracks, or no shared accents AND no shared
 * rests — the digest never emits noise.
 */
export function computeGrooveDigest(
  tracks: readonly GrooveTrackInput[],
  timeSignature: string,
  bars: number,
): GrooveDigest | null {
  const parsed = tryParseTimeSignature(timeSignature) ?? parseTimeSignature(DEFAULT_TIME_SIGNATURE);
  if (!Number.isFinite(bars) || bars < 1) return null;
  const barsInt = Math.round(bars);
  const meter = `${parsed.num}/${parsed.den}`;
  const slots16PerBar = slotsPer16thBar(parsed);
  const totalSlots = barsInt * slots16PerBar;

  const sounding = tracks.filter((t) => t.notes.length > 0);
  const trackCount = sounding.length;
  if (trackCount < 2) return null;

  // --- Shared accents: distinct-track agreement per 16th slot -------------
  const agreeBySlot = new Map<number, number>();
  for (const t of sounding) {
    let maxVel = 0;
    for (const n of t.notes) maxVel = Math.max(maxVel, n.velocity);
    const threshold = maxVel * GROOVE_ACCENT_VEL_RATIO;
    const slots = new Set<number>();
    for (const n of t.notes) {
      if (n.velocity < threshold) continue;
      const slot = Math.round(n.startBeat / GROOVE_SLOT_QN);
      if (slot < 0 || slot >= totalSlots) continue;
      slots.add(slot);
    }
    for (const s of slots) agreeBySlot.set(s, (agreeBySlot.get(s) ?? 0) + 1);
  }

  const minAgree = Math.max(2, Math.ceil(0.6 * trackCount));
  const qualifying = [...agreeBySlot.entries()]
    .filter(([, agree]) => agree >= minAgree)
    .map(([slot, agree]) => ({ slot, agree }));

  // Collapse a slot-in-bar that qualifies in most bars to one recurring entry.
  const recurringThreshold = Math.max(2, Math.ceil(GROOVE_RECURRING_BAR_RATIO * barsInt));
  const bySlotInBar = new Map<number, { barIndices: Set<number>; maxAgree: number }>();
  for (const q of qualifying) {
    const slotInBar = q.slot % slots16PerBar;
    const entry = bySlotInBar.get(slotInBar) ?? { barIndices: new Set<number>(), maxAgree: 0 };
    entry.barIndices.add(Math.floor(q.slot / slots16PerBar));
    entry.maxAgree = Math.max(entry.maxAgree, q.agree);
    bySlotInBar.set(slotInBar, entry);
  }

  const accents: GrooveAccent[] = [];
  const recurringSlots = new Set<number>();
  for (const [slotInBar, entry] of bySlotInBar) {
    if (entry.barIndices.size >= recurringThreshold) {
      recurringSlots.add(slotInBar);
      accents.push({
        slotInBar,
        barIndex: null,
        agree: entry.maxAgree,
        isPush: isPushSlot(slotInBar, parsed, slots16PerBar),
      });
    }
  }
  for (const q of qualifying) {
    const slotInBar = q.slot % slots16PerBar;
    if (recurringSlots.has(slotInBar)) continue;
    accents.push({
      slotInBar,
      barIndex: Math.floor(q.slot / slots16PerBar),
      agree: q.agree,
      isPush: isPushSlot(slotInBar, parsed, slots16PerBar),
    });
  }
  // Select by strength (agreement), then present in time order.
  accents.sort(
    (a, b) =>
      b.agree - a.agree ||
      (a.barIndex ?? -1) - (b.barIndex ?? -1) ||
      a.slotInBar - b.slotInBar,
  );
  const topAccents = accents.slice(0, GROOVE_MAX_ACCENTS);
  topAccents.sort(
    (a, b) => (a.barIndex ?? -1) - (b.barIndex ?? -1) || a.slotInBar - b.slotInBar,
  );

  // --- Shared rests: all-tracks-silent runs strictly inside the pattern ---
  const occupied = new Array<boolean>(totalSlots).fill(false);
  for (const t of sounding) {
    for (const n of t.notes) {
      const startSlot = Math.floor(n.startBeat / GROOVE_SLOT_QN);
      if (startSlot >= totalSlots) continue;
      const clampedStart = Math.max(0, startSlot);
      const rawEnd = Math.ceil((n.startBeat + n.durationBeats) / GROOVE_SLOT_QN) - 1;
      const endSlot = Math.min(totalSlots - 1, Math.max(clampedStart, rawEnd));
      for (let s = clampedStart; s <= endSlot; s++) occupied[s] = true;
    }
  }
  let firstSounding = -1;
  let lastSounding = -1;
  for (let s = 0; s < totalSlots; s++) {
    if (occupied[s]) {
      if (firstSounding < 0) firstSounding = s;
      lastSounding = s;
    }
  }
  // Strictly-inside rule: a run must be bounded by sound on BOTH sides, so a
  // pattern that simply stops early never fabricates a trailing "rest".
  const runs: GrooveRest[] = [];
  if (firstSounding >= 0) {
    let runStart = -1;
    for (let s = firstSounding + 1; s <= lastSounding; s++) {
      if (!occupied[s]) {
        if (runStart < 0) runStart = s;
      } else if (runStart >= 0) {
        if (s - runStart >= GROOVE_MIN_REST_SLOTS) {
          runs.push({ startSlot: runStart, endSlot: s - 1 });
        }
        runStart = -1;
      }
    }
  }
  runs.sort(
    (a, b) =>
      b.endSlot - b.startSlot - (a.endSlot - a.startSlot) || a.startSlot - b.startSlot,
  );
  const rests = runs.slice(0, GROOVE_MAX_RESTS).sort((a, b) => a.startSlot - b.startSlot);

  if (topAccents.length === 0 && rests.length === 0) return null;
  return { accents: topAccents, rests, trackCount, meter, bars: barsInt };
}

// ---------------------------------------------------------------------------
// Prose rendering
// ---------------------------------------------------------------------------

function ordinal(n: number): string {
  const rem100 = n % 100;
  if (rem100 >= 11 && rem100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1: return `${n}st`;
    case 2: return `${n}nd`;
    case 3: return `${n}rd`;
    default: return `${n}th`;
  }
}

/**
 * Musician-facing name for a 16th slot within one bar. Quarter/half-note
 * meters name quarter beats ("beat 2", "the 2-and"); /8 and /16 meters name
 * eighths, marking accent-group starts ("the strong 3rd eighth" in 7/8).
 */
function describeSlot(slotInBar: number, meter: string, parsed: ParsedTimeSignature): string {
  if (parsed.den <= 4) {
    const beat = Math.floor(slotInBar / 4) + 1;
    const offset = slotInBar % 4;
    if (offset === 0) return `beat ${beat}`;
    if (offset === 2) return `the ${beat}-and`;
    if (offset === 1) return `just after beat ${beat}`;
    return beat + 1 > parsed.quarterNotesPerBar
      ? 'just before the next bar'
      : `just before beat ${beat + 1}`;
  }
  const eighth = Math.floor(slotInBar / 2) + 1;
  const onEighth = slotInBar % 2 === 0;
  if (!onEighth) return `just after the ${ordinal(eighth)} eighth`;
  const denSlot = Math.floor((slotInBar * parsed.den) / 16);
  const onDenSlot = slotInBar % Math.round(16 / parsed.den) === 0;
  const strong = onDenSlot && strongSlots(meter).includes(denSlot);
  return strong ? `the strong ${ordinal(eighth)} eighth` : `the ${ordinal(eighth)} eighth`;
}

function accentPhrase(
  a: GrooveAccent,
  meter: string,
  parsed: ParsedTimeSignature,
  bars: number,
): string {
  if (a.isPush) {
    if (a.barIndex === null) return 'the push at the end of every bar';
    const nextBar = a.barIndex + 2 > bars ? 1 : a.barIndex + 2;
    return `the push into bar ${nextBar}`;
  }
  const slotDesc = describeSlot(a.slotInBar, meter, parsed);
  if (a.barIndex === null) return bars > 1 ? `${slotDesc} every bar` : slotDesc;
  return `bar ${a.barIndex + 1}, ${slotDesc}`;
}

function restPhrase(r: GrooveRest, meter: string, parsed: ParsedTimeSignature): string {
  const slots16PerBar = slotsPer16thBar(parsed);
  const bar = Math.floor(r.startSlot / slots16PerBar) + 1;
  const slotInBar = r.startSlot % slots16PerBar;
  const lengthQn = (r.endSlot - r.startSlot + 1) * GROOVE_SLOT_QN;
  const lengthText =
    lengthQn === 0.5 ? 'half a beat' : lengthQn === 1 ? '1 beat' : `${lengthQn} beats`;
  return `bar ${bar}, ${describeSlot(slotInBar, meter, parsed)} for ${lengthText}`;
}

/** Render the digest as the BAND GROOVE prompt block (never ''). */
export function renderGrooveDigest(d: GrooveDigest): string {
  const parsed = parseTimeSignature(d.meter);
  const lines: string[] = ["BAND GROOVE (derived from the scene's current tracks):"];

  if (d.accents.length > 0) {
    const phrases = d.accents.map((a) => accentPhrase(a, d.meter, parsed, d.bars));
    lines.push(`- Shared accents (tracks hit within the same 16th): ${phrases.join('; ')}.`);
  }
  const restWord = d.rests.length > 1 ? 'rests' : 'rest';
  if (d.rests.length > 0) {
    const phrases = d.rests.map((r) => restPhrase(r, d.meter, parsed));
    lines.push(`- Shared ${restWord}: ${phrases.join('; ')} — nobody plays.`);
  }

  // The closing line deliberately scopes the one sanctioned exception to the
  // REFERENCE-header counterpoint wording ("avoid doubling their onsets"):
  // shared accents are where doubling IS the point. The rhythm-anchor carve-out
  // mirrors the RHYTHM ANCHORS header in format-concurrent-tracks.ts — without
  // it, "interlock rather than double" reads to a bass/sub part as "stay off
  // the kick grid", which is how basslines ended up uniformly displaced.
  const anchorCarveOut =
    ' The kick/sub anchors are exempt: locking onto their onsets is not doubling, it is the groove.';
  let closing: string;
  if (d.accents.length > 0 && d.rests.length > 0) {
    closing = `Land your accents on these shared hits — stabs together — and respect the shared ${restWord}. Elsewhere keep your own rhythm and interlock rather than double.${anchorCarveOut}`;
  } else if (d.accents.length > 0) {
    closing = `Land your accents on these shared hits — stabs together. Elsewhere keep your own rhythm and interlock rather than double.${anchorCarveOut}`;
  } else {
    closing = `Respect the shared ${restWord}. Elsewhere keep your own rhythm and interlock rather than double.${anchorCarveOut}`;
  }
  lines.push(closing);
  return lines.join('\n');
}

/**
 * DB wrapper: derive + render the scene's groove digest, or null when the
 * kill switch is off, fewer than two sibling tracks sound, or anything at
 * all goes wrong — a digest failure must never block generation.
 */
export function deriveSceneGrooveDigestText(
  db: GenCtxDb,
  projectId: string,
  sceneId: string,
  opts?: { excludeEngineTrackId?: string; timeSignature?: string; bars?: number },
): string | null {
  if (!isGrooveDigestEnabled()) return null;
  try {
    const candidates = loadConcurrentTrackCandidates(
      db,
      projectId,
      sceneId,
      opts?.excludeEngineTrackId,
    );
    let timeSignature = opts?.timeSignature;
    let bars = opts?.bars;
    if (!timeSignature || !bars) {
      const core = loadSceneMusicalCore(db, projectId, sceneId);
      timeSignature = timeSignature ?? core?.timeSignature ?? DEFAULT_TIME_SIGNATURE;
      bars = bars ?? core?.bars ?? 4;
    }
    const digest = computeGrooveDigest(
      candidates.map((c) => ({ role: c.role, notes: c.notes })),
      timeSignature,
      bars,
    );
    return digest ? renderGrooveDigest(digest) : null;
  } catch {
    return null;
  }
}
