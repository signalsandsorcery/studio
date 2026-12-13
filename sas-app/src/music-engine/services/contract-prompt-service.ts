/**
 * Contract Prompt Service
 *
 * Handles AI-powered extraction of musical parameters from natural language descriptions.
 * Uses the contract-description-extractor module for parallel LLM extraction,
 * then generates chord progressions using romanToChord.
 */

import {
  type ContractPromptLLMResponse,
  type ContractParameters,
  type ContractPromptResult,
  type ContractStyle,
  type NoteTonic,
  type KeyMode,
  type MusicalKey,
} from '../../shared/types/contract-prompt.types';
import { romanToChord } from './chord-progression-generator';
import { expandCellsToBeats } from './progression-grammar';
import {
  extractFromDescription,
  extractTransitionProgression,
  getRandomKey,
  getRandomProgression,
  type SiblingSceneContext,
  type TransitionKey,
} from './contract-description-extractor';
import { areRelativeKeys, getCircleDistance, normalizeKeyTonic } from './circle-of-fifths';
import { notePc, CHROMATIC_SHARP, CHROMATIC_FLAT } from '../music-theory-constants';
import {
  DEFAULT_TIME_SIGNATURE,
  tryParseTimeSignature,
} from '../../shared/utils/time-signature';

/**
 * Valid note tonics for validation
 */
const VALID_TONICS: NoteTonic[] = [
  'C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B',
  'Db', 'Eb', 'Gb', 'Ab', 'Bb'
];

/**
 * Valid modes for validation
 */
const VALID_MODES: KeyMode[] = ['major', 'minor'];

/**
 * Valid styles for validation
 */
const VALID_STYLES: ContractStyle[] = [
  // Original styles
  'pop', 'jazz', 'blues', 'electronic', 'minimal',
  // Classical/Orchestral
  'classical', 'impressionist', 'modal',
  // Ethnic/World Music
  'flamenco', 'bossanova', 'reggae', 'afrobeat', 'arabic', 'celtic', 'balkan',
  // Electronic Sub-genres
  'dnb', 'dubstep', 'synthwave', 'lofi', 'psytrance', 'deephouse', 'industrial', 'proghouse',
  // Other Western Genres
  'funk', 'soul', 'gospel', 'country', 'folk', 'metal', 'punk', 'grunge', 'disco',
];

/**
 * BPM constraints
 */
const MIN_BPM = 60;
const MAX_BPM = 180;
const DEFAULT_BPM = 120;

/**
 * Validate and clamp BPM to valid range
 */
export function validateBPM(bpm: unknown): number {
  if (typeof bpm !== 'number' || isNaN(bpm)) {
    return DEFAULT_BPM;
  }
  return Math.max(MIN_BPM, Math.min(MAX_BPM, Math.round(bpm)));
}

/**
 * Validate a note tonic
 */
function isValidTonic(tonic: unknown): tonic is NoteTonic {
  return typeof tonic === 'string' && VALID_TONICS.includes(tonic as NoteTonic);
}

/**
 * Validate a key mode
 */
function isValidMode(mode: unknown): mode is KeyMode {
  return typeof mode === 'string' && VALID_MODES.includes(mode as KeyMode);
}

/**
 * Validate and return key, or null if invalid
 */
export function validateKey(key: unknown): MusicalKey | null {
  if (key === null || key === undefined) {
    return null;
  }

  if (typeof key !== 'object') {
    return null;
  }

  const keyObj = key as Record<string, unknown>;

  if (!isValidTonic(keyObj.tonic) || !isValidMode(keyObj.mode)) {
    return null;
  }

  return {
    tonic: keyObj.tonic,
    mode: keyObj.mode,
  };
}

/**
 * Validate style, defaulting to 'pop' if invalid
 */
export function validateStyle(style: unknown): ContractStyle {
  if (typeof style === 'string' && VALID_STYLES.includes(style as ContractStyle)) {
    return style as ContractStyle;
  }
  return 'pop';
}

/**
 * Validate and normalize genre
 * Returns null for invalid, empty, or "null"/"none" string values
 * Preserves original case, truncates to 125 characters max
 */
export function validateGenre(genre: unknown): string | null {
  if (genre === null || genre === undefined) {
    return null;
  }
  if (typeof genre !== 'string') {
    return null;
  }
  const trimmed = genre.trim();
  const lowerTrimmed = trimmed.toLowerCase();
  if (lowerTrimmed === '' || lowerTrimmed === 'null' || lowerTrimmed === 'none') {
    return null;
  }
  // Truncate to 125 chars max, preserve original case
  return trimmed.length > 125 ? trimmed.substring(0, 125) : trimmed;
}

/**
 * Generate a random key when LLM can't determine one
 * @deprecated Use getRandomKey from contract-description-extractor instead
 */
export function generateRandomKey(): MusicalKey {
  return getRandomKey();
}

/**
 * Parse and validate the LLM response (legacy single-prompt approach)
 * @deprecated New code should use extractFromDescription instead
 */
