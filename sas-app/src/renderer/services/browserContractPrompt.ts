import {
  normalizeAccidentals,
  normalizeMode,
} from '../../shared/utils/key-compare';
import { GEMINI_MODELS } from '../../shared/config/llm-models';
import { tryNotePc } from '../../music-engine/music-theory-constants';
import {
  DEFAULT_TIME_SIGNATURE,
  formatMeter,
  tryParseTimeSignature,
} from '../../shared/utils/time-signature';
import {
  buildContractSystemPrompt,
  expandChordsToBeats,
  genreToStyle,
  parseContractJsonObject,
  validateBPM,
  validateGenre,
  validateKey,
  validateStyle,
} from '../../music-engine/services/contract-prompt-pure';
import { generateChordProgressionWithKey } from '../../music-engine/services/chord-progression-generator';

export interface BrowserContractPromptParams {
  prompt: string;
  projectId?: string;
  bars?: 2 | 4 | 8 | 16;
  sceneId?: string;
  barsAuthority?: 'prompt' | 'caller';
  meterAuthority?: 'prompt' | 'caller';
  timeSignature?: string;
  /** When true and gateway returns `errorCategory: 'no_token'`, return a local parse/progression. */
  allowOfflineFallback?: boolean;
  /** True when triggered by the 🎲 Key / Chords shuffle button. */
  shuffle?: boolean;
  /** When shuffling: true = pick a fresh key + chords; false = keep current key, pick fresh chords. */
  rerollKey?: boolean;
  /** Current scene key to avoid repeating when rerolling key. */
  avoidKey?: { tonic: string; mode: string } | null;
  /** Current scene chords to avoid repeating when shuffling chords. */
  avoidChords?: readonly string[];
}

export type GatewayJsonCaller = (
  path: string,
  body?: Record<string, unknown>,
  method?: 'GET' | 'POST',
) => Promise<{
  success: boolean;
  data?: unknown;
  error?: string;
  status?: number;
  errorCategory?: string;
}>;

const KNOWN_GENRES: Array<{ pattern: RegExp; genre: string; defaultBpm: number; defaultMode: 'minor' | 'major' }> = [
  { pattern: /\b(dubstep|riddim)\b/i, genre: 'dubstep', defaultBpm: 140, defaultMode: 'minor' },
  { pattern: /\b(dnb|drum\s*(?:&|and|n)\s*bass|jungle)\b/i, genre: 'dnb', defaultBpm: 174, defaultMode: 'minor' },
  { pattern: /\b(techno)\b/i, genre: 'techno', defaultBpm: 130, defaultMode: 'minor' },
  { pattern: /\b(deep\s+house|house)\b/i, genre: 'house', defaultBpm: 124, defaultMode: 'minor' },
  { pattern: /\b(trap)\b/i, genre: 'trap', defaultBpm: 140, defaultMode: 'minor' },
  { pattern: /\b(hip[\s-]?hop|boom\s*bap)\b/i, genre: 'hip-hop', defaultBpm: 92, defaultMode: 'minor' },
  { pattern: /\b(lo[\s-]?fi)\b/i, genre: 'lofi', defaultBpm: 84, defaultMode: 'major' },
  { pattern: /\b(synthwave|retrowave)\b/i, genre: 'synthwave', defaultBpm: 108, defaultMode: 'minor' },
  { pattern: /\b(ambient|drone|pad)\b/i, genre: 'ambient', defaultBpm: 78, defaultMode: 'major' },
  { pattern: /\b(pop)\b/i, genre: 'pop', defaultBpm: 118, defaultMode: 'major' },
  { pattern: /\b(rock)\b/i, genre: 'rock', defaultBpm: 122, defaultMode: 'major' },
];

const CHROMATIC = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'] as const;

