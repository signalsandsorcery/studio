/**
 * Programmed drum-fill MIDI pattern library.
 *
 * Pure-function pattern builders for programmed drum fills. Everything in
 * this module is:
 *   - **Deterministic**: same seed + params → byte-identical note list. No
 *     global RNG, no Date.now(), no Math.random(). Callers must supply a
 *     numeric seed (usually derived from a PRNG).
 *   - **Pure**: no engine/DB access, no filesystem, no logging. Just math
 *     on the bar/beat grid.
 *   - **Bounded by `params.barCount`**: every generator emits notes within
 *     [bar=1..barCount, beat=1..qnPerBar], where `barCount ∈ {2, 4, 8}`
 *     matches the destination scene's loop length and `qnPerBar` is the
 *     scene meter's quarter notes per bar (4 for the default 4/4). Notes
 *     outside the active bars (controlled by `barFocus`, clamped to
 *     `barCount`) are never emitted.
 *
 * Meter-awareness (Migration 078): `params.timeSignature` ("N/D", optional)
 * generalizes every builder — bar spans become `qnPerBar` quarter notes,
 * per-bar note counts scale with the bar length, the crash lands on the
 * final bar's downbeat wherever that is, and accent patterns route through
 * the meter's strong slots ('downbeat' = group starts, 'synco' =
 * on-slot-but-off-group-start). Absent/'4/4' is BYTE-IDENTICAL to the
 * historical output (pinned by fill-patterns.test.ts).
 *
 * Why a library (not a single function):
 *   We want fills that don't feel deterministic across a project's worth of
 *   gestures. A small number of template fills would loop audibly. Each
 *   family here is parameterised — subdivision, velocity curve, density,
 *   swing, humanisation, accent pattern, note choice — so the realised-fill
 *   space is in the hundreds.
 *
 * Output shape:
 *   Each generator returns `FillMidiOutput` — an array of MIDI notes with
 *   absolute beat positions (1..barCount*4 across the loop) along with
 *   pitch, duration, and velocity. The caller (e.g. the `dsl_generate_fill`
 *   tool) translates those into the engine's MIDI-clip API.
 *
 * Per-scene bar lengths: `barCount` parameterizes the fill length and
 * SHOULD equal the destination scene's loop length. `barFocus` is
 * additionally clamped to `Math.min(barFocus, barCount)` so a 2-bar
 * fill with `barFocus=3` renders as `barFocus=2` (no overflow).
 *
 * Relocated to `src/music-engine/fills/` (was
 * `services/transition-fill-patterns.ts`) when the legacy transition
 * pipeline was retired. The `FillFamily` / `FillDensityLevel` unions are
 * now self-contained here (previously borrowed from
 * `transition-plan.types`) to keep this module dependency-light. The one
 * import — the shared time-signature util — is itself pure (no I/O), so
 * the deterministic/pure module contract holds.
 */

import { tryParseTimeSignature } from '../../shared/utils/time-signature';

// -----------------------------------------------------------------------------
// Pattern-family taxonomy
// -----------------------------------------------------------------------------

/**
 * The eight canonical fill families. Each maps to a target drum-role family:
 *
 *   kick-ramp / kick-pulse     → kicks / drums
 *   snare-roll / snare-build   → snares
 *   hat-run                    → hats
 *   perc-fill                  → perc / drums
 *   crash-hit                  → cymbals
 *   ghost-tease                → any drum role (sparse low-velocity tease)
 *
 * Add new families by extending this union + adding a case in
 * `buildFillMidi`. Every family MUST be deterministic and pure.
 */
export type FillFamily =
  | 'kick-ramp'
  | 'kick-pulse'
  | 'snare-roll'
  | 'snare-build'
  | 'hat-run'
  | 'perc-fill'
  | 'crash-hit'
  | 'ghost-tease';

/**
 * Canonical ordered list of every fill family. Fixed order so PRNG draws in
 * the decider are reproducible across restarts. Exported so `fill-decider.ts`
 * and tests reference one list instead of re-declaring it.
 */