export function parseAndValidateLLMResponse(responseText: string): ContractParameters {
  let parsed: ContractPromptLLMResponse;

  try {
    // Try to extract JSON from the response (in case LLM wraps it in markdown)
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      parsed = JSON.parse(jsonMatch[0]) as ContractPromptLLMResponse;
    } else {
      throw new Error('No JSON found in response');
    }
  } catch {
    console.warn('[ContractPromptService] Failed to parse LLM response, using defaults:', responseText);
    // Return defaults on parse error
    return {
      bpm: DEFAULT_BPM,
      key: getRandomKey(),
      style: 'pop',
      genre: null,
    };
  }

  // Validate each field with fallbacks
  const bpm = validateBPM(parsed.bpm);
  const key = validateKey(parsed.key) ?? getRandomKey();
  const style = validateStyle(parsed.style);
  const genre = validateGenre(parsed.genre);

  return { bpm, key, style, genre };
}

/**
 * Map an LLM-extracted genre string to a valid ContractStyle.
 * Returns null when no mapping is found, so callers can fall back.
 */
export function genreToStyle(genre: string | null | undefined): ContractStyle | null {
  if (!genre) return null;

  const lower = genre.toLowerCase().trim();
  if (lower === '') return null;

  // Direct match against VALID_STYLES
  if (VALID_STYLES.includes(lower as ContractStyle)) {
    return lower as ContractStyle;
  }

  // Fuzzy mapping for common terms not in VALID_STYLES
  const GENRE_MAP: Record<string, ContractStyle> = {
    'techno': 'electronic',
    'house': 'electronic',
    'edm': 'electronic',
    'trance': 'electronic',
    'ambient': 'electronic',
    'idm': 'electronic',
    'electro': 'electronic',
    'drum and bass': 'dnb',
    'drum & bass': 'dnb',
    'jungle': 'dnb',
    'hip hop': 'funk',
    'hip-hop': 'funk',
    'hiphop': 'funk',
    'trap': 'funk',
    'r&b': 'soul',
    'rnb': 'soul',
    'neo soul': 'soul',
    'neo-soul': 'soul',
    'bossa nova': 'bossanova',
    'bossa': 'bossanova',
    'deep house': 'deephouse',
    'prog house': 'proghouse',
    'progressive house': 'proghouse',
    'lo-fi': 'lofi',
    'lo fi': 'lofi',
    'synthpop': 'synthwave',
    'retro': 'synthwave',
    'psy trance': 'psytrance',
    'psy-trance': 'psytrance',
    'rock': 'pop',
    'indie': 'pop',
    'alternative': 'pop',
  };

  // Exact match in the fuzzy map
  if (GENRE_MAP[lower]) {
    return GENRE_MAP[lower];
  }

  // Substring match (e.g. "dark techno" contains "techno")
  for (const [keyword, style] of Object.entries(GENRE_MAP)) {
    if (lower.includes(keyword)) {
      return style;
    }
  }

  return null;
}

/**
 * Infer style from progression pattern
 * Maps progression types to their likely style
 */
