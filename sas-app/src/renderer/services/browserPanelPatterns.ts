import { expandStoredChordsToTiming, collapseChordTiming } from '../../main/services/chord-timing';
import { piOptionsFromToolUseRequest } from '../../main/services/gemini-3-shim';
import type { LLMToolUseRequest } from '../../shared/types/plugin-sdk.types';
import { clampSceneBars } from '../../shared/utils/bars-clamp';
import { parseTimeSignature, tryParseTimeSignature, type ParsedTimeSignature } from '../../shared/utils/time-signature';
import { chordSymbolToMidi } from './chord-to-pitches';
import type { BrowserSceneRecord } from './browserProjectPersistence';

// Web-only accompaniment when signed out. Uses the scene's actual beat grid
// and chord progression with varied musical archetypes so consecutive tracks
// and projects receive distinct, harmonically locked MIDI lines.
export function browserHarmony(scene?: BrowserSceneRecord) {
  const meter = tryParseTimeSignature(scene?.timeSignature) ?? parseTimeSignature('4/4');
  const bars = clampSceneBars(scene?.bars);
  const grid = scene?.chords ?? [];
  const fallback = (scene?.key?.tonic || 'C') + (scene?.key?.mode === 'minor' ? ':min' : ':maj');
  const chords: Array<{symbol: string; startQn: number; endQn: number}> = [];
  for (let i = 0; i < bars * meter.slotsPerBar; i++) {
    const index = grid.length === bars ? Math.floor(i / meter.slotsPerBar) : i;
    const symbol = grid.length ? grid[index % grid.length] || fallback : fallback;
    const previous = chords[chords.length - 1];
    if (previous?.symbol === symbol && i % meter.slotsPerBar !== 0) {
      previous.endQn = (i + 1) * meter.qnPerSlot;
    } else {
      chords.push({ symbol, startQn: i * meter.qnPerSlot, endQn: (i + 1) * meter.qnPerSlot });
    }
  }
  // Electron's pure conversion maps stored qualities to SDK chord symbols.
  const timing = chords.map(({symbol, startQn, endQn}) => {
    const [root, quality] = symbol.split(':');
    const [entry] = expandStoredChordsToTiming([{root, quality: quality ?? '', position: 0}]);
    return {symbol: entry.symbol, startQn, endQn};
  });
  return { chords, bars, meter, timing: collapseChordTiming(timing) };
}

function note(pitch: number, startBeat: number, durationBeats: number, velocity: number) {
  return { pitch, startBeat, durationBeats, velocity };
}

type BassToneKind = 'root' | 'octave' | 'fifth' | 'third' | 'seventh' | 'approach';

interface BassStepSpec {
  /** Offset in quarter-note beats from the segment's start (on 1/16 = 0.25 grid). */
  atQn: number;
  /** Maximum gate duration in quarter-note beats (clamped to next onset & segment end). */
  durQn: number;
  tone: BassToneKind;
  vel: number;
}

interface BassArchetype {
  id: string;
  match?: RegExp;
  steps: readonly BassStepSpec[];
  turnaroundSteps: readonly BassStepSpec[];
}