const ALL_24_KEYS: ReadonlyArray<{ tonic: string; mode: 'major' | 'minor' }> = [
  { tonic: 'C', mode: 'major' },
  { tonic: 'G', mode: 'major' },
  { tonic: 'D', mode: 'major' },
  { tonic: 'A', mode: 'major' },
  { tonic: 'E', mode: 'major' },
  { tonic: 'B', mode: 'major' },
  { tonic: 'F#', mode: 'major' },
  { tonic: 'F', mode: 'major' },
  { tonic: 'Bb', mode: 'major' },
  { tonic: 'Eb', mode: 'major' },
  { tonic: 'Ab', mode: 'major' },
  { tonic: 'Db', mode: 'major' },
  { tonic: 'A', mode: 'minor' },
  { tonic: 'E', mode: 'minor' },
  { tonic: 'B', mode: 'minor' },
  { tonic: 'F#', mode: 'minor' },
  { tonic: 'C#', mode: 'minor' },
  { tonic: 'G#', mode: 'minor' },
  { tonic: 'Eb', mode: 'minor' },
  { tonic: 'D', mode: 'minor' },
  { tonic: 'G', mode: 'minor' },
  { tonic: 'C', mode: 'minor' },
  { tonic: 'F', mode: 'minor' },
  { tonic: 'Bb', mode: 'minor' },
];

const SHUFFLE_STYLES = [
  'pop',
  'electronic',
  'deephouse',
  'synthwave',
  'funk',
  'soul',
  'lofi',
  'proghouse',
  'disco',
  'modal',
  'dnb',
  'jazz',
] as const;

const HARMONIC_FLAVORS = [
  'diatonic movement with strong root motion',
  'dorian or mixolydian modal color',
  'warm 7th-chord voicings and smooth turnaround',
  'borrowed chord or chromatic mediant lift',
  'syncopated electronic cadence avoiding clichés',
  'soulful pre-dominant to dominant tension and release',
  'cinematic ascending or descending bass-root line',
  'punchy club progression with distinct bar-to-bar contrast',
] as const;

interface ProjectShuffleMemory {
  lastOfflineShuffleKey: string;
  lastOfflineShuffleSig: string;
  recentGatewayContracts: Array<{ keySig: string; chordSig: string; summary: string }>;
}

const DEFAULT_MEMORY_SCOPE = '__default__';
const shuffleMemoryByProject = new Map<string, ProjectShuffleMemory>();

function memoryFor(projectId?: string): ProjectShuffleMemory {
  const scope = projectId && projectId.trim() ? projectId.trim() : DEFAULT_MEMORY_SCOPE;
  let mem = shuffleMemoryByProject.get(scope);
  if (!mem) {
    mem = { lastOfflineShuffleKey: '', lastOfflineShuffleSig: '', recentGatewayContracts: [] };
    shuffleMemoryByProject.set(scope, mem);
  }
  return mem;
}

/** Clears shuffle/chord anti-repetition history (e.g. on account change or project delete). */
export function resetContractPromptHistory(projectId?: string): void {
  if (projectId && projectId.trim()) {
    shuffleMemoryByProject.delete(projectId.trim());
  } else {
    shuffleMemoryByProject.clear();
  }
}

function noteAt(root: number, offset: number): string {
  return CHROMATIC[(root + offset + 12) % 12];
}

/**
 * Normalizes shorthand chord symbols (e.g. "Cm", "G7", "Bbm", "F") into
 * canonical `root:quality` format ("C:min", "G:7", "Bb:min", "F:maj") expected
 * by `scene-chord.ts` and `chord-to-pitches.ts`.
 */
