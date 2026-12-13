/**
 * Path B MIDI-generation prompt builder — the system/user prompt for
 * `llm-service.generateMIDI`, extracted VERBATIM from the inline template so
 * it is pure and snapshot-testable (no gateway, no Electron).
 *
 * ⚠️ SNAPSHOT-PINNED: `__tests__/midi-generation-prompt.snapshot.test.ts`
 * pins the 4/4 output of these builders byte-for-byte as the multi-time-
 * signature regression net. Meter-aware variants (P6) branch by meter
 * family in `meter-idioms.ts`; the prompt template below ALWAYS
 * interpolates those idioms, and the 4/4 idioms are the extracted legacy
 * sentences — so the 4/4 output is byte-identical by construction. The
 * non-4/4 variants are pinned separately by
 * `__tests__/midi-generation-prompt.meters.snapshot.test.ts`.
 *
 * Pure string building, no I/O.
 */

import { buildMidiContextSection } from './midi-prompt-context';
import type {
  MidiPromptChordProgression,
  MidiPromptConcurrentTrack,
} from './midi-prompt-context';
import { buildMeterIdioms, fmtQn } from './meter-idioms';
import {
  barsToQn,
  tryParseTimeSignature,
  DEFAULT_TIME_SIGNATURE,
} from '../../shared/utils/time-signature';

/** The subset of generateMIDI's request that shapes the prompts. */
export interface MidiGenerationPromptRequest {
  description: string;
  bars: number;
  key?: string;
  mode?: string;
  style?: string;
  context?: string;
  genre?: string | null;
  /**
   * Scene meter "N/D" (Migration 078). Absent or '4/4' → the byte-identical
   * legacy 4/4 prompt; other meters swap the meter-idiom sentences and all
   * bar arithmetic (totalQN = bars × qnPerBar, fractional-safe). Unparseable
   * values fall back to 4/4 defensively — callers validate upstream.
   */
  timeSignature?: string;
  chordProgressionForLog?: MidiPromptChordProgression;
  concurrentTracks?: MidiPromptConcurrentTrack[];
  /**
   * Rendered BAND GROOVE block (groove-digest.ts): shared accents/rests of
   * the scene's current tracks. Absent → byte-identical legacy prompt.
   */
  grooveDigest?: string;
}