const BASS_ARCHETYPES: readonly BassArchetype[] = [
  {
    id: 'sub_anchor',
    match: /\b(sub|808|deep|minimal|sparse|warm)\b/i,
    steps: [
      { atQn: 0, durQn: 1.75, tone: 'root', vel: 112 },
      { atQn: 2.5, durQn: 0.75, tone: 'fifth', vel: 90 },
      { atQn: 3.5, durQn: 0.5, tone: 'approach', vel: 82 },
    ],
    turnaroundSteps: [
      { atQn: 0, durQn: 1.5, tone: 'root', vel: 112 },
      { atQn: 1.75, durQn: 0.5, tone: 'octave', vel: 92 },
      { atQn: 2.5, durQn: 0.5, tone: 'fifth', vel: 96 },
      { atQn: 3.25, durQn: 0.75, tone: 'approach', vel: 88 },
    ],
  },
  {
    id: 'octave_pump',
    match: /\b(octave|disco|synthwave|80s|outrun|italo|retro|boogie)\b/i,
    steps: [
      { atQn: 0, durQn: 0.5, tone: 'root', vel: 108 },
      { atQn: 0.5, durQn: 0.5, tone: 'octave', vel: 84 },
      { atQn: 1, durQn: 0.5, tone: 'root', vel: 98 },
      { atQn: 1.5, durQn: 0.5, tone: 'octave', vel: 82 },
      { atQn: 2, durQn: 0.5, tone: 'root', vel: 104 },
      { atQn: 2.5, durQn: 0.5, tone: 'octave', vel: 86 },
      { atQn: 3, durQn: 0.5, tone: 'fifth', vel: 96 },
      { atQn: 3.5, durQn: 0.5, tone: 'approach', vel: 88 },
    ],
    turnaroundSteps: [
      { atQn: 0, durQn: 0.5, tone: 'root', vel: 110 },
      { atQn: 0.5, durQn: 0.5, tone: 'octave', vel: 86 },
      { atQn: 1, durQn: 0.5, tone: 'fifth', vel: 96 },
      { atQn: 1.5, durQn: 0.5, tone: 'octave', vel: 88 },
      { atQn: 2, durQn: 0.5, tone: 'third', vel: 100 },
      { atQn: 2.5, durQn: 0.5, tone: 'fifth', vel: 94 },
      { atQn: 3, durQn: 0.5, tone: 'octave', vel: 102 },
      { atQn: 3.5, durQn: 0.5, tone: 'approach', vel: 92 },
    ],
  },
  {
    id: 'funk_syncopated',
    match: /\b(funk|funky|slap|syncopat|bouncy|groove|pop|hip[\s-]?hop)\b/i,
    steps: [
      { atQn: 0, durQn: 0.5, tone: 'root', vel: 112 },
      { atQn: 0.75, durQn: 0.25, tone: 'root', vel: 76 },
      { atQn: 1.5, durQn: 0.5, tone: 'octave', vel: 98 },
      { atQn: 2.5, durQn: 0.5, tone: 'fifth', vel: 94 },
      { atQn: 3.25, durQn: 0.25, tone: 'third', vel: 82 },
      { atQn: 3.5, durQn: 0.5, tone: 'approach', vel: 90 },
    ],
    turnaroundSteps: [
      { atQn: 0, durQn: 0.5, tone: 'root', vel: 114 },
      { atQn: 0.75, durQn: 0.25, tone: 'seventh', vel: 80 },
      { atQn: 1.25, durQn: 0.5, tone: 'octave', vel: 100 },
      { atQn: 2, durQn: 0.5, tone: 'fifth', vel: 96 },
      { atQn: 2.75, durQn: 0.5, tone: 'third', vel: 92 },
      { atQn: 3.5, durQn: 0.5, tone: 'approach', vel: 98 },
    ],
  },
  {
    id: 'rolling_8th',
    match: /\b(drive|driving|rolling|techno|rock|punk|metal|industrial|8th)\b/i,
    steps: [
      { atQn: 0, durQn: 0.5, tone: 'root', vel: 110 },
      { atQn: 0.5, durQn: 0.5, tone: 'root', vel: 84 },
      { atQn: 1, durQn: 0.5, tone: 'root', vel: 98 },
      { atQn: 1.5, durQn: 0.5, tone: 'fifth', vel: 86 },
      { atQn: 2, durQn: 0.5, tone: 'root', vel: 106 },
      { atQn: 2.5, durQn: 0.5, tone: 'root', vel: 84 },
      { atQn: 3, durQn: 0.5, tone: 'third', vel: 94 },
      { atQn: 3.5, durQn: 0.5, tone: 'approach', vel: 90 },
    ],
    turnaroundSteps: [
      { atQn: 0, durQn: 0.5, tone: 'root', vel: 112 },
      { atQn: 0.5, durQn: 0.5, tone: 'root', vel: 86 },
      { atQn: 1, durQn: 0.5, tone: 'third', vel: 96 },
      { atQn: 1.5, durQn: 0.5, tone: 'fifth', vel: 94 },
      { atQn: 2, durQn: 0.5, tone: 'octave', vel: 104 },
      { atQn: 2.5, durQn: 0.5, tone: 'seventh', vel: 90 },
      { atQn: 3, durQn: 0.5, tone: 'fifth', vel: 98 },
      { atQn: 3.5, durQn: 0.5, tone: 'approach', vel: 96 },
    ],
  },
  {
    id: 'halftime_reese',
    match: /\b(reese|dnb|drum|jungle|dubstep|halftime|dark|neuro|growl)\b/i,
    steps: [
      { atQn: 0, durQn: 2.25, tone: 'root', vel: 114 },
      { atQn: 2.5, durQn: 0.75, tone: 'octave', vel: 96 },
      { atQn: 3.5, durQn: 0.5, tone: 'approach', vel: 88 },
    ],
    turnaroundSteps: [
      { atQn: 0, durQn: 1.75, tone: 'root', vel: 114 },
      { atQn: 2, durQn: 0.75, tone: 'fifth', vel: 98 },
      { atQn: 3, durQn: 0.5, tone: 'third', vel: 94 },
      { atQn: 3.5, durQn: 0.5, tone: 'approach', vel: 100 },
    ],
  },
  {
    id: 'offbeat_house',
    match: /\b(house|club|offbeat|trance|psy|edm|progressive)\b/i,
    steps: [
      { atQn: 0, durQn: 0.25, tone: 'root', vel: 104 },
      { atQn: 0.5, durQn: 0.5, tone: 'octave', vel: 98 },
      { atQn: 1.5, durQn: 0.5, tone: 'root', vel: 96 },
      { atQn: 2.5, durQn: 0.5, tone: 'fifth', vel: 98 },
      { atQn: 3.5, durQn: 0.5, tone: 'approach', vel: 92 },
    ],
    turnaroundSteps: [
      { atQn: 0.5, durQn: 0.5, tone: 'octave', vel: 100 },
      { atQn: 1.5, durQn: 0.5, tone: 'fifth', vel: 96 },
      { atQn: 2.25, durQn: 0.5, tone: 'third', vel: 92 },
      { atQn: 3, durQn: 0.5, tone: 'root', vel: 104 },
      { atQn: 3.5, durQn: 0.5, tone: 'approach', vel: 96 },
    ],
  },
  {
    id: 'acid_16th',
    match: /\b(acid|303|squelch|arp|16th|pluck)\b/i,
    steps: [
      { atQn: 0, durQn: 0.25, tone: 'root', vel: 112 },
      { atQn: 0.5, durQn: 0.25, tone: 'octave', vel: 94 },
      { atQn: 0.75, durQn: 0.25, tone: 'root', vel: 78 },
      { atQn: 1.25, durQn: 0.5, tone: 'fifth', vel: 102 },
      { atQn: 2, durQn: 0.25, tone: 'root', vel: 108 },
      { atQn: 2.5, durQn: 0.25, tone: 'third', vel: 90 },
      { atQn: 3, durQn: 0.5, tone: 'octave', vel: 104 },
      { atQn: 3.75, durQn: 0.25, tone: 'approach', vel: 88 },
    ],
    turnaroundSteps: [
      { atQn: 0, durQn: 0.25, tone: 'root', vel: 114 },
      { atQn: 0.25, durQn: 0.25, tone: 'octave', vel: 92 },
      { atQn: 0.75, durQn: 0.5, tone: 'seventh', vel: 100 },
      { atQn: 1.5, durQn: 0.25, tone: 'fifth', vel: 96 },
      { atQn: 2, durQn: 0.5, tone: 'third', vel: 104 },
      { atQn: 2.75, durQn: 0.25, tone: 'octave', vel: 98 },
      { atQn: 3.25, durQn: 0.25, tone: 'fifth', vel: 92 },
      { atQn: 3.5, durQn: 0.5, tone: 'approach', vel: 102 },
    ],
  },
  {
    id: 'walking_groove',
    match: /\b(walk|walking|jazz|soul|lofi|lo-fi|r&b|rnb|blues|bossa)\b/i,
    steps: [
      { atQn: 0, durQn: 1, tone: 'root', vel: 104 },
      { atQn: 1, durQn: 1, tone: 'third', vel: 88 },
      { atQn: 2, durQn: 1, tone: 'fifth', vel: 96 },
      { atQn: 3, durQn: 1, tone: 'approach', vel: 90 },
    ],
    turnaroundSteps: [
      { atQn: 0, durQn: 1, tone: 'root', vel: 106 },
      { atQn: 1, durQn: 0.75, tone: 'fifth', vel: 90 },
      { atQn: 1.75, durQn: 1.25, tone: 'seventh', vel: 94 },
      { atQn: 3, durQn: 0.5, tone: 'third', vel: 88 },
      { atQn: 3.5, durQn: 0.5, tone: 'approach', vel: 96 },
    ],
  },
];