function inferStyleFromProgression(progression: string[]): ContractStyle {
  const progressionStr = progression.join('-').toLowerCase();

  // ============================================================================
  // Check for specific patterns that indicate particular styles
  // ============================================================================

  // Flamenco/Arabic - Phrygian patterns with bII
  if (progressionStr.includes('bii') && (progressionStr.includes('-v-') || progressionStr.includes('-v'))) {
    if (progressionStr.includes('bvii-bvi')) {
      return 'flamenco';
    }
    return 'arabic';
  }

  // Impressionist - chromatic mediant movement with maj7
  if ((progressionStr.includes('biiimaj7') || progressionStr.includes('bvimaj7')) &&
      progressionStr.includes('maj7')) {
    return 'impressionist';
  }

  // Lofi - minor 9th chords
  if (progressionStr.includes('m9') && progressionStr.includes('maj7')) {
    return 'lofi';
  }

  // Bossanova - specific jazz-like patterns with chromatic movement
  if ((progressionStr.includes('iim7') && progressionStr.includes('iiim7')) ||
      (progressionStr.includes('im9') && progressionStr.includes('ivm9'))) {
    return 'bossanova';
  }

  // Soul/Neo-soul - backdoor progression or maj7 with I7
  if (progressionStr.includes('imaj7-i7-ivmaj7') || progressionStr.includes('im9-iv7')) {
    return 'soul';
  }

  // Funk - dominant 7ths and 9ths on I and IV
  if (progressionStr.match(/^i7-i7/) || progressionStr.includes('i9-iv9') ||
      progressionStr.includes('bvii7')) {
    return 'funk';
  }

  // Deephouse - maj7 vamps
  if (progressionStr === 'imaj7-ivmaj7-imaj7-ivmaj7') {
    return 'deephouse';
  }

  // Check for jazz patterns (7th chords with ii-V or extended patterns)
  if ((progressionStr.includes('iim7') && progressionStr.includes('v7')) ||
      progressionStr.includes('m7b5') ||
      (progressionStr.includes('maj7') && progressionStr.includes('vim7'))) {
    return 'jazz';
  }

  // Check for blues patterns (dominant 7ths on I, IV, V)
  if (progressionStr.match(/^i7-i7/) || progressionStr.match(/^iv7-iv7/) ||
      (progressionStr.includes('i7') && progressionStr.includes('iv7') && progressionStr.includes('v7'))) {
    return 'blues';
  }

  // Metal - bII with bVII or bVI patterns
  if (progressionStr.includes('bii') && (progressionStr.includes('bvii') || progressionStr.includes('bvi'))) {
    return 'metal';
  }

  // Synthwave - bIII patterns or specific minor patterns
  if (progressionStr.includes('biii-bvii') || progressionStr === 'i-bvi-biii-bvii') {
    return 'synthwave';
  }

  // DnB - specific patterns with bVI-bVII
  if (progressionStr === 'i-bvi-bvii-i' || progressionStr === 'i-iv-bvi-bvii') {
    return 'dnb';
  }

  // Reggae - I-IV patterns or roots patterns
  if ((progressionStr === 'i-iv-i-v' || progressionStr === 'i-iv-i-iv') &&
      !progressionStr.includes('7')) {
    return 'reggae';
  }

  // Grunge - Dorian i-IV pattern or v-bVII-IV
  if (progressionStr === 'i-iv-i-iv' || progressionStr.includes('v-bvii-iv')) {
    return 'grunge';
  }

  // Punk - simple power chord patterns
  if ((progressionStr === 'i-bvi-bvii-i' || progressionStr === 'i-bvii-i-bvii') &&
      !progressionStr.includes('7')) {
    return 'punk';
  }

  // Celtic - Mixolydian patterns
  if (progressionStr === 'i-bvii-iv-i' && !progressionStr.includes('7')) {
    return 'celtic';
  }

  // Modal - specific modal patterns
  if (progressionStr === 'i-ii-i-ii' || progressionStr === 'i-iv-bvii-iv') {
    return 'modal';
  }

  // Industrial - bII drone patterns
  if (progressionStr === 'i-bii-i-bii' || progressionStr.includes('bii-bvii-bvi-bii')) {
    return 'industrial';
  }

  // Psytrance - drone or bII patterns
  if (progressionStr === 'i-bii-i-bii' || progressionStr === 'i-iv-bvii-iv') {
    return 'psytrance';
  }

  // Check for minimal patterns (single chord, simple alternation, or bVII patterns)
  if (progressionStr === 'i-i-i-i' || progressionStr === 'i-iv-i-iv' ||
      progressionStr === 'i-vii-i-vii' || progressionStr === 'i-vi-i-vi' ||
      progressionStr === 'i-vii-vi-vii' || progressionStr === 'i-vi-vii-i' ||
      progressionStr === 'i-bvii-i-bvii') {
    return 'minimal';
  }

  // Check for electronic patterns (simple, repetitive)
  if (progressionStr === 'i-vi-i-vi' || progressionStr === 'i-iii-vii-vi' ||
      progressionStr === 'i-vii-i-vii') {
    return 'electronic';
  }

  // Disco - vi-ii-V pattern
  if (progressionStr === 'i-vi-ii-v') {
    return 'disco';
  }

  // Gospel - worship patterns
  if (progressionStr === 'i-iv-i-v' || progressionStr.includes('iim7-iiim7-ivmaj7')) {
    return 'gospel';
  }

  // Country - simple I-IV-V patterns
  if (progressionStr === 'i-iv-v-i' || progressionStr === 'i-v-i-iv') {
    return 'country';
  }

  // Folk - similar to country but with modal borrowing
  if (progressionStr === 'i-ii-iv-v') {
    return 'folk';
  }

  // Classical - authentic cadence patterns
  if (progressionStr === 'i-iv-v-i' || progressionStr === 'i-ii-v-i') {
    return 'classical';
  }

  // Default to pop
  return 'pop';
}

/**
 * Generate chords from a progression pattern and key.
 * Expands the progression pattern to fill `bars * slotsPerBar` slots (one
 * chord per denominator beat of `meter`, one bar per progression step,
 * repeating the pattern as needed). Default meter '4/4' → the historical
 * `bars * 4` grid, byte-identical.
 */
function generateChordsFromProgression(
  progression: string[],
  tonic: string,
  mode: string,
  bars: number = 4,
  meter: string = '4/4'
): string[] {
  // Determine if we should use flats
  const preferFlats = ['F', 'Bb', 'Eb', 'Ab', 'Db', 'Gb'].includes(tonic);

  // Each progression entry is one BAR-CELL: a bare Roman numeral (that chord
  // holds the whole bar — the historical shape, expanded to 4 identical
  // beats) or a 4-slot cell like "VI . . V7" where "." holds the previous
  // beat's chord. When the progression already has exactly `bars` cells (the
  // composed-progression path) this is a 1:1 map; tiling/trimming only
  // happens on the fallback path (e.g. a random 4-chord progression for a
  // 16-bar scene). Log that degradation so it stays visible.
  if (progression.length !== bars) {
    console.log(
      `[ContractPromptService] progression length ${progression.length} != bars ${bars}; ` +
        `${progression.length < bars ? 'tiling' : 'trimming'} to fit`
    );
  }

  const meterParsed = tryParseTimeSignature(meter) ?? tryParseTimeSignature(DEFAULT_TIME_SIGNATURE)!;
  const cells = progression.map((cell) => cell.trim().split(/\s+/).filter((s) => s.length > 0));
  const tonicChord = romanToChord(mode === 'minor' ? 'i' : 'I', tonic, mode, preferFlats);
  return expandCellsToBeats(
    cells,
    bars,
    (roman) => romanToChord(roman, tonic, mode, preferFlats),
    tonicChord,
    meterParsed.slotsPerBar,
    meterParsed.grouping,
  );
}