export const FILL_FAMILIES: readonly FillFamily[] = [
  'kick-ramp',
  'kick-pulse',
  'snare-roll',
  'snare-build',
  'hat-run',
  'perc-fill',
  'crash-hit',
  'ghost-tease',
];

/** Density level — scales note count (sparse ≈ ×0.5, medium ≈ ×1, dense ≈ ×2). */
export type FillDensityLevel = 'sparse' | 'medium' | 'dense';

export type FillVelocityCurve = 'linear' | 'exp' | 'reverse' | 'two-stage' | 'constant';
export type FillSubdivision = 8 | 16 | 32 | 'dotted-8';
export type FillAccentPattern = 'every' | 'alt' | 'downbeat' | 'synco';
/**
 * How many bars from the END of the fill the notes span. The decider always
 * picks from `{1, 2, 3}`; pattern builders clamp to `barCount` so a 2-bar
 * fill with `barFocus=3` renders as `barFocus=2`.
 */
export type FillBarFocus = 1 | 2 | 3;
/**
 * Bar length of the fill (matches the destination scene's loop length).
 */
export type FillBarCount = 2 | 4 | 8;

/**
 * Every fill family accepts the same parameter bundle. Generators pick
 * which knobs matter for their shape — a crash-hit ignores subdivision,
 * a hat-run uses every knob. Callers should not special-case which fields
 * to set; the decider fills all of them and each family reads what it
 * cares about.
 */
export interface FillParams {
  /**
   * Bar length of the fill (matches the destination scene's loop length).
   * `barFocus` is clamped to `Math.min(barFocus, barCount)` defensively.
   */
  barCount: FillBarCount;
  /** How many bars from the END of the fill the notes span (1..3). */
  barFocus: FillBarFocus;
  /** Base rhythmic subdivision for note spacing. */
  subdivision: FillSubdivision;
  /** Velocity envelope across the fill's active span. */
  velocityCurve: FillVelocityCurve;
  /** Density level — scales note count (sparse ≈ ×0.5, medium ≈ ×1, dense ≈ ×2). */
  densityLevel: FillDensityLevel;
  /** Swing ratio: 0 = straight, 0.55-0.6 = moderate swing on off-beats. */
  swing: 0 | 0.55 | 0.6;
  /**
   * 32-bit seed driving per-note timing jitter (±3 ticks). Must be the same
   * across re-renders of the same fill.
   */
  humanizationSeed: number;
  /** Accent (higher-velocity) placement pattern. */
  accentPattern: FillAccentPattern;
  /**
   * 32-bit seed driving within-family pitch choice (e.g. closed vs open
   * hat for a hat-run). Separate from humanizationSeed so those axes vary
   * independently.
   */
  noteChoiceSeed: number;
  /**
   * Destination scene's meter "N/D" (Migration 078). Absent/'4/4'/
   * unparseable → the byte-identical historical 4/4 output.
   */
  timeSignature?: string;
}

/**
 * A single MIDI note in the fill output. Positions are in QUARTER-NOTE
 * beats from the start of the fill (1..barCount*qnPerBar total, 1-indexed;
 * qnPerBar = 4 for the default 4/4).
 *
 *   4/4, barCount = 4 → startBeatAbs ∈ [1..17). Bar 4 downbeat is beat 13.
 *   4/4, barCount = 2 → startBeatAbs ∈ [1..9).  Bar 2 downbeat is beat 5.
 *   4/4, barCount = 8 → startBeatAbs ∈ [1..33). Bar 8 downbeat is beat 29.
 *   6/8, barCount = 4 → startBeatAbs ∈ [1..13). Bar 4 downbeat is beat 10.
 *
 * Durations are in beats (fractional). Pitches are standard MIDI note
 * numbers (36 = C1 kick, 38 = D1 snare, 42 = F#1 closed hat, etc.).
 */
export interface FillNote {
  startBeatAbs: number;
  durationBeats: number;
  pitch: number;
  velocity: number;
}

/**
 * Full output of a pattern builder.
 *
 *   notes — the MIDI notes to insert into the fill track's clip.
 *   activeStartBar — first bar (1..barCount) that contains notes. Below
 *     this bar the fill is silent.
 *   activeEndBar — last bar of the fill (equals `params.barCount` — fills
 *     always target the end). Above this bar the fill is silent.
 *   targetRoleFamily — which drum role family the fill is sized for. The
 *     caller uses this to pick a preset category.
 */