export function toCanonicalChordSymbol(symbol: string): string {
  const trimmed = typeof symbol === 'string' ? normalizeAccidentals(symbol.trim()) : '';
  if (!trimmed) return 'C:maj';
  const match = trimmed.match(/^([A-Ga-g])([#b]?)(?::)?(.*)$/);
  if (!match) return trimmed;

  const rawRoot = `${match[1].toUpperCase()}${match[2] ? match[2].toLowerCase() : ''}`;
  const qualRaw = match[3].trim();
  if (!qualRaw) return `${rawRoot}:maj`;

  const q = qualRaw.toLowerCase();
  if (q === 'm' || q === 'min') return `${rawRoot}:min`;
  if (q === 'm7' || q === 'min7') return `${rawRoot}:min7`;
  if (q === 'm9' || q === 'min9') return `${rawRoot}:m9`;
  if (q === 'maj') return `${rawRoot}:maj`;
  if (q === 'maj7') return `${rawRoot}:maj7`;
  if (q === '7' || q === 'dom7') return `${rawRoot}:7`;
  if (q === '9' || q === 'm7b5' || q === '6' || q === 'm6') return `${rawRoot}:${q}`;
  if (q === 'dim' || q === 'dim7' || q === 'aug' || q === 'sus2' || q === 'sus4') {
    return `${rawRoot}:${q}`;
  }
  return `${rawRoot}:${qualRaw}`;
}

function buildOfflineProgression(
  tonic: string,
  mode: 'minor' | 'major',
  bars: 2 | 4 | 8 | 16,
  timeSignature = DEFAULT_TIME_SIGNATURE,
): string[] {
  const root = tryNotePc(tonic) ?? 0;
  const cycle =
    mode === 'minor'
      ? [
          `${noteAt(root, 0)}:min`,
          `${noteAt(root, 8)}:maj`,
          `${noteAt(root, 3)}:maj`,
          `${noteAt(root, 10)}:maj`,
        ]
      : [
          `${noteAt(root, 0)}:maj`,
          `${noteAt(root, 7)}:maj`,
          `${noteAt(root, 9)}:min`,
          `${noteAt(root, 5)}:maj`,
        ];
  const beatsPerBar = tryParseTimeSignature(timeSignature)?.num ?? 4;
  const out: string[] = [];
  for (let bar = 0; bar < bars; bar++) {
    const chord = cycle[bar % cycle.length];
    for (let beat = 0; beat < beatsPerBar; beat++) {
      out.push(chord);
    }
  }
  return out;
}

function extractExplicitKey(cleanPrompt: string): { tonic: string; mode: 'major' | 'minor' } | null {
  const keyMatch =
    cleanPrompt.match(/\b(?:in\s+)?([A-Ga-g][#b]?)\s*(major|minor|maj|min)\b/i) ??
    cleanPrompt.match(/\bin\s+([A-Ga-g][#b]?)(m)\b/);
  if (!keyMatch) return null;
  const semitone = tryNotePc(keyMatch[1]);
  if (semitone === undefined) return null;
  const mode = normalizeMode(keyMatch[2]) === 'major' ? 'major' : 'minor';
  const rawSpelling = `${keyMatch[1][0].toUpperCase()}${keyMatch[1].slice(1).toLowerCase()}`;
  const matchingKey = ALL_24_KEYS.find(
    (k) => k.mode === mode && tryNotePc(k.tonic) === semitone && k.tonic === rawSpelling,
  );
  return {
    tonic: matchingKey ? matchingKey.tonic : CHROMATIC[semitone],
    mode,
  };
}

function isShuffleOrRandomChordRequest(
  cleanPrompt: string,
  opts?: Pick<BrowserContractPromptParams, 'shuffle'>,
): boolean {
  if (opts?.shuffle === true) return true;
  return /\b(fresh|random|new|another|surprise|varied)\s+(?:key\s+and\s+)?chord(?:s|\s+progression)\b/i.test(
    cleanPrompt,
  );
}

function collapseProgressionSignature(chords: readonly string[] | undefined, beatsPerBar: number): string {
  if (!chords || chords.length === 0) return '';
  const step = Math.max(1, beatsPerBar);
  const barChords: string[] = [];
  for (let i = 0; i < chords.length; i += step) {
    barChords.push(toCanonicalChordSymbol(chords[i]));
  }
  return barChords.join(' - ');
}

function keySignatureOf(key?: { tonic: string; mode: string } | null): string {
  if (!key || !key.tonic) return '';
  const pc = tryNotePc(key.tonic);
  const normMode = normalizeMode(key.mode) === 'major' ? 'major' : 'minor';
  return `${pc ?? key.tonic}:${normMode}`;
}

function pickRandomKeyAvoiding(
  avoidKeys: ReadonlySet<string>,
  preferredMode?: 'major' | 'minor' | null,
): { tonic: string; mode: 'major' | 'minor' } {
  const modeFiltered = preferredMode
    ? ALL_24_KEYS.filter((k) => k.mode === preferredMode)
    : [...ALL_24_KEYS];
  const fresh = modeFiltered.filter((k) => !avoidKeys.has(keySignatureOf(k)));
  const pool = fresh.length > 0 ? fresh : modeFiltered;
  return pool[Math.floor(Math.random() * pool.length)];
}

function buildVariedShuffleProgression(opts: {
  cleanPrompt: string;
  projectId?: string;
  explicitKey: { tonic: string; mode: 'major' | 'minor' } | null;
  rerollKey?: boolean;
  avoidKey?: { tonic: string; mode: string } | null;
  avoidChords?: readonly string[];
  bars: 2 | 4 | 8 | 16;
  timeSignature: string;
  genreName: string | null;
}): { key: { tonic: string; mode: 'major' | 'minor' }; chords: string[]; style: string } {
  const mem = memoryFor(opts.projectId);
  const beatsPerBar = tryParseTimeSignature(opts.timeSignature)?.slotsPerBar ?? 4;
  const avoidKeySet = new Set<string>();
  if (mem.lastOfflineShuffleKey) avoidKeySet.add(mem.lastOfflineShuffleKey);
  if (opts.avoidKey) avoidKeySet.add(keySignatureOf(opts.avoidKey));
  for (const r of mem.recentGatewayContracts.slice(-4)) avoidKeySet.add(r.keySig);

  let moodFilter: 'major' | 'minor' | null = null;
  if (/\b(dark|moody|sad|brooding|melancholic|heavy)\b/i.test(opts.cleanPrompt)) {
    moodFilter = 'minor';
  } else if (/\b(bright|happy|uplifting|sunny|warm|cheerful)\b/i.test(opts.cleanPrompt)) {
    moodFilter = 'major';
  }

  let targetKey: { tonic: string; mode: 'major' | 'minor' };
  if (opts.explicitKey) {
    targetKey = opts.explicitKey;
  } else if (opts.rerollKey === false && opts.avoidKey?.tonic) {
    targetKey = {
      tonic: opts.avoidKey.tonic,
      mode: normalizeMode(opts.avoidKey.mode) === 'major' ? 'major' : 'minor',
    };
  } else {
    targetKey = pickRandomKeyAvoiding(avoidKeySet, moodFilter);
  }

  const mappedGenreStyle =
    opts.genreName && opts.genreName.toLowerCase() !== 'electronic'
      ? genreToStyle(opts.genreName)
      : null;
  const avoidSig = collapseProgressionSignature(opts.avoidChords, beatsPerBar);

  let chosenChords: string[] = [];
  let chosenStyle: string = mappedGenreStyle ?? SHUFFLE_STYLES[Math.floor(Math.random() * SHUFFLE_STYLES.length)];

  for (let attempt = 0; attempt < 14; attempt++) {
    const styleCandidate =
      attempt === 0 && mappedGenreStyle
        ? mappedGenreStyle
        : SHUFFLE_STYLES[Math.floor(Math.random() * SHUFFLE_STYLES.length)];
    const generated = generateChordProgressionWithKey(
      targetKey.tonic,
      targetKey.mode,
      opts.bars,
      beatsPerBar,
      styleCandidate,
    );
    const canonical = expandChordsToBeats(
      generated.chords.map((c) => toCanonicalChordSymbol(c)),
      opts.bars,
      beatsPerBar,
    );
    const sig = collapseProgressionSignature(canonical, beatsPerBar);
    const distinctCount = new Set(canonical).size;
    chosenChords = canonical;
    chosenStyle = styleCandidate;
    if (
      sig !== avoidSig &&
      sig !== mem.lastOfflineShuffleSig &&
      (opts.bars < 2 || distinctCount >= 2 || /\b(drone|minimal)\b/i.test(opts.cleanPrompt))
    ) {
      break;
    }
  }

  mem.lastOfflineShuffleKey = keySignatureOf(targetKey);
  mem.lastOfflineShuffleSig = collapseProgressionSignature(chosenChords, beatsPerBar);
  return { key: targetKey, chords: chosenChords, style: chosenStyle };
}

function parseEffectiveBars(prompt: string, callerBars?: number, authority?: 'prompt' | 'caller'): 2 | 4 | 8 | 16 {
  const validCaller: 2 | 4 | 8 | 16 =
    callerBars === 2 || callerBars === 4 || callerBars === 8 || callerBars === 16 ? callerBars : 4;
  if (authority === 'caller') return validCaller;
  const m = prompt.match(/\b(2|4|8|16)[\s-]*bars?\b/i);
  if (m) {
    const n = Number(m[1]);
    if (n === 2 || n === 4 || n === 8 || n === 16) return n;
  }
  return validCaller;
}

function parseEffectiveMeter(prompt: string, callerMeter?: string, authority?: 'prompt' | 'caller'): string {
  const parsedCaller = tryParseTimeSignature(callerMeter);
  const validCaller = parsedCaller ? formatMeter(parsedCaller) : DEFAULT_TIME_SIGNATURE;
  if (authority === 'caller') return validCaller;
  const m = prompt.match(/\b(\d+\/\d+)\b/);
  if (m) {
    const parsedPrompt = tryParseTimeSignature(m[1]);
    if (parsedPrompt) return formatMeter(parsedPrompt);
  }
  if (/\bwaltz\b/i.test(prompt)) return '3/4';
  return validCaller;
}

/**
 * Local parser used when signed-out callers opt in (`allowOfflineFallback: true`).
 * Keeps deterministic defaults for explicit contract descriptions, while using the
 * music-theory random progression engine on 🎲 shuffles and random-chord requests
 * so new projects and shuffles never repeat the same static progression.
 */
export function parseContractPromptOffline(
  prompt: string,
  opts?: Pick<
    BrowserContractPromptParams,
    'projectId' | 'bars' | 'barsAuthority' | 'timeSignature' | 'meterAuthority' | 'shuffle' | 'rerollKey' | 'avoidKey' | 'avoidChords'
  >,
) {
  const cleanPrompt = normalizeAccidentals(prompt.trim());
  const effectiveBars = parseEffectiveBars(cleanPrompt, opts?.bars, opts?.barsAuthority);
  const effectiveTimeSignature = parseEffectiveMeter(cleanPrompt, opts?.timeSignature, opts?.meterAuthority);

  const genreHit = KNOWN_GENRES.find((g) => g.pattern.test(cleanPrompt));
  const bpmMatch =
    cleanPrompt.match(/\b(\d{1,4})\s*bpm\b/i) ??
    cleanPrompt.match(/\b(?:bpm|tempo)\s*[:=]?\s*(\d{1,4})\b/i);
  const rawBpm = bpmMatch ? Number(bpmMatch[1]) : (genreHit?.defaultBpm ?? 120);
  const bpm = Math.min(240, Math.max(40, Math.round(Number.isFinite(rawBpm) ? rawBpm : 120)));

  const explicitKey = extractExplicitKey(cleanPrompt);

  if (isShuffleOrRandomChordRequest(cleanPrompt, opts)) {
    const varied = buildVariedShuffleProgression({
      cleanPrompt,
      projectId: opts?.projectId,
      explicitKey,
      rerollKey: opts?.rerollKey,
      avoidKey: opts?.avoidKey,
      avoidChords: opts?.avoidChords,
      bars: effectiveBars,
      timeSignature: effectiveTimeSignature,
      genreName: genreHit?.genre ?? null,
    });
    return {
      success: true,
      usedDefaults: true,
      offlineFallback: true,
      parameters: {
        bpm,
        key: varied.key,
        style: varied.style,
        genre: genreHit?.genre ?? null,
        progression: varied.chords,
      },
      chords: varied.chords,
      genre: genreHit?.genre ?? null,
      effectiveBars,
      effectiveTimeSignature,
    };
  }

  let tonic = 'C';
  let mode: 'minor' | 'major' = genreHit?.defaultMode ?? 'minor';
  const keyMatch =
    cleanPrompt.match(/\b(?:in\s+)?([A-Ga-g][#b]?)\s*(major|minor|maj|min)\b/i) ??
    cleanPrompt.match(/\bin\s+([A-Ga-g][#b]?)(m)\b/);
  if (keyMatch) {
    const semitone = tryNotePc(keyMatch[1]);
    if (semitone !== undefined) tonic = CHROMATIC[semitone];
    mode = normalizeMode(keyMatch[2]) === 'major' ? 'major' : 'minor';
  } else if (/\b(dark|moody|sad|brooding|melancholic|heavy)\b/i.test(cleanPrompt)) {
    mode = 'minor';
  } else if (/\b(bright|happy|uplifting|sunny|warm|cheerful)\b/i.test(cleanPrompt)) {
    mode = 'major';
  }

  const progression = buildOfflineProgression(tonic, mode, effectiveBars, effectiveTimeSignature);
  return {
    success: true,
    usedDefaults: true,
    offlineFallback: true,
    parameters: {
      bpm,
      key: { tonic, mode },
      style: cleanPrompt,
      genre: genreHit?.genre ?? null,
      progression,
    },
    chords: progression,
    genre: genreHit?.genre ?? null,
    effectiveBars,
    effectiveTimeSignature,
  };
}

export async function generateContractPromptViaGateway(
  params: BrowserContractPromptParams,
  callGatewayJson: GatewayJsonCaller,
) {
  const prompt = typeof params?.prompt === 'string' ? params.prompt.trim() : '';
  if (!prompt) {
    return { success: false, error: 'Prompt is required' };
  }
  const cleanPrompt = normalizeAccidentals(prompt);
  const effectiveBars: 2 | 4 | 8 | 16 =
    params.bars === 2 || params.bars === 4 || params.bars === 8 || params.bars === 16 ? params.bars : 4;
  const mem = memoryFor(params.projectId);
  const effectiveTimeSignature = parseEffectiveMeter(cleanPrompt, params.timeSignature, params.meterAuthority);
  const parsedMeter = tryParseTimeSignature(effectiveTimeSignature);
  const beatsPerBar = parsedMeter?.slotsPerBar ?? parsedMeter?.num ?? 4;

  const explicitKey = extractExplicitKey(cleanPrompt);
  const isShuffle = isShuffleOrRandomChordRequest(cleanPrompt, params);
  const avoidChordsSig = collapseProgressionSignature(params.avoidChords, beatsPerBar);

  let suggestedKey: { tonic: string; mode: 'major' | 'minor' } | null = null;
  let userContent = `${prompt} (bars=${effectiveBars}, meter=${effectiveTimeSignature})`;
  let temperature = 0.3;

  if (isShuffle) {
    temperature = 0.95;
    const flavor = HARMONIC_FLAVORS[Math.floor(Math.random() * HARMONIC_FLAVORS.length)];
    const seed = Math.floor(Math.random() * 900000) + 100000;
    const avoidSummaries = [
      ...(avoidChordsSig ? [avoidChordsSig] : []),
      ...mem.recentGatewayContracts.slice(-4).map((r) => r.summary),
    ];
    const avoidClause =
      avoidSummaries.length > 0
        ? ` Do NOT repeat these progressions: [${Array.from(new Set(avoidSummaries)).join(' | ')}].`
        : '';

    if (!explicitKey && params.rerollKey !== false) {
      const avoidKeys = new Set<string>(mem.recentGatewayContracts.slice(-5).map((r) => r.keySig));
      if (params.avoidKey) avoidKeys.add(keySignatureOf(params.avoidKey));
      suggestedKey = pickRandomKeyAvoiding(avoidKeys);
      userContent =
        `${prompt} (bars=${effectiveBars}, meter=${effectiveTimeSignature}). ` +
        `Use key ${suggestedKey.tonic} ${suggestedKey.mode} and compose a fresh chord progression ` +
        `with ${flavor} (varietySeed=${seed}).${avoidClause}`;
    } else {
      const pinned = explicitKey ?? (params.avoidKey ? {
        tonic: params.avoidKey.tonic,
        mode: (normalizeMode(params.avoidKey.mode) === 'major' ? 'major' : 'minor') as 'major' | 'minor',
      } : null);
      const keyDirective = pinned ? ` in ${pinned.tonic} ${pinned.mode}` : '';
      userContent =
        `${prompt} (bars=${effectiveBars}, meter=${effectiveTimeSignature}). ` +
        `Compose a fresh, distinct chord progression${keyDirective} with ${flavor} (varietySeed=${seed}).${avoidClause}`;
    }
  } else if (!explicitKey) {
    temperature = 0.75;
    if (mem.recentGatewayContracts.length > 0) {
      const recentList = mem.recentGatewayContracts
        .slice(-3)
        .map((r) => r.summary)
        .join(' | ');
      userContent =
        `${prompt} (bars=${effectiveBars}, meter=${effectiveTimeSignature}). ` +
        `Choose a fitting key and progression distinct from recent scenes (${recentList}).`;
    }
  }

  const res = await callGatewayJson(
    '/v1/gemini/chat/completions',
    {
      model: GEMINI_MODELS.LIGHTWEIGHT,
      temperature,
      messages: [
        {
          role: 'system',
          content: buildContractSystemPrompt(),
        },
        {
          role: 'user',
          content: userContent,
        },
      ],
    },
    'POST',
  );
  if (!res.success) {
    if (res.errorCategory === 'no_token' && params.allowOfflineFallback === true) {
      return parseContractPromptOffline(prompt, params);
    }
    const refused = { no_token: 'SIGNED_OUT', auth: 'SIGNED_OUT', quota: 'LIMIT' } as const;
    return {
      success: false,
      error: res.error ?? 'The AI service had a problem, so nothing was made. Wait a moment, then try again.',
      refused: refused[res.errorCategory as keyof typeof refused],
    };
  }

  const rawData = res.data as {
    choices?: Array<{ message?: { content?: string } }>;
    text?: string;
  } | null;
  const rawText = rawData?.choices?.[0]?.message?.content ?? rawData?.text ?? '';
  const parsed = parseContractJsonObject(typeof rawText === 'string' ? rawText : '') ?? {};

  const bpm = validateBPM(parsed.bpm);
  let key =
    validateKey(parsed.key) ??
    suggestedKey ??
    explicitKey ??
    { tonic: 'C', mode: 'minor' };
  const genre = validateGenre(parsed.genre);
  const style =
    (typeof parsed.style === 'string' && parsed.style.trim() ? genreToStyle(parsed.style) : null) ??
    genreToStyle(genre) ??
    validateStyle(parsed.style);
  const rawChords = Array.isArray(parsed.chords)
    ? parsed.chords
        .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
        .map((c) => toCanonicalChordSymbol(c))
    : [];
  const usedDefaults = rawChords.length === 0;
  let progression = usedDefaults
    ? isShuffle
      ? buildVariedShuffleProgression({
          cleanPrompt,
          projectId: params.projectId,
          explicitKey: explicitKey ?? {
            tonic: key.tonic,
            mode: normalizeMode(key.mode) === 'major' ? 'major' : 'minor',
          },
          rerollKey: params.rerollKey,
          avoidKey: params.avoidKey,
          avoidChords: params.avoidChords,
          bars: effectiveBars,
          timeSignature: effectiveTimeSignature,
          genreName: genre,
        }).chords
      : buildOfflineProgression(
          key.tonic,
          normalizeMode(key.mode) === 'major' ? 'major' : 'minor',
          effectiveBars,
          effectiveTimeSignature,
        )
    : expandChordsToBeats(rawChords, effectiveBars, beatsPerBar);

  let progressionSig = collapseProgressionSignature(progression, beatsPerBar);
  if (
    isShuffle &&
    ((avoidChordsSig && progressionSig === avoidChordsSig) ||
      mem.recentGatewayContracts.some((r) => r.chordSig === progressionSig))
  ) {
    const fallbackVaried = buildVariedShuffleProgression({
      cleanPrompt,
      projectId: params.projectId,
      explicitKey,
      rerollKey: params.rerollKey,
      avoidKey: params.avoidKey,
      avoidChords: params.avoidChords,
      bars: effectiveBars,
      timeSignature: effectiveTimeSignature,
      genreName: genre,
    });
    key = validateKey(fallbackVaried.key) ?? key;
    progression = fallbackVaried.chords;
    progressionSig = collapseProgressionSignature(progression, beatsPerBar);
  }

  mem.recentGatewayContracts.push({
    keySig: keySignatureOf(key),
    chordSig: progressionSig,
    summary: `${key.tonic} ${key.mode}: ${progressionSig}`,
  });
  if (mem.recentGatewayContracts.length > 8) {
    mem.recentGatewayContracts.shift();
  }

  return {
    success: true,
    usedDefaults,
    parameters: { bpm, key, style, genre, progression },
    chords: progression,
    genre,
    effectiveBars,
    effectiveTimeSignature,
  };
}