/**
 * Coerce the caller's `bars` argument to the supported set, defaulting to 4.
 * The DB constraint (Migration 061) only allows {2, 4, 8, 16}; out-of-set
 * values here would later fail at scene:setBars, so we normalize early.
 */
function validateBarsArg(bars: number): 2 | 4 | 8 | 16 {
  return bars === 2 || bars === 4 || bars === 8 || bars === 16 ? bars : 4;
}

/**
 * Does the user's prompt text explicitly name a bar count? Matches the forms
 * the extraction LLM is told to recognize — "8 bars", "8-bar", "tight 2-bar
 * loop", "long-form 16 bars".
 *
 * Gates whether the LLM's extracted bar count is allowed to override the
 * caller's `bars`. The extractor is instructed to OMIT bars when the prompt
 * is silent, but a small model sometimes returns one anyway; honoring that
 * would silently reset a user's explicit bar-selector choice (e.g. 8 → 4) to
 * the model's guess. When the prompt is silent, the caller's value wins no
 * matter what the LLM returned. An EXPLICIT count in the prompt still
 * overrides (the user typed it).
 */
function promptMentionsBarCount(prompt: string): boolean {
  return /\b\d{1,2}\s*-?\s*bars?\b/i.test(prompt);
}

/**
 * Does the user's prompt text explicitly name a time signature? Matches the
 * forms the (P6) extraction LLM will be told to recognize:
 *   - a bare "N/D" pair — "3/4", "7/8", "12/8", "a waltz in 3 / 4"
 *   - the "in N-D time" spelling — "in 6-8 time", "in 7-8 time signature"
 *
 * This is the GATE only (the meter twin of promptMentionsBarCount): it
 * decides whether prompt text is ALLOWED to override the caller's meter
 * under `meterAuthority: 'prompt'`. Extraction itself stays structural
 * (LLM output field, never regex-parsed from prose) and ships in P6 —
 * nothing is wired to this yet.
 *
 * Deliberately shape-loose (any 1-2 digit pair): validity against the
 * ALLOWED_TIME_SIGNATURES policy list is the consumer's job, exactly as
 * promptMentionsBarCount matches "12 bars" and lets the parse step reject
 * unsupported counts.
 */
export function promptMentionsTimeSignature(prompt: string): boolean {
  // Bare or spoken "N/D" pair ("3/4", "6 / 8", optionally followed by
  // "time" / "time signature" / "meter").
  if (/\b\d{1,2}\s*\/\s*\d{1,2}\b/.test(prompt)) return true;
  // "in 6-8 time" / "in 68 time" style — requires the time/meter suffix so
  // ordinary hyphenated numbers ("6-8 chords") don't trip the gate.
  if (/\bin\s+\d{1,2}\s*-\s*\d{1,2}\s*(?:time|meter|metre)\b/i.test(prompt)) return true;
  return false;
}

/**
 * Parse an explicit, supported bar count out of the prompt text (using the same
 * shape promptMentionsBarCount detects). Returns 2/4/8/16 or null. Lets us tell
 * the LLM the exact length to compose to — deterministically, without depending
 * on the model echoing the count back. Unsupported counts (e.g. "12 bars")
 * return null so the caller's bar-selector choice wins.
 */
function parseBarCountFromPrompt(prompt: string): 2 | 4 | 8 | 16 | null {
  const match = prompt.match(/\b(\d{1,2})\s*-?\s*bars?\b/i);
  if (!match) return null;
  const n = parseInt(match[1], 10);
  return n === 2 || n === 4 || n === 8 || n === 16 ? n : null;
}

/**
 * Options for generateContractFromPrompt.
 */
export interface GenerateContractOptions {
  /**
   * Which bar count wins when the prompt TEXT names one (e.g. "8 bars of disco").
   *
   * - `'prompt'` (default): an explicit count in the prompt text overrides the
   *   caller's `bars` argument. Correct for freshly TYPED prompts (contract box,
   *   compose_scene / compose_contract descriptions) — the count is the user's
   *   most recent expression of intent, and those callers reconcile the scene's
   *   length_bars to `effectiveBars` afterwards.
   * - `'caller'`: the caller's `bars` argument is authoritative; the prompt text
   *   and the LLM's extracted bar count are BOTH ignored for sizing. Required for
   *   existing-scene REGENERATION flows that re-send a STORED contract_prompt
   *   (bar-selector regen, 🎲 shuffle): the stored text may carry a stale count
   *   from a previous length ("8 bars in f minor" regenerated at 16 bars must
   *   compose 16 bars, not 8 — the riff-daddy bug, 2026-07-04).
   */
  barsAuthority?: 'prompt' | 'caller';

