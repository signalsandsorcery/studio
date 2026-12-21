export interface BrowserContractPromptParams {
  prompt: string;
  bars?: 2 | 4 | 8 | 16;
  sceneId?: string;
  barsAuthority?: 'prompt' | 'caller';
  meterAuthority?: 'prompt' | 'caller';
  timeSignature?: string;
  /** When true and gateway returns `errorCategory: 'no_token'`, return a deterministic local parse. */
  allowOfflineFallback?: boolean;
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
const NOTE_TO_SEMITONE: Record<string, number> = {
  c: 0, 'c#': 1, db: 1, d: 2, 'd#': 3, eb: 3, e: 4, f: 5,
  'f#': 6, gb: 6, g: 7, 'g#': 8, ab: 8, a: 9, 'a#': 10, bb: 10, b: 11,
};

function noteAt(root: number, offset: number): string {
  return CHROMATIC[(root + offset + 12) % 12];
}

/**
 * Normalizes shorthand chord symbols (e.g. "Cm", "G7", "Bbm", "F") into
 * canonical `root:quality` format ("C:min", "G:7", "Bb:min", "F:maj") expected
 * by `scene-chord.ts`.
 */
export function toCanonicalChordSymbol(symbol: string): string {
  const trimmed = typeof symbol === 'string' ? symbol.trim() : '';
  if (!trimmed) return 'C:maj';
  const match = trimmed.match(/^([A-Ga-g])([#b]?)(?::)?(.*)$/);
  if (!match) return trimmed;

  const rawRoot = `${match[1].toUpperCase()}${match[2] ? match[2].toLowerCase() : ''}`;
  const qualRaw = match[3].trim();
  if (!qualRaw) return `${rawRoot}:maj`;

  const q = qualRaw.toLowerCase();
  if (q === 'm' || q === 'min') return `${rawRoot}:min`;
  if (q === 'm7' || q === 'min7') return `${rawRoot}:min7`;
  if (q === 'maj') return `${rawRoot}:maj`;
  if (q === 'maj7') return `${rawRoot}:maj7`;
  if (q === '7' || q === 'dom7') return `${rawRoot}:7`;
  if (q === 'dim' || q === 'dim7' || q === 'aug' || q === 'sus2' || q === 'sus4') {
    return `${rawRoot}:${q}`;
  }
  return `${rawRoot}:${qualRaw}`;
}

function buildOfflineProgression(
  tonic: string,
  mode: 'minor' | 'major',
  bars: 2 | 4 | 8 | 16,
  timeSignature = '4/4',
): string[] {
  const root = NOTE_TO_SEMITONE[tonic.toLowerCase()] ?? 0;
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
  const beatsMatch = timeSignature.match(/^(\d+)\//);
  const beatsPerBar = beatsMatch ? Math.max(1, Math.min(16, Number(beatsMatch[1]))) : 4;
  const out: string[] = [];
  for (let bar = 0; bar < bars; bar++) {
    const chord = cycle[bar % cycle.length];
    for (let beat = 0; beat < beatsPerBar; beat++) {
      out.push(chord);
    }
  }
  return out;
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
  const validCaller =
    typeof callerMeter === 'string' && /^\d+\/\d+$/.test(callerMeter) ? callerMeter : '4/4';
  if (authority === 'caller') return validCaller;
  const m = prompt.match(/\b(\d+\/\d+)\b/);
  if (m) return m[1];
  if (/\bwaltz\b/i.test(prompt)) return '3/4';
  return validCaller;
}

/**
 * Deterministic local parser used only when signed-out callers explicitly opt in
 * (`allowOfflineFallback: true`). Always sets `usedDefaults: true` and `offlineFallback: true`.
 */
export function parseContractPromptOffline(
  prompt: string,
  opts?: Pick<BrowserContractPromptParams, 'bars' | 'barsAuthority' | 'timeSignature' | 'meterAuthority'>,
) {
  const cleanPrompt = prompt.trim();
  const effectiveBars = parseEffectiveBars(cleanPrompt, opts?.bars, opts?.barsAuthority);
  const effectiveTimeSignature = parseEffectiveMeter(cleanPrompt, opts?.timeSignature, opts?.meterAuthority);

  const genreHit = KNOWN_GENRES.find((g) => g.pattern.test(cleanPrompt));
  const bpmMatch =
    cleanPrompt.match(/\b(\d{1,4})\s*bpm\b/i) ??
    cleanPrompt.match(/\b(?:bpm|tempo)\s*[:=]?\s*(\d{1,4})\b/i);
  const rawBpm = bpmMatch ? Number(bpmMatch[1]) : (genreHit?.defaultBpm ?? 120);
  const bpm = Math.min(240, Math.max(40, Math.round(Number.isFinite(rawBpm) ? rawBpm : 120)));

  let tonic = 'C';
  let mode: 'minor' | 'major' = genreHit?.defaultMode ?? 'minor';
  const keyMatch =
    cleanPrompt.match(/\b(?:in\s+)?([A-Ga-g][#b]?)\s*(major|minor|maj|min)\b/i) ??
    cleanPrompt.match(/\bin\s+([A-Ga-g][#b]?)(m)\b/);
  if (keyMatch) {
    const semitone = NOTE_TO_SEMITONE[keyMatch[1].toLowerCase()];
    if (semitone !== undefined) tonic = CHROMATIC[semitone];
    mode = /^maj/i.test(keyMatch[2]) ? 'major' : 'minor';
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
  const effectiveBars: 2 | 4 | 8 | 16 =
    params.bars === 2 || params.bars === 4 || params.bars === 8 || params.bars === 16 ? params.bars : 4;
  const effectiveTimeSignature =
    typeof params.timeSignature === 'string' && /^\d+\/\d+$/.test(params.timeSignature)
      ? params.timeSignature
      : '4/4';

  const beatsMatch = effectiveTimeSignature.match(/^(\d+)\//);
  const beatsPerBar = beatsMatch ? Math.max(1, Math.min(16, Number(beatsMatch[1]))) : 4;
  const totalBeats = effectiveBars * beatsPerBar;

  const res = await callGatewayJson(
    '/v1/gemini/chat/completions',
    {
      model: 'gemini-2.5-flash',
      temperature: 0.3,
      messages: [
        {
          role: 'system',
          content:
            'Extract musical contract JSON with keys: bpm (integer 40-240), key ({tonic, mode}), style (string), genre (string|null), chords (string[] of length bars, one chord per bar, canonical root:quality format like A:min7, D:min7, E:7). Respond with JSON only.',
        },
        {
          role: 'user',
          content: `${prompt} (bars=${effectiveBars}, meter=${effectiveTimeSignature})`,
        },
      ],
    },
    'POST',
  );
  if (!res.success) {
    if (res.errorCategory === 'no_token' && params.allowOfflineFallback === true) {
      return parseContractPromptOffline(prompt, params);
    }
    return { success: false, error: res.error ?? 'Gateway request failed' };
  }

  const rawData = res.data as {
    choices?: Array<{ message?: { content?: string } }>;
    text?: string;
  } | null;
  const rawText = rawData?.choices?.[0]?.message?.content ?? rawData?.text ?? '';
  let parsed: Record<string, unknown> = {};
  if (typeof rawText === 'string' && rawText.trim()) {
    const cleaned = rawText.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
    try {
      parsed = JSON.parse(cleaned) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
  }

  const rawBpm = typeof parsed.bpm === 'number' && Number.isFinite(parsed.bpm) ? Math.round(parsed.bpm) : 120;
  const bpm = Math.min(240, Math.max(40, rawBpm));
  const rawKey = (parsed.key && typeof parsed.key === 'object' ? parsed.key : {}) as {
    tonic?: unknown;
    mode?: unknown;
  };
  const key = {
    tonic: typeof rawKey.tonic === 'string' && rawKey.tonic.trim() ? rawKey.tonic.trim() : 'C',
    mode: typeof rawKey.mode === 'string' && rawKey.mode.trim() ? rawKey.mode.trim() : 'minor',
  };
  const style = typeof parsed.style === 'string' && parsed.style.trim() ? parsed.style.trim() : prompt;
  const genre = typeof parsed.genre === 'string' && parsed.genre.trim() ? parsed.genre.trim() : null;
  const rawChords = Array.isArray(parsed.chords)
    ? parsed.chords
        .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
        .map((c) => toCanonicalChordSymbol(c))
    : [];
  const usedDefaults = rawChords.length === 0;
  let progression: string[];
  if (usedDefaults) {
    const mode = /^maj/i.test(key.mode) ? 'major' : 'minor';
    progression = buildOfflineProgression(key.tonic, mode, effectiveBars, effectiveTimeSignature);
  } else if (rawChords.length === totalBeats) {
    progression = rawChords;
  } else if (rawChords.length === effectiveBars) {
    // Expand 1 chord per bar -> beatsPerBar beats per bar so every bar is filled.
    progression = [];
    for (const chord of rawChords) {
      for (let b = 0; b < beatsPerBar; b++) progression.push(chord);
    }
  } else {
    // Tile shorter/longer progressions cleanly to exact totalBeats (no '-' empty bars).
    progression = Array.from({ length: totalBeats }, (_, i) => rawChords[i % rawChords.length]);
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