export interface FillMidiOutput {
  notes: FillNote[];
  /** First bar (1..bar_count) that contains notes; bars below are silent. */
  activeStartBar: number;
  /** Last bar of the fill (typically equals `barCount`). */
  activeEndBar: number;
  targetRoleFamily: FillRoleFamily;
}

/**
 * The drum-role families a fill can target. Maps to `InstrumentType`
 * entries in `instrument-classification.ts` via the caller — we don't
 * import that here to keep this module pure and dependency-free.
 */
export type FillRoleFamily = 'kicks' | 'snares' | 'hats' | 'perc' | 'cymbals';

// -----------------------------------------------------------------------------
// Public entry point
// -----------------------------------------------------------------------------

export interface BuildFillMidiArgs {
  family: FillFamily;
  params: FillParams;
}

/**
 * Top-level pattern dispatch. Returns the MIDI notes for the given family
 * and parameters. Deterministic — same inputs → byte-identical output.
 *
 * Throws if the family is unrecognised (TypeScript will catch this at
 * compile time; the throw is a runtime defense against future union
 * additions forgetting to add a case here).
 */
export function buildFillMidi(args: BuildFillMidiArgs): FillMidiOutput {
  const { family, params } = args;
  switch (family) {
    case 'kick-ramp': return buildKickRamp(params);
    case 'kick-pulse': return buildKickPulse(params);
    case 'snare-roll': return buildSnareRoll(params);
    case 'snare-build': return buildSnareBuild(params);
    case 'hat-run': return buildHatRun(params);
    case 'perc-fill': return buildPercFill(params);
    case 'crash-hit': return buildCrashHit(params);
    case 'ghost-tease': return buildGhostTease(params);
    default: {
      const _exhaustive: never = family;
      throw new Error(`buildFillMidi: unknown family ${_exhaustive as string}`);
    }
  }
}

// -----------------------------------------------------------------------------
// Pitch tables (General MIDI drum-map-aligned, Surge XT drum-kit-compatible)
// -----------------------------------------------------------------------------

const KICK_PITCHES = [36, 35] as const;            // main, sub
const SNARE_PITCHES = [38, 40, 37, 39] as const;   // main, snare-2, rim, clap
const HAT_CLOSED = 42;
const HAT_OPEN = 46;
const HAT_PEDAL = 44;
const PERC_PITCHES = [50, 48, 47, 45, 43, 41] as const;  // tom-hi → tom-lo
const CRASH_PITCHES = [49, 57, 52] as const;       // crash1, crash2, china

// -----------------------------------------------------------------------------
// Pattern builders — one per family
// -----------------------------------------------------------------------------

function buildKickRamp(p: FillParams): FillMidiOutput {
  // Classic kick acceleration. Start at the subdivision dictated by
  // barFocus and accelerate by doubling density per bar, with a
  // velocity crescendo.
  const m = meterOf(p);
  const effFocus = clampBarFocus(p);
  const activeStartBar = p.barCount - effFocus + 1;
  const baseDensity = densityMul(p.densityLevel);
  const noteChoice = mulberry32(p.noteChoiceSeed);
  const pitch = pickFromArray(KICK_PITCHES, noteChoice);

  const notes: FillNote[] = [];
  for (let bar = activeStartBar; bar <= p.barCount; bar++) {
    // Doubling subdivisions across the ramp: starts at quarters,
    // progresses to 8ths, then 16ths. Density multiplier scales note count.
    const barsFromStart = bar - activeStartBar;
    // Base notes-per-bar: quarters → 8ths → 16ths → 32nds, capped at 8 notes
    // per qn for a playable stack (4/4: 4 → 8 → 16 → cap 32, the legacy ramp).
    const basePerBar = Math.min(8 * m.qnPerBar, m.qnPerBar * 2 ** barsFromStart);
    const perBar = Math.max(2, Math.round(basePerBar * baseDensity));
    const stepBeats = m.qnPerBar / perBar;
    for (let i = 0; i < perBar; i++) {
      const beatInBar = 1 + i * stepBeats;
      const absBeat = (bar - 1) * m.qnPerBar + beatInBar;
      const progress = (absBeat - (activeStartBar - 1) * m.qnPerBar - 1) / (effFocus * m.qnPerBar);
      const vel = applyVelocityCurve(p.velocityCurve, progress, 60, 127);
      notes.push({
        startBeatAbs: applySwing(absBeat, stepBeats, p.swing) +
          jitter(mulberry32(p.humanizationSeed + i + bar * 31), 0.03),
        durationBeats: stepBeats * 0.9,
        pitch,
        velocity: accentedVelocity(vel, i, p.accentPattern, beatInBar - 1, m),
      });
    }
  }

  return { notes, activeStartBar, activeEndBar: p.barCount, targetRoleFamily: 'kicks' };
}