  /**
   * Which METER wins when the prompt TEXT names one ("a waltz in 3/4") —
   * the Migration 078 twin of `barsAuthority`, gated by
   * {@link promptMentionsTimeSignature}.
   *
   * - `'prompt'` (default): an explicit "N/D" in freshly TYPED prompt text may
   *   override the caller's meter (the scene's stored time_signature). The
   *   LLM's structured `time_signature` field is the VALUE; the regex gate is
   *   only the PERMISSION — genre words alone ("a waltz") never flip the
   *   meter. Callers apply the returned `effectiveTimeSignature` via
   *   setSceneTimeSignature only while the scene is track-free.
   * - `'caller'`: the scene's stored meter is authoritative; prompt-text meters
   *   are ignored (the extraction isn't even requested). Required for
   *   stored-prompt REGENERATION (bar-selector regen, 🎲 shuffle) where the
   *   text may carry a stale meter — same rationale as barsAuthority='caller'.
   */
  meterAuthority?: 'prompt' | 'caller';

  /**
   * The caller's meter — the target scene's stored time_signature (Migration
   * 078). Parameterizes the extractor's grammar teaching and sizes the
   * returned chord grid (`bars × slotsPerBar`). Default '4/4' (byte-identical
   * legacy behavior). Unparseable values fall back to '4/4'.
   */
  timeSignature?: string;
}

/**
 * Generate contract parameters and chord progression from a natural language prompt
 *
 * Uses the new parallel LLM extraction approach:
 * 1. Fires 4 parallel LLM calls for key, progression, BPM, and genre
 * 2. Validates each result with fallbacks
 * 3. Generates actual chords from key + progression using romanToChord
 *
 * @param prompt - The user's description of the desired music (e.g., "slow dark jazz")
 * @param bars - Bar count hint from the caller (typically the scene's current
 *   length_bars). The LLM's extracted bar count overrides this when present.
 * @param siblingScenes - Optional list of OTHER scenes already in the project,
 *   used to give the LLM context about the harmonic landscape so it can pick a
 *   key that fits with the rest of the project. Pass `undefined` for the first
 *   scene in a project; behavior is identical to omitting siblings entirely.
 * @returns Contract parameters, generated chord progression, and effectiveBars
 *   so the caller knows which bar count was used.
 */