const LEAD_CONTOURS: ReadonlyArray<readonly number[]> = [
  [0, 1, 2, 1],
  [2, 1, 0, 2, 1, 3],
  [0, 2, 1, 2, 3, 1],
  [1, 2, 0, 1, 2, 0],
];

let lastBassArchetypeId = '';
let lastLeadContourIdx = -1;

function foldBassRegister(pitch: number, highCeiling = 55): number {
  let p = pitch;
  while (p < 28) p += 12;
  while (p > highCeiling) p -= 12;
  if (p < 28) p = 28;
  return p;
}

function resolveBassTonePitch(
  tone: BassToneKind,
  pitches: readonly number[],
  nextRoot: number,
  approachDirection: number,
): number {
  const root = foldBassRegister(pitches[0] ?? 36, 46);
  if (tone === 'root') return root;
  if (tone === 'octave') return foldBassRegister(root + 12, 55);
  if (tone === 'third') return foldBassRegister(pitches[1] ?? root + 3, 52);
  if (tone === 'fifth') return foldBassRegister(pitches[2] ?? root + 7, 52);
  if (tone === 'seventh') return foldBassRegister(pitches[3] ?? pitches[2] ?? root + 10, 54);
  // 'approach': voice-lead smoothly into next segment's root
  if (nextRoot !== root) {
    const step = approachDirection % 2 === 0 ? -1 : 2;
    return foldBassRegister(nextRoot + step, 52);
  }
  return foldBassRegister(pitches[2] ?? root + 7, 52);
}