function buildKickPulse(p: FillParams): FillMidiOutput {
  // Steady pulse variant — quarter or eighth notes throughout the
  // fill's active span at constant or lightly-ramped velocity.
  const m = meterOf(p);
  const effFocus = clampBarFocus(p);
  const activeStartBar = p.barCount - effFocus + 1;
  const perBar = p.subdivision === 8 ? 2 * m.qnPerBar : m.qnPerBar;
  const baseDensity = densityMul(p.densityLevel);
  const stepBeats = m.qnPerBar / Math.max(2, Math.round(perBar * baseDensity));
  const noteChoice = mulberry32(p.noteChoiceSeed);
  const pitch = pickFromArray(KICK_PITCHES, noteChoice);

  const notes: FillNote[] = [];
  let idx = 0;
  for (let bar = activeStartBar; bar <= p.barCount; bar++) {
    for (let b = 0; b < m.qnPerBar - SLOT_EPS; b += stepBeats) {
      const absBeat = (bar - 1) * m.qnPerBar + 1 + b;
      const progress = (absBeat - (activeStartBar - 1) * m.qnPerBar - 1) / (effFocus * m.qnPerBar);
      const vel = applyVelocityCurve(p.velocityCurve, progress, 90, 120);
      notes.push({
        startBeatAbs: applySwing(absBeat, stepBeats, p.swing) +
          jitter(mulberry32(p.humanizationSeed + idx), 0.02),
        durationBeats: stepBeats * 0.9,
        pitch,
        velocity: accentedVelocity(vel, idx, p.accentPattern, b, m),
      });
      idx++;
    }
  }
  return { notes, activeStartBar, activeEndBar: p.barCount, targetRoleFamily: 'kicks' };
}

function buildSnareRoll(p: FillParams): FillMidiOutput {
  // 16th / 32nd-note roll on snares climbing to the last downbeat.
  const m = meterOf(p);
  const effFocus = clampBarFocus(p);
  const activeStartBar = p.barCount - effFocus + 1;
  const perBar = Math.round(p.subdivision === 32 ? 8 * m.qnPerBar : 4 * m.qnPerBar);
  const baseDensity = densityMul(p.densityLevel);
  const perBarScaled = Math.max(8, Math.round(perBar * baseDensity));
  const stepBeats = m.qnPerBar / perBarScaled;

  const pitchRng = mulberry32(p.noteChoiceSeed);
  const mainPitch = SNARE_PITCHES[0];
  const altPitch = pickFromArray([SNARE_PITCHES[1], SNARE_PITCHES[2]], pitchRng);

  const notes: FillNote[] = [];
  let idx = 0;
  const totalNotes = perBarScaled * effFocus;
  for (let bar = activeStartBar; bar <= p.barCount; bar++) {
    for (let i = 0; i < perBarScaled; i++) {
      const beatInBar = 1 + i * stepBeats;
      const absBeat = (bar - 1) * m.qnPerBar + beatInBar;
      const progress = idx / Math.max(1, totalNotes - 1);
      const vel = applyVelocityCurve(p.velocityCurve, progress, 40, 127);
      // Ghost-alternation: every 4th note is a rim/clap for a more
      // organic-sounding roll.
      const pitch = (idx % 4 === 3) ? altPitch : mainPitch;
      notes.push({
        startBeatAbs: applySwing(absBeat, stepBeats, p.swing) +
          jitter(mulberry32(p.humanizationSeed + idx), 0.015),
        durationBeats: stepBeats * 0.85,
        pitch,
        velocity: accentedVelocity(vel, idx, p.accentPattern, beatInBar - 1, m),
      });
      idx++;
    }
  }
  return { notes, activeStartBar, activeEndBar: p.barCount, targetRoleFamily: 'snares' };
}