export async function generateContractFromPrompt(
  prompt: string,
  bars: number = 4,
  siblingScenes?: SiblingSceneContext[],
  options?: GenerateContractOptions
): Promise<ContractPromptResult> {
  const trimmedPrompt = prompt.trim();

  if (!trimmedPrompt) {
    return {
      success: false,
      error: 'Prompt cannot be empty',
    };
  }

  const barsAuthority: 'prompt' | 'caller' = options?.barsAuthority ?? 'prompt';
  const meterAuthority: 'prompt' | 'caller' = options?.meterAuthority ?? 'prompt';
  // The caller's (scene's) meter; unparseable → '4/4'.
  const callerMeter: string = tryParseTimeSignature(options?.timeSignature ?? '')
    ? (options!.timeSignature as string)
    : DEFAULT_TIME_SIGNATURE;
  // The meter GATE: prompt text must contain an explicit "N/D" for the
  // extracted meter to be honored (the regex is the PERMISSION; the LLM's
  // structured time_signature field is the VALUE). Genre words alone
  // ("a waltz") never pass. Under 'caller' authority the extraction is not
  // even requested.
  const promptHasMeter =
    meterAuthority === 'prompt' && promptMentionsTimeSignature(trimmedPrompt);
  if (meterAuthority === 'caller' && promptMentionsTimeSignature(trimmedPrompt)) {
    console.log(
      `[ContractPromptService] meterAuthority=caller: ignoring time signature in prompt text; keeping ${callerMeter}`
    );
  }

  console.log(
    `[ContractPromptService] Generating contract from prompt: "${trimmedPrompt}" ` +
      `(bars=${bars}, barsAuthority=${barsAuthority}, siblingCount=${siblingScenes?.length ?? 0})`
  );

  // Resolve the target bar count BEFORE extraction so the LLM composes a
  // progression of the right length (one chord per bar). With the default
  // 'prompt' authority an explicit count in the prompt text wins; otherwise
  // (and always under 'caller' authority) the caller's bar-selector choice is
  // authoritative. 'caller' exists for stored-prompt regeneration, where the
  // prompt text can carry a stale count from a previous scene length.
  const callerBars = validateBarsArg(bars);
  const promptHasBars = barsAuthority === 'prompt' && promptMentionsBarCount(trimmedPrompt);
  const promptBars = promptHasBars ? parseBarCountFromPrompt(trimmedPrompt) : null;
  const targetBars: 2 | 4 | 8 | 16 = promptBars ?? callerBars;
  if (barsAuthority === 'caller' && promptMentionsBarCount(trimmedPrompt)) {
    console.log(
      `[ContractPromptService] barsAuthority=caller: ignoring bar count in prompt text; composing ${targetBars} bars`
    );
  }

  try {
    // Use the new parallel extraction approach — the LLM composes a
    // targetBars-length progression (one chord per bar). The legacy 3-arg
    // call shape is kept whenever no meter work is needed (caller on 4/4,
    // gate closed) so the default path stays byte-identical.
    const wantsMeterOpts = callerMeter !== DEFAULT_TIME_SIGNATURE || promptHasMeter;
    const extraction = wantsMeterOpts
      ? await extractFromDescription(trimmedPrompt, targetBars, siblingScenes, {
          meter: callerMeter,
          extractTimeSignature: promptHasMeter,
        })
      : await extractFromDescription(trimmedPrompt, targetBars, siblingScenes);

    console.log('[ContractPromptService] Extraction complete:', {
      key: `${extraction.key.tonic} ${extraction.key.mode}`,
      progression: extraction.progression.join('-'),
      bpm: extraction.bpm,
      genre: extraction.genre,
      fallbacks: extraction.fallbacks,
    });

    // Meter precedence (mirrors bars): the LLM-extracted meter wins ONLY
    // when the prompt text passed the gate AND the extractor returned an
    // allowlisted value; otherwise the caller's meter stands. The chord grid
    // below is expanded in this meter (bars × slotsPerBar slots).
    const effectiveTimeSignature: string =
      promptHasMeter && extraction.timeSignature ? extraction.timeSignature : callerMeter;
    if (effectiveTimeSignature !== callerMeter) {
      console.log(
        `[ContractPromptService] Prompt named time signature ${effectiveTimeSignature}, overriding caller's ${callerMeter}`
      );
    }

    // Use LLM-extracted genre as primary style source; fall back to progression inference
    const style = genreToStyle(extraction.genre) ?? inferStyleFromProgression(extraction.progression);

    // Bars precedence: an explicit bar count in the PROMPT TEXT wins; otherwise
    // the caller's bars value is authoritative. Callers (UI / IPC) pass the
    // scene's current length — i.e. the user's bar-selector choice. We gate the
    // override on the prompt actually mentioning bars because the extractor
    // sometimes returns a count for a silent prompt; honoring that would reset
    // the user's explicit selection (e.g. an 8-bar scene → 4) to the model's
    // guess. Chord generation below uses effectiveBars, so the grid stays sized
    // to whichever value won.
    // `!= null` (loose) rejects both null and undefined — extraction.bars is an
    // optional field, so it can be either when the LLM omitted a bar count.
    // The prompt no longer asks the model for a bar count, so extraction.bars is
    // normally null and effectiveBars === targetBars; the override is retained as
    // a cross-check for when the prompt text explicitly named a count.
    const effectiveBars: 2 | 4 | 8 | 16 =
      promptHasBars && extraction.bars != null ? extraction.bars : targetBars;

    if (promptHasBars && extraction.bars != null && extraction.bars !== callerBars) {
      console.log(
        `[ContractPromptService] Prompt named bars=${extraction.bars}, overriding caller's bars=${callerBars}`
      );
    } else if (!promptHasBars && extraction.bars != null && extraction.bars !== callerBars) {
      console.log(
        `[ContractPromptService] Ignoring extracted bars=${extraction.bars} (prompt silent about length); keeping caller's bars=${callerBars}`
      );
    }

    // Generate actual chord symbols from key + progression, expanded in the
    // EFFECTIVE meter's slot grid (bars × slotsPerBar).
    const chords = generateChordsFromProgression(
      extraction.progression,
      extraction.key.tonic,
      extraction.key.mode,
      effectiveBars,
      effectiveTimeSignature
    );

    console.log('[ContractPromptService] Generated', chords.length, 'chords');
    console.log('[ContractPromptService] First few chords:', chords.slice(0, 4));

    // Bar-count guarantee: the chord grid MUST be exactly effectiveBars ×
    // slotsPerBar slots (× 4 in 4/4). generateChordsFromProgression already
    // sizes to effectiveBars (tiling as a last resort), so this is an
    // invariant, not a fix-up — but the user requires that an incorrect bar
    // length is never returned, so we assert it loudly.
    const expectedBeats =
      effectiveBars *
      (tryParseTimeSignature(effectiveTimeSignature)?.slotsPerBar ?? 4);
    if (chords.length !== expectedBeats) {
      console.error(
        `[ContractPromptService] BAR-COUNT INVARIANT VIOLATED: expected ${expectedBeats} beats ` +
          `(${effectiveBars} bars) but got ${chords.length}. This should be impossible.`
      );
    }

    // Build parameters with audit trail
    const parameters: ContractParameters = {
      bpm: extraction.bpm,
      key: extraction.key,
      style,
      genre: extraction.genre,
      progression: extraction.progression,
      extracted: extraction.extracted,
    };

    return {
      success: true,
      parameters,
      chords,
      genre: extraction.genre,
      effectiveBars,
      effectiveTimeSignature,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    console.error('[ContractPromptService] Error generating contract:', errorMessage);

    // Timeout errors should surface to the user rather than silently using random values
    const isTimeout = errorMessage.includes('timed out');
    if (isTimeout) {
      return {
        success: false,
        error: errorMessage,
      };
    }

    // Auth errors should surface to the user — never generate fallback chords when not logged in
    const isAuthError = errorMessage.toLowerCase().includes('please log in');
    if (isAuthError) {
      return {
        success: false,
        error: errorMessage,
      };
    }

    // For other errors, return fallback values so the user still gets a contract
    return createFallbackResult(errorMessage, bars, callerMeter);
  }
}

/**
 * Create a fallback result with default values. `meter` sizes the fallback
 * chord grid to the caller's (scene's) meter — default '4/4'.
 */
function createFallbackResult(
  warning?: string,
  bars: number = 4,
  meter: string = DEFAULT_TIME_SIGNATURE
): ContractPromptResult {
  const key = getRandomKey();
  const progression = getRandomProgression(key.mode);
  const style = inferStyleFromProgression(progression);
  const effectiveBars = validateBarsArg(bars);

  const parameters: ContractParameters = {
    bpm: DEFAULT_BPM,
    key,
    style,
    genre: null,
    progression,
    // Include extracted field for consistency (all null since this is a fallback)
    extracted: {
      key: null,
      progression: null,
      bpm: null,
      genre: null,
    },
  };

  const chords = generateChordsFromProgression(
    progression,
    key.tonic,
    key.mode,
    effectiveBars,
    meter
  );

  return {
    success: false,
    usedDefaults: true,
    parameters,
    chords,
    genre: null,
    effectiveBars,
    effectiveTimeSignature: meter,
    error: warning ? `Used defaults due to: ${warning}` : undefined,
  };
}

// ============================================================================
// Transition contract generation (transition-as-scene, Migration 073)
// ============================================================================

const TRANSITION_NOTE_RE = /^[A-G](#|b)?$/;

/** Parse a scene key string ("C major", "c# minor", "Db minor") into a TransitionKey. */
function parseKeyString(s: string | null | undefined): TransitionKey | null {
  if (!s || typeof s !== 'string') return null;
  const tokens = s.trim().split(/\s+/);
  if (tokens.length === 0 || tokens[0].length === 0) return null;
  const rawTonic = tokens[0];
  const tonic = rawTonic[0].toUpperCase() + rawTonic.slice(1).replace(/B/g, 'b');
  if (!TRANSITION_NOTE_RE.test(tonic)) return null;
  const modeStr = tokens.slice(1).join(' ').toLowerCase();
  const mode: 'major' | 'minor' = modeStr.startsWith('min') ? 'minor' : 'major';
  return { tonic, mode };
}

/**
 * Classify how far apart two keys are. Mirrors deriveRelationship in
 * transition-key-compatibility.ts but uses only the light circle-of-fifths
 * primitives (no heavy chord-bridge-builder chain).
 */
function deriveKeyRelationship(a: TransitionKey, b: TransitionKey): 'same' | 'relative' | 'parallel' | 'near' | 'distant' {
  const sameTonic = normalizeKeyTonic(a.tonic) === normalizeKeyTonic(b.tonic);
  if (sameTonic && a.mode === b.mode) return 'same';
  if (areRelativeKeys(a, b)) return 'relative';
  if (sameTonic) return 'parallel';
  if (getCircleDistance(a, b) <= 1) return 'near';
  return 'distant';
}

/**
 * Deterministic fallback transition (used when the LLM is unavailable): start on
 * the source tonic, set up the target's dominant in the penultimate bar, and
 * land on the target tonic. Always in the target key.
 */
function buildFallbackTransitionPerBar(fromKey: TransitionKey, toKey: TransitionKey, bars: number): string[] {
  const triad = (k: TransitionKey): string => `${k.tonic}:${k.mode === 'minor' ? 'min' : 'maj'}`;
  const fromTonic = triad(fromKey);
  const toTonic = triad(toKey);

  let domChord = toTonic;
  try {
    const preferFlats = ['F', 'Bb', 'Eb', 'Ab', 'Db', 'Gb'].includes(toKey.tonic);
    const domPc = (notePc(toKey.tonic) + 7) % 12;
    const domRoot = preferFlats ? CHROMATIC_FLAT[domPc] : CHROMATIC_SHARP[domPc];
    domChord = `${domRoot}:7`;
  } catch {
    // notePc only throws on an unknown note; keep domChord = toTonic.
  }

  if (bars <= 1) return [toTonic];
  if (bars === 2) return [domChord, toTonic];
  const out: string[] = [];
  for (let i = 0; i < bars; i++) {
    if (i === bars - 1) out.push(toTonic);
    else if (i === bars - 2) out.push(domChord);
    else out.push(fromTonic);
  }
  return out;
}

/**
 * Expand per-bar cells to one chord per SLOT (denominator beat) of `meter`
 * — 4 per bar in 4/4, byte-identical to the historical expansion. A cell is
 * a bare "root:quality" chord (whole bar) or `slotsPerBar` space-separated
 * slots with "." = hold previous. Callers always pass exactly `bars` cells
 * (extract/fallback both size the array first), so the modulo tiling inside
 * expandCellsToBeats never fires in practice.
 */
function expandPerBarToBeats(
  perBar: string[],
  bars: number,
  fallbackChord: string,
  meter: string = DEFAULT_TIME_SIGNATURE
): string[] {
  const meterParsed = tryParseTimeSignature(meter) ?? tryParseTimeSignature(DEFAULT_TIME_SIGNATURE)!;
  const cells = perBar.map((cell) => cell.trim().split(/\s+/).filter((s) => s.length > 0));
  return expandCellsToBeats(
    cells,
    bars,
    (token) => token,
    fallbackChord,
    meterParsed.slotsPerBar,
    meterParsed.grouping,
  );
}

export interface TransitionContractOptions {
  /** Genre to attach to the transition (typically inherited from the target scene). */
  genre?: string | null;
  /** BPM hint (project tempo); not persisted per-scene, informational only. */
  bpm?: number;
  /**
   * The transition scene's meter (Migration 078 — stamped from the TARGET
   * scene by transition-scene-service). Sizes the chord grid (bars ×
   * slotsPerBar) and the final-bar tonic anchor (finalCadenceSlotCount).
   * Default '4/4' — byte-identical legacy behavior.
   */
  timeSignature?: string;
}

/**
 * Generate a CONTRACT for a transition/bridge scene that modulates from
 * `fromKeyStr` to `toKeyStr`. The contract KEY is always the TARGET key; the
 * chord progression is relaxed-but-anchored (chromatic freedom in the middle,
 * guaranteed to land on the target tonic).
 *
 * Returns the same `ContractPromptResult` shape as generateContractFromPrompt,
 * so the caller persists it with the identical saveChordProgression path. Even
 * when the LLM is unavailable the result still carries a deterministic
 * in-target-key progression (success=false only flags that the LLM didn't run,
 * e.g. auth/timeout, so the caller can mark the scene partial).
 */
export async function generateTransitionContract(
  fromKeyStr: string,
  toKeyStr: string,
  bars: number,
  opts: TransitionContractOptions = {}
): Promise<ContractPromptResult> {
  const effectiveBars = validateBarsArg(bars);
  const toKey: TransitionKey = parseKeyString(toKeyStr) ?? { tonic: 'C', mode: 'major' };
  const fromKey: TransitionKey = parseKeyString(fromKeyStr) ?? toKey;
  const relationship = deriveKeyRelationship(fromKey, toKey);
  const bpm = validateBPM(opts.bpm);
  const genre = validateGenre(opts.genre);
  const style = genreToStyle(genre) ?? 'pop';
  const meter: string = tryParseTimeSignature(opts.timeSignature ?? '')
    ? (opts.timeSignature as string)
    : DEFAULT_TIME_SIGNATURE;

  console.log(
    `[ContractPromptService] Generating TRANSITION contract ${fromKey.tonic} ${fromKey.mode} → ` +
      `${toKey.tonic} ${toKey.mode} (${relationship}, ${effectiveBars} bars)`
  );

  const buildResult = (
    perBar: string[],
    success: boolean,
    extra: { usedDefaults?: boolean; error?: string } = {}
  ): ContractPromptResult => {
    const toTonicChord = `${toKey.tonic}:${toKey.mode === 'minor' ? 'min' : 'maj'}`;
    const chords = expandPerBarToBeats(perBar, effectiveBars, toTonicChord, meter);
    const parameters: ContractParameters = {
      bpm,
      key: { tonic: toKey.tonic as NoteTonic, mode: toKey.mode },
      style,
      genre,
      progression: perBar,
      extracted: { key: null, progression: null, bpm: null, genre: null },
    };
    return {
      success,
      usedDefaults: extra.usedDefaults,
      parameters,
      chords,
      genre,
      effectiveBars,
      effectiveTimeSignature: meter,
      error: extra.error,
    };
  };

  try {
    const extraction = await extractTransitionProgression(fromKey, toKey, effectiveBars, relationship, meter);
    return buildResult(extraction.chordsPerBar, true);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const isTimeout = msg.toLowerCase().includes('timed out');
    const isAuth = msg.toLowerCase().includes('please log in');
    const fallback = buildFallbackTransitionPerBar(fromKey, toKey, effectiveBars);

    if (isTimeout || isAuth) {
      // Surface the failure (caller flags the scene partial), but still hand back
      // a deterministic in-target-key progression so the transition lands in the
      // right key rather than the random one createScene seeded.
      console.warn(
        `[ContractPromptService] Transition contract LLM unavailable (${msg}); using fallback in target key`
      );
      return buildResult(fallback, false, { usedDefaults: true, error: msg });
    }

    console.warn(
      `[ContractPromptService] Transition contract LLM error (${msg}); using deterministic fallback`
    );
    return buildResult(fallback, true, { usedDefaults: true, error: msg });
  }
}