function pickBassArchetype(userReq: string): BassArchetype {
  const matched = BASS_ARCHETYPES.filter((a) => a.match?.test(userReq));
  const candidates = matched.length > 0 ? matched : BASS_ARCHETYPES;
  const fresh = candidates.filter((a) => a.id !== lastBassArchetypeId);
  const pool = fresh.length > 0 ? fresh : candidates;
  const picked = pool[Math.floor(Math.random() * pool.length)];
  lastBassArchetypeId = picked.id;
  return picked;
}

function composeBrowserBassNotes(
  chords: ReadonlyArray<{ symbol: string; startQn: number; endQn: number }>,
  meter: ParsedTimeSignature,
  userReq: string,
): Array<ReturnType<typeof note>> {
  const archetype = pickBassArchetype(userReq);
  const approachVariant = Math.floor(Math.random() * 2);
  const notes: Array<ReturnType<typeof note>> = [];
  const barQn = meter.quarterNotesPerBar;

  for (let segIdx = 0; segIdx < chords.length; segIdx++) {
    const { symbol, startQn, endQn } = chords[segIdx];
    const spanQn = endQn - startQn;
    if (spanQn <= 0) continue;

    const pitches = chordSymbolToMidi(symbol, 2);
    const nextSymbol = chords[(segIdx + 1) % chords.length]?.symbol ?? symbol;
    const nextRoot = foldBassRegister(chordSymbolToMidi(nextSymbol, 2)[0] ?? 36, 46);
    const isTurnaround = segIdx === chords.length - 1 || (segIdx + 1) % 4 === 0;
    const template = isTurnaround ? archetype.turnaroundSteps : archetype.steps;

    // Tile across multi-bar segments or trim cleanly for shorter meters/sub-bar chords
    const cycleQn = barQn > 0 ? barQn : 4;
    const passes = Math.max(1, Math.ceil(spanQn / 4));
    const segSteps: Array<{ absAt: number; maxDur: number; tone: BassToneKind; vel: number }> = [];

    for (let pass = 0; pass < passes; pass++) {
      const baseOffset = pass * Math.min(4, cycleQn);
      for (const s of template) {
        const relAt = baseOffset + s.atQn;
        if (relAt >= spanQn - 1e-6) continue;
        segSteps.push({
          absAt: startQn + relAt,
          maxDur: s.durQn,
          tone: s.tone,
          vel: s.vel,
        });
      }
    }

    for (let i = 0; i < segSteps.length; i++) {
      const cur = segSteps[i];
      const nextAt = i + 1 < segSteps.length ? segSteps[i + 1].absAt : endQn;
      const maxAllowed = Math.min(cur.maxDur, nextAt - cur.absAt, endQn - cur.absAt);
      if (maxAllowed < 0.125) continue;
      const pitch = resolveBassTonePitch(cur.tone, pitches, nextRoot, approachVariant + segIdx);
      notes.push(note(pitch, cur.absAt, maxAllowed, cur.vel));
    }
  }

  return notes;
}