function buildSnareBuild(p: FillParams): FillMidiOutput {
  // Doubling-density acceleration on snares — half → quarter → 8th → 16th.
  const m = meterOf(p);
  const effFocus = clampBarFocus(p);
  const activeStartBar = p.barCount - effFocus + 1;
  const baseDensity = densityMul(p.densityLevel);
  const pitch = SNARE_PITCHES[0];

  const notes: FillNote[] = [];
  let idx = 0;
  for (let bar = activeStartBar; bar <= p.barCount; bar++) {
    const barsFromStart = bar - activeStartBar;
    // Halves → quarters → 8ths → 16ths per bar (4/4: 2 → 4 → 8 → cap 16),
    // scaled by density.
    const basePerBar = Math.min(4 * m.qnPerBar, (m.qnPerBar / 2) * 2 ** barsFromStart);
    const perBar = Math.max(1, Math.round(basePerBar * baseDensity));
    const stepBeats = m.qnPerBar / perBar;
    for (let i = 0; i < perBar; i++) {
      const beatInBar = 1 + i * stepBeats;
      const absBeat = (bar - 1) * m.qnPerBar + beatInBar;
      const progress = (absBeat - (activeStartBar - 1) * m.qnPerBar - 1) / (effFocus * m.qnPerBar);
      const vel = applyVelocityCurve(p.velocityCurve, progress, 40, 127);
      notes.push({
        startBeatAbs: applySwing(absBeat, stepBeats, p.swing) +
          jitter(mulberry32(p.humanizationSeed + idx), 0.02),
        durationBeats: stepBeats * 0.85,
        pitch,
        velocity: accentedVelocity(vel, idx, p.accentPattern, beatInBar - 1, m),
      });
      idx++;
    }
  }
  return { notes, activeStartBar, activeEndBar: p.barCount, targetRoleFamily: 'snares' };
}

function buildHatRun(p: FillParams): FillMidiOutput {
  const m = meterOf(p);
  const effFocus = clampBarFocus(p);
  const activeStartBar = p.barCount - effFocus + 1;
  const perBar = Math.round(
    p.subdivision === 32 ? 8 * m.qnPerBar : p.subdivision === 16 ? 4 * m.qnPerBar : 2 * m.qnPerBar,
  );
  const baseDensity = densityMul(p.densityLevel);
  const perBarScaled = Math.max(4, Math.round(perBar * baseDensity));
  const stepBeats = m.qnPerBar / perBarScaled;

  const pitchRng = mulberry32(p.noteChoiceSeed);
  const primaryPitch = HAT_CLOSED;
  const accentPitch = pickFromArray([HAT_OPEN, HAT_PEDAL], pitchRng);

  const notes: FillNote[] = [];
  let idx = 0;
  const totalNotes = perBarScaled * effFocus;
  for (let bar = activeStartBar; bar <= p.barCount; bar++) {
    for (let i = 0; i < perBarScaled; i++) {
      const beatInBar = 1 + i * stepBeats;
      const absBeat = (bar - 1) * m.qnPerBar + beatInBar;
      const progress = idx / Math.max(1, totalNotes - 1);
      const vel = applyVelocityCurve(p.velocityCurve, progress, 50, 120);
      // Accent notes get the alternate (open/pedal) pitch; rest are closed.
      const isAccent = isAccentAt(idx, beatInBar - 1, m, p.accentPattern);
      notes.push({
        startBeatAbs: applySwing(absBeat, stepBeats, p.swing) +
          jitter(mulberry32(p.humanizationSeed + idx), 0.01),
        durationBeats: stepBeats * 0.8,
        pitch: isAccent ? accentPitch : primaryPitch,
        velocity: isAccent ? Math.min(127, vel + 10) : vel,
      });
      idx++;
    }
  }
  return { notes, activeStartBar, activeEndBar: p.barCount, targetRoleFamily: 'hats' };
}