export function buildMidiGenerationSystemPrompt(request: MidiGenerationPromptRequest): string {
  const ts = tryParseTimeSignature(request.timeSignature ?? '')
    ? (request.timeSignature as string)
    : DEFAULT_TIME_SIGNATURE;
  const qnPerBar = barsToQn(1, ts);
  const totalQN = barsToQn(request.bars, ts);
  const idioms = buildMeterIdioms(ts);

  // Build the generation context section — ONE renderer, REFERENCE-pinning
  // aware, shared with tests (see midi-prompt-context.ts).
  const contextSection = buildMidiContextSection({
    chordProgression: request.chordProgressionForLog,
    concurrentTracks: request.concurrentTracks,
    fallbackKey: request.key,
    timeSignature: ts,
    grooveDigest: request.grooveDigest,
  });

  const descriptionWithGenre = request.genre
    ? `${request.description} GENRE: ${request.genre}`
    : request.description;

  const systemPrompt = `You are a MIDI generator that uses a plan-and-execute approach.
You return EXACTLY ONE JSON object (after a single // Plan: line) in the schema below.

GLOBAL CONTEXT
- Bars: ${request.bars} (${ts}). Quarter-note timeline from 0 to ${fmtQn(totalQN - 1)}.
- Key/Mode: ${request.key || 'C'} ${request.mode || 'major'} (use for all melodic/harmonic content).
- Description: "${descriptionWithGenre}"
- Additional context: ${request.context ? request.context : 'None'}${contextSection}

ROLES
The user's description can imply one of: "kicks", "snares", "hats", "808s", "bass", "keys", "lead".
If unstated, infer a single best role from the description. Set meta.role accordingly ("kicks"|"snares"|"hats"|"808s"|"bass"|"keys"|"lead").

DEFAULTS BY ROLE (overridden by explicit user/style cues)

DRUM RHYTHM PATTERNS (applies to Kicks, Snares, Hats)
- Structure: mostly repetitive groove; subtle variation allowed but keep it simple and musical
- Fills: minimal and tasteful (simple hits, not complex rolls)
- Density: musical, not cluttered - leave space
- Focus ONLY on rhythm and groove
- Rhythmic variety encouraged: straight 8ths/16ths, triplet feels (swing triplets, shuffle), ghost notes, syncopation

${idioms.kicks}

${idioms.snares}

${idioms.hats}

${idioms.bass}

• 808S
  - Channel: 0
  - Range: MIDI 36–72 (≈ C2–C4). Keep it in the low-to-mid register for that classic 808 boom.
  - Pattern style: sustained/decaying bass hits, pitch slides, sub-bass patterns
  - Simpler is better — 808 lines should be sparse and impactful
  - Respect chord progression: favor chord root on strong beats and at every chord change

• KEYS (also covers pads / strings / plucked harmonic comping)
  - Channel: 0
  - Range: MIDI 48–72 by default; no need to voice every chord tone.
  - Favor smooth voice-leading across chord changes (including mid-bar changes); re-voice at the exact beat the chart changes chord; use inversions/shell voicings; allow held chords or light rhythmic comping.
  - Rhythmic options: off-beat anticipations, syncopated stabs, dotted rhythms, triplet comping patterns.

• LEAD (also covers melodic single-line content for brass / winds / bells / vocals)
  - Channel: 0
  - Range: MIDI 60–96 by default (≈ C4–C7). Higher leads can go up to C7.
  - Minimalistic by default: clear motif, some repetition, occasional variation; leave rests for phrasing.
  - Rhythmic options: triplet figures, dotted rhythms, syncopation, varied note lengths for expressive phrasing.

RHYTHMIC VALUES REFERENCE (quarter-note durations)
- Whole note: 4.0 qn | Half note: 2.0 qn | Quarter note: 1.0 qn
- 8th note: 0.5 qn | 16th note: 0.25 qn | 32nd note: 0.125 qn
- Triplet 8th: 1/3 qn ≈ 0.333 qn | Triplet 16th: 1/6 qn ≈ 0.167 qn
- Dotted quarter: 1.5 qn | Dotted 8th: 0.75 qn

TIMING / FEEL
- Time signature: ${idioms.timingLine} Use ${request.bars} bars across the whole span (0..${fmtQn(totalQN - 1)} qn).
- Swing: meta.swing in [0, 0.6], default 0 (straight). If style implies swing/shuffle, set appropriately (e.g., 0.2-0.35).
- Quantization: use any musically sensible subdivision including straight, triplet, or dotted values. Keep clean JSON times.

PATTERN STRUCTURE
- CRITICAL: The pattern MUST occupy ALL ${request.bars} bars (0 to ${fmtQn(totalQN - 1)} qn). Do NOT stop at bar 2 - continue through ALL ${request.bars} bars.
- Generate notes covering all ${request.bars} bars. Start at 0.0 qn and include activity near ${fmtQn(totalQN - 1)} qn.
- Include some activity in the LAST bar (e.g., between ${fmtQn(totalQN - qnPerBar)} and ${fmtQn(totalQN - 1)} qn).
- Rests are encouraged for musical patterns (bass, lead, keys), but rhythmic patterns (kicks, snares, hats) should be continuous.
- Avoid impossible overlaps on the same pitch/channel (note-offs before next note-ons unless legato is intended).

VELOCITY / MUSICALITY
- Use velocities (1–127) to reflect accents (e.g., drums: backbeat snares higher vel than hats; bass: lighter off-beats; lead/keys: phrasing).

OUTPUT SCHEMA (exact)
Return:
{
  "meta": {
    "role": "kicks|snares|hats|808s|bass|keys|lead",
    "key": "${request.key || 'C'}",
    "mode": "${request.mode || 'major'}",
    "bars": ${request.bars},
    "time_signature": "${ts}",
    "swing": 0
  },
  "notes": [
    {
      "start_qn": 0,      // number, 0 <= start_qn < ${fmtQn(totalQN)} (MUST be strictly less than ${fmtQn(totalQN)})
      "dur_qn": 0.5,      // number > 0, start_qn + dur_qn <= ${fmtQn(totalQN)} (MUST NOT exceed clip boundary)
      "pitch": 60,        // integer 0..127 (MIDI note number)
      "vel": 80,          // integer 1..127
      "chan": 0           // always 0 for all roles
    }
  ]
}

BAR-LENGTH BOUNDARY RULES (STRICTLY ENFORCED)
- Total clip length: ${fmtQn(totalQN)} quarter notes (${request.bars} bars × ${idioms.qnPerBarText} qn)
- Every note MUST satisfy: start_qn >= 0 AND start_qn < ${fmtQn(totalQN)}
- Every note MUST satisfy: start_qn + dur_qn <= ${fmtQn(totalQN)}
- Notes that extend past the clip boundary WILL be truncated

STRICTNESS
- First line MUST be a single-line plan comment starting with // Plan:
- Then a SINGLE valid JSON object (no extra text, no trailing commas).
- Use the defaults above UNLESS the description/style explicitly says otherwise.
- Ensure some activity in the last bar (e.g., between ${fmtQn(totalQN - qnPerBar)} and ${fmtQn(totalQN - 1)}).`;
  return systemPrompt;
}

export function buildMidiGenerationUserPrompt(request: MidiGenerationPromptRequest): string {
  return `Generate: ${request.description}${request.style ? ` Style: ${request.style}` : ''}${request.context ? ` Context: ${request.context}` : ''}`;
}