export function browserPattern(pluginId: string, prompt: string, scene?: BrowserSceneRecord) {
  const { chords, bars, meter } = browserHarmony(scene);
  const notes: ReturnType<typeof note>[] = [];
  if (pluginId.includes('drum')) {
    const request = prompt.match(/user request:\s*"([^"]*)"/i)?.[1] ?? prompt;
    const role = /\b(snare|clap)\b/i.test(request) ? 'snare'
      : /\b(hats?|cymbals?)\b/i.test(request) ? 'hat' : 'kick';
    const pitch = { kick: 36, snare: 38, hat: 42 }[role];
    for (let bar = 0; bar < bars; bar++) {
      for (let i = 0; i < meter.slotsPerBar * 2; i++) {
        if (role === 'kick' && i % 4 !== 0) continue;
        if (role === 'snare' && i % 4 !== (meter.slotsPerBar > 1 ? 2 : 0)) continue;
        notes.push(note(pitch, bar * meter.quarterNotesPerBar + i * meter.qnPerSlot / 2,
          meter.qnPerSlot / 4, role === 'hat' ? (i % 2 ? 62 : 82) : 106));
      }
    }
    return { role, notes };
  }
  const userReq = prompt.match(/user request:\s*"([^"]*)"/i)?.[1] ?? prompt;
  const bass = pluginId.includes('bass') || /\b(bass|bassline|303|acid|reese|sub|808|moog)\b/i.test(userReq);
  if (bass) {
    return {
      role: 'bass',
      category: 'keys',
      notes: composeBrowserBassNotes(chords, meter, userReq),
    };
  }
  const highBellOrMallet = /\b(marimba|vibraphone|xylophone|kalimba|mallet|bell|chime|glock)\b/i.test(userReq);
  const flute = pluginId.includes('instrument') && /\bflute\b/i.test(prompt);
  const leadContour = flute
    ? [2, 1, 0, 1]
    : (() => {
        const nextIdx = (lastLeadContourIdx + 1 + Math.floor(Math.random() * (LEAD_CONTOURS.length - 1))) % LEAD_CONTOURS.length;
        lastLeadContourIdx = nextIdx;
        return LEAD_CONTOURS[nextIdx];
      })();
  for (const {symbol, startQn, endQn} of chords) {
    const pitches = chordSymbolToMidi(symbol, highBellOrMallet ? 5 : 4);
    const step = meter.qnPerSlot * (flute ? 1 : 0.5);
    for (let i = 0; startQn + i * step < endQn; i++) {
      const at = startQn + i * step;
      const pitch = pitches[leadContour[i % leadContour.length] % pitches.length];
      notes.push(note(pitch, at, Math.min(endQn - at, step * (flute ? 0.92 : 0.73)), i % 2 ? 75 : 94));
    }
  }
  return { role: 'lead', category: flute ? 'flute' : 'keys', notes };
}