function buildPercFill(p: FillParams): FillMidiOutput {
  // Tom fill cascading across the active span. Direction picked from seed.
  const m = meterOf(p);
  const effFocus = clampBarFocus(p);
  const activeStartBar = p.barCount - effFocus + 1;
  const baseDensity = densityMul(p.densityLevel);
  const perBar = Math.max(4, Math.round(2 * m.qnPerBar * baseDensity));
  const stepBeats = m.qnPerBar / perBar;

  const dirRng = mulberry32(p.noteChoiceSeed);
  const ascending = dirRng() < 0.5;
  // Build pitch walk — descending toms starting high, or ascending low→high.
  const pitchWalk = ascending
    ? [...PERC_PITCHES].reverse()
    : [...PERC_PITCHES];

  const notes: FillNote[] = [];
  let idx = 0;
  const totalNotes = perBar * effFocus;
  for (let bar = activeStartBar; bar <= p.barCount; bar++) {
    for (let i = 0; i < perBar; i++) {
      const beatInBar = 1 + i * stepBeats;
      const absBeat = (bar - 1) * m.qnPerBar + beatInBar;
      const progress = idx / Math.max(1, totalNotes - 1);
      const vel = applyVelocityCurve(p.velocityCurve, progress, 55, 120);
      const pitch = pitchWalk[idx % pitchWalk.length];
      notes.push({
        startBeatAbs: applySwing(absBeat, stepBeats, p.swing) +
          jitter(mulberry32(p.humanizationSeed + idx), 0.02),
        durationBeats: stepBeats * 0.85,
        pitch,
        velocity: accentedVelocity(vel, idx, p.accentPattern, beatInBar - 1, m),
      });
      idx++;
    }
  }
  return { notes, activeStartBar, activeEndBar: p.barCount, targetRoleFamily: 'perc' };
}

function buildCrashHit(p: FillParams): FillMidiOutput {
  // Single crash on the downbeat of the LAST bar. One of the ride/crash
  // pitches picked from noteChoiceSeed. barFocus controls how many BARS the
  // fill "reserves" for it (the fill is silent elsewhere, but the active
  // span still spans last-barFocus bars for shaping consistency).
  const m = meterOf(p);
  const effFocus = clampBarFocus(p);
  const activeStartBar = p.barCount - effFocus + 1;
  const pitchRng = mulberry32(p.noteChoiceSeed);
  const pitch = pickFromArray(CRASH_PITCHES, pitchRng);

  // Single note on the last bar's beat 1. Velocity is always maximum — this
  // is an accent — velocityCurve is ignored for a single note. swing /
  // subdivision / density are also ignored.
  const lastBarDownbeat = (p.barCount - 1) * m.qnPerBar + 1;
  const notes: FillNote[] = [{
    startBeatAbs: lastBarDownbeat,
    durationBeats: m.qnPerBar, // ring out to the end of the fill (one bar)
    pitch,
    velocity: 127,
  }];

  // Mark unused params to avoid lint warnings (all params are part of the
  // shared shape even when a specific family ignores some).
  void p.subdivision; void p.velocityCurve; void p.densityLevel;
  void p.swing; void p.humanizationSeed; void p.accentPattern;

  return { notes, activeStartBar, activeEndBar: p.barCount, targetRoleFamily: 'cymbals' };
}

function buildGhostTease(p: FillParams): FillMidiOutput {
  // Sparse, quiet drum tease — the "breakdown before the drop" feel.
  // Note choice decides whether it's kicks-light or snares-light.
  const m = meterOf(p);
  const effFocus = clampBarFocus(p);
  const activeStartBar = p.barCount - effFocus + 1;
  const choiceRng = mulberry32(p.noteChoiceSeed);
  const useKick = choiceRng() < 0.5;
  const pitch = useKick ? KICK_PITCHES[0] : SNARE_PITCHES[0];
  // targetRoleFamily decides which preset category to pick; the ghost-tease
  // is tolerant of either kicks or snares.
  const targetRoleFamily: FillRoleFamily = useKick ? 'kicks' : 'snares';

  const baseDensity = densityMul(p.densityLevel);
  // Base: one note per half bar (2 per 4/4 bar). Density scales this.
  const perBar = Math.max(1, Math.round((m.qnPerBar / 2) * baseDensity));
  const stepBeats = m.qnPerBar / perBar;

  const notes: FillNote[] = [];
  let idx = 0;
  for (let bar = activeStartBar; bar <= p.barCount; bar++) {
    for (let i = 0; i < perBar; i++) {
      const beatInBar = 1 + i * stepBeats;
      const absBeat = (bar - 1) * m.qnPerBar + beatInBar;
      const vel = applyVelocityCurve(p.velocityCurve, idx / 8, 20, 55);
      notes.push({
        startBeatAbs: absBeat + jitter(mulberry32(p.humanizationSeed + idx), 0.04),
        durationBeats: stepBeats * 0.75,
        pitch,
        velocity: vel,
      });
      idx++;
    }
  }

  // Accent pattern only affects spacing subtly for a ghost tease — applied
  // via jitter rather than velocity, to preserve the low-volume feel.
  void p.accentPattern; void p.swing; void p.subdivision;

  return { notes, activeStartBar, activeEndBar: p.barCount, targetRoleFamily };
}

// -----------------------------------------------------------------------------
// Shared math helpers
// -----------------------------------------------------------------------------

/**
 * Effective barFocus, never larger than the fill's barCount. The decider
 * draws barFocus ∈ {1,2,3} for byte-stable RNG order; clamping is the
 * consumer's job so a 2-bar fill never spans 3 bars of notes.
 */
function clampBarFocus(p: FillParams): number {
  return Math.min(p.barFocus, p.barCount);
}

/** Resolved meter values every builder needs (4/4 when absent/unparseable). */
interface MeterInfo {
  /** Quarter notes per bar (fractional for odd /8: 7/8 → 3.5). */
  qnPerBar: number;
  /** Quarter notes per slot (denominator beat): 1 for /4, 0.5 for /8. */
  qnPerSlot: number;
  /** Slots per bar = the numerator. */
  slotsPerBar: number;
  /** 0-based slot indices where accent groups start ("strong slots"). */
  strong: readonly number[];
  /** True for 4/4 — routes accents through the legacy index-based logic. */
  is44: boolean;
}

function meterOf(p: FillParams): MeterInfo {
  const parsed = tryParseTimeSignature(p.timeSignature ?? '');
  if (!parsed) {
    return { qnPerBar: 4, qnPerSlot: 1, slotsPerBar: 4, strong: [0], is44: true };
  }
  const strong: number[] = [];
  let acc = 0;
  for (const g of parsed.grouping) {
    strong.push(acc);
    acc += g;
  }
  return {
    qnPerBar: parsed.quarterNotesPerBar,
    qnPerSlot: parsed.qnPerSlot,
    slotsPerBar: parsed.slotsPerBar,
    strong,
    is44: parsed.num === 4 && parsed.den === 4,
  };
}

const SLOT_EPS = 1e-6;

/** Is a 0-based qn offset within the bar exactly on a slot boundary? */
function isOnSlot(beatInBarQn: number, m: MeterInfo): boolean {
  const s = beatInBarQn / m.qnPerSlot;
  return Math.abs(s - Math.round(s)) < SLOT_EPS;
}

/** Is a 0-based qn offset on a STRONG slot (an accent-group start)? */
function isOnStrongSlot(beatInBarQn: number, m: MeterInfo): boolean {
  if (!isOnSlot(beatInBarQn, m)) return false;
  const slot = Math.round(beatInBarQn / m.qnPerSlot) % m.slotsPerBar;
  return m.strong.includes(slot);
}

/**
 * Meter-routed accent decision. 4/4 delegates to the legacy index-based
 * `isAccentIndex` (byte-identical output); other meters use STRUCTURAL
 * positions: 'downbeat' accents the group starts, 'synco' accents on-slot
 * positions that are NOT group starts (off-group-start), 'alt'/'every'
 * stay index-based (meter-independent).
 */