/** Without an account: a fill over the last bar with a sound of the groove, or null when `system` asks for no fill. */
export function browserFill(system: string, user: string, scene?: BrowserSceneRecord) {
  const roles = system.match(/role MUST be one of: ([^.\n]+)\./)?.[1].split(', ').filter((role) => role !== '(none)') ?? [];
  if (roles.length === 0) return null;
  const { bars, meter } = browserHarmony(scene);
  // Each further fill takes another sound, and another rhythm once every sound has had a turn.
  const before = user.split('Fills already generated')[1]?.match(/^- /gm)?.length ?? 0;
  const [name, steps] = ([['Run', [0, 4, 6, 8, 10, 12, 13, 14]], ['Push', [6, 9, 12, 14]], ['Roll', [8, 9, 10, 11, 12, 13, 14]]] as const)[before % 3];
  const step = meter.quarterNotesPerBar / 16;
  const start = (bars - 1) * meter.quarterNotesPerBar;
  return { name, lengthBars: 1, parts: [{
    role: roles[before % roles.length], notes: steps.map((at) => note(60, start + at * step, Math.min(0.2, step), 58 + at * 4)),
  }] };
}

// Electron consumes the SDK-only thinkingLevel extension through pi-ai.
// The browser talks to the same gateway using the native Gemini wire format.
export function browserToolBody(request: LLMToolUseRequest) {
  const { model, generationConfig, ...rest } = request;
  const { thinking, temperature, maxTokens } = piOptionsFromToolUseRequest(request);
  const body = {
    ...rest,
    ...(generationConfig ? { generationConfig: {
      temperature,
      maxOutputTokens: maxTokens,
      ...(thinking?.level ? { thinkingConfig: { thinkingLevel: thinking.level } } : {}),
    } } : {}),
  };
  return { model, body };
}

interface ToolRequest {
  tools?: Array<{functionDeclarations?: Array<{name: string; description?: string}>}>;
}

// Preserve the SDK tool shapes so its own meter, voice allocation, validation
// and MIDI writers run in Web Studio just as they do for model replies.
export function browserToolPattern(request: ToolRequest, scene?: BrowserSceneRecord) {
  const declaration = request?.tools?.[0]?.functionDeclarations?.[0];
  const name = declaration?.name;
  const { chords } = browserHarmony(scene);
  const count = Number(declaration?.description?.match(/\d+/)?.[0]);
  let args: unknown;
  if (name === 'submit_arp') {
    args = { steps: [0, 1, 2, 1, 0, 2, 1, 2].map((tone, i) => ({
      tone, octave: i === 4 ? 1 : 0, rest: false, velocity: i % 2 ? 70 : 88,
    })) };
  } else if (name === 'submit_pads') {
    const size = Math.min(2048, count || chords.length);
    args = { slots: Array.from({length: size}, (_, slotIndex) => ({
      slotIndex, pitches: chordSymbolToMidi(chords[Math.floor(slotIndex * chords.length / size)].symbol),
    })) };
  } else if (name === 'submit_ensemble') {
    args = { voices: Array.from({length: Math.min(12, count || 4)}, (_, voiceIndex) => ({
      voiceIndex,
      notes: chords.map(({symbol, startQn, endQn}) => {
        const chord = chordSymbolToMidi(symbol, 4 - Math.floor(voiceIndex / 3));
        const pitch = chord[(2 - voiceIndex % 3) % chord.length];
        return note(pitch, startQn, (endQn - startQn) * 0.94, 78 - voiceIndex * 2);
      }),
    })) };
  }
  return {
    candidates: args ? [{ content: { role: 'model', parts: [{ functionCall: { name, args } }] } }] : [],
    usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 },
  };
}