function isAccentAt(
  idx: number,
  beatInBarQn: number,
  m: MeterInfo,
  pattern: FillAccentPattern,
): boolean {
  if (m.is44) return isAccentIndex(idx, pattern);
  switch (pattern) {
    case 'every': return true;
    case 'alt': return idx % 2 === 0;
    case 'downbeat': return isOnStrongSlot(beatInBarQn, m);
    case 'synco': return isOnSlot(beatInBarQn, m) && !isOnStrongSlot(beatInBarQn, m);
  }
}

function densityMul(level: FillDensityLevel): number {
  return level === 'sparse' ? 0.5 : level === 'dense' ? 2 : 1;
}

function applyVelocityCurve(
  curve: FillVelocityCurve,
  progress: number,
  minVel: number,
  maxVel: number,
): number {
  const p = Math.max(0, Math.min(1, progress));
  let scalar: number;
  switch (curve) {
    case 'linear':    scalar = p; break;
    case 'exp':       scalar = p * p; break;
    case 'reverse':   scalar = 1 - p; break;
    case 'two-stage': scalar = p < 0.5 ? p * 2 * 0.7 : 0.7 + (p - 0.5) * 2 * 0.3; break;
    case 'constant':  scalar = 1; break;
  }
  return Math.round(minVel + (maxVel - minVel) * scalar);
}

/**
 * Apply swing by delaying off-beat notes. `stepBeats` is the spacing of
 * the grid this note sits on. A note at an off-beat position (i.e. not
 * on the grid's on-beat) is pushed back by `(swing - 0.5) * 2 * stepBeats`
 * fraction. `swing = 0` is a no-op. Matches standard "swing ratio" notation
 * where 0.5 is straight and 0.67 is triplet feel.
 */
function applySwing(absBeat: number, stepBeats: number, swing: number): number {
  if (swing === 0) return absBeat;
  // Identify whether this note is on-beat or off-beat relative to its
  // subdivision. If off-beat, push back by the swing delay.
  const positionInGrid = ((absBeat - 1) / stepBeats) % 2;
  // Values ≈ 1 are off-beat; ≈ 0 are on-beat. Tolerance for floating point.
  if (Math.abs(positionInGrid - 1) < 0.01) {
    const delay = (swing - 0.5) * stepBeats;
    return absBeat + delay;
  }
  return absBeat;
}

/**
 * Additive micro-jitter on note start times. Uses a per-note PRNG (the
 * caller supplies one derived from humanizationSeed + note index so each
 * note gets a distinct but deterministic jitter value).
 *
 * Returned value is a small signed delta in beats. `maxBeats` caps the
 * magnitude — ±maxBeats/2 around zero so the jitter is symmetric.
 */
function jitter(rng: () => number, maxBeats: number): number {
  return (rng() - 0.5) * maxBeats;
}

function isAccentIndex(idx: number, pattern: FillAccentPattern): boolean {
  switch (pattern) {
    case 'every':    return true;
    case 'alt':      return idx % 2 === 0;
    case 'downbeat': return idx % 4 === 0;
    case 'synco':    return idx % 3 === 0;
  }
}

function accentedVelocity(
  base: number,
  idx: number,
  pattern: FillAccentPattern,
  beatInBarQn: number = 0,
  m?: MeterInfo,
): number {
  const accent = m ? isAccentAt(idx, beatInBarQn, m, pattern) : isAccentIndex(idx, pattern);
  const bumped = accent ? Math.min(127, base + 8) : base;
  return Math.max(1, Math.min(127, bumped));
}

function pickFromArray<T>(arr: readonly T[], rng: () => number): T {
  const idx = Math.floor(rng() * arr.length);
  return arr[Math.min(arr.length - 1, Math.max(0, idx))];
}

// -----------------------------------------------------------------------------
// Deterministic PRNG (mulberry32). Kept inline (not imported) to preserve
// the pure-module property: no cross-module dependencies beyond TypeScript
// types. The same primitive is used by `fill-decider.ts`.
// -----------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return function next(): number {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
