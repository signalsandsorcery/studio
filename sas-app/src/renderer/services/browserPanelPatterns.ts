import { expandStoredChordsToTiming, collapseChordTiming } from '../../main/services/chord-timing';
import { piOptionsFromToolUseRequest } from '../../main/services/gemini-3-shim';
import type { LLMToolUseRequest } from '../../shared/types/plugin-sdk.types';
import { clampSceneBars } from '../../shared/utils/bars-clamp';
import { parseTimeSignature, tryParseTimeSignature, type ParsedTimeSignature } from '../../shared/utils/time-signature';
import { chordSymbolToMidi } from './chord-to-pitches';
import type { BrowserSceneRecord } from './browserProjectPersistence';

// Web-only accompaniment when signed out. Uses the scene's actual beat grid
// and chord progression with varied musical archetypes and per-take rhythmic /
// melodic mutations so pressing Create again ALWAYS regenerates fresh MIDI.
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

type NoteEvent = ReturnType<typeof note>;
type BassToneKind = 'root' | 'octave' | 'fifth' | 'third' | 'seventh' | 'approach';

interface BassStepSpec {
  atQn: number;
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
    match: /\b(sub|808|deep|minimal|sparse|warm|dubstep|halftime)\b/i,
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
    match: /\b(octave|disco|synthwave|80s|outrun|italo|retro|boogie|house|techno)\b/i,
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
    match: /\b(funk|funky|slap|syncopat|bouncy|groove|pop|hip[\s-]?hop|punchy)\b/i,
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
    match: /\b(drive|driving|rolling|techno|rock|punk|metal|industrial|8th|punchy)\b/i,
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
    match: /\b(reese|dnb|drum|jungle|dubstep|halftime|dark|neuro|growl|sub|deep)\b/i,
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
    match: /\b(house|club|offbeat|trance|psy|edm|progressive|techno|disco)\b/i,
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
    match: /\b(acid|303|squelch|arp|16th|pluck|techno|psy|trance)\b/i,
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
    match: /\b(walk|walking|jazz|soul|lofi|lo-fi|r&b|rnb|blues|bossa|warm|funk)\b/i,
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

let patternTakeCounter = 0;
let lastBassArchetypeId = '';
const recentMidiSignatures: string[] = [];

function midiSignatureOf(notes: readonly NoteEvent[]): string {
  return notes.map((n) => `${n.pitch}@${n.startBeat.toFixed(2)}:${n.durationBeats.toFixed(2)}`).join(',');
}

function recordMidiSignature(sig: string): void {
  if (!sig) return;
  recentMidiSignatures.push(sig);
  if (recentMidiSignatures.length > 24) recentMidiSignatures.shift();
}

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
  if (nextRoot !== root) {
    const offsets = [-1, 2, -2, 1];
    return foldBassRegister(nextRoot + offsets[Math.abs(approachDirection) % offsets.length], 52);
  }
  return foldBassRegister(pitches[2] ?? root + 7, 52);
}

/**
 * Applies one of 6 musical groove mutations so even repeated Create presses on
 * a single narrow style prompt produce fresh rhythmic phrasing and tone movement.
 */
function mutateBassSteps(
  base: readonly BassStepSpec[],
  variant: number,
  segIdx: number,
): BassStepSpec[] {
  const v = ((variant % 6) + 6) % 6;
  if (v === 0) return base.map((s) => ({ ...s }));
  if (v === 1) {
    // Syncopated 16th pickup + octave emphasis on odd segments
    const out = base.map((s, idx) => ({
      ...s,
      tone: idx === 1 && s.tone === 'root' ? ('octave' as const) : s.tone,
      durQn: Math.max(0.25, s.durQn * 0.85),
    }));
    if (!out.some((s) => Math.abs(s.atQn - 1.75) < 0.05)) {
      out.push({ atQn: 1.75, durQn: 0.25, tone: segIdx % 2 === 0 ? 'fifth' : 'octave', vel: 86 });
    }
    return out.sort((a, b) => a.atQn - b.atQn);
  }
  if (v === 2) {
    // Breathing mid-bar pocket (drop/shift beat-1..1.5 busy hit, add 2.75 answer)
    const filtered = base.filter((s, idx) => !(idx > 0 && s.atQn >= 0.9 && s.atQn <= 1.3 && base.length >= 5));
    if (!filtered.some((s) => Math.abs(s.atQn - 2.75) < 0.05)) {
      filtered.push({ atQn: 2.75, durQn: 0.5, tone: segIdx % 2 ? 'third' : 'seventh', vel: 92 });
    }
    return filtered.sort((a, b) => a.atQn - b.atQn);
  }
  if (v === 3) {
    // Double-hit downbeat punch + 3.25 anticipatory walk
    const out = base.filter((s) => Math.abs(s.atQn - 0.25) > 0.05 && Math.abs(s.atQn - 3.25) > 0.05);
    out.push({ atQn: 0.25, durQn: 0.25, tone: 'root', vel: 82 });
    out.push({ atQn: 3.25, durQn: 0.25, tone: 'fifth', vel: 90 });
    return out.sort((a, b) => a.atQn - b.atQn);
  }
  if (v === 4) {
    // 2-bar call-and-response: even bars spacious, odd bars active octave/fifth movement
    if (segIdx % 2 === 0) {
      return [
        { atQn: 0, durQn: 1.5, tone: 'root', vel: 112 },
        { atQn: 2, durQn: 0.75, tone: 'fifth', vel: 92 },
        { atQn: 3.5, durQn: 0.5, tone: 'approach', vel: 86 },
      ];
    }
    return [
      { atQn: 0, durQn: 0.5, tone: 'root', vel: 108 },
      { atQn: 0.75, durQn: 0.5, tone: 'octave', vel: 96 },
      { atQn: 1.5, durQn: 0.5, tone: 'third', vel: 90 },
      { atQn: 2.25, durQn: 0.5, tone: 'fifth', vel: 94 },
      { atQn: 3, durQn: 0.5, tone: 'octave', vel: 100 },
      { atQn: 3.5, durQn: 0.5, tone: 'approach', vel: 92 },
    ];
  }
  // v === 5: Offbeat push + harmonic color swap (fifth <-> third/octave)
  return base
    .map((s, idx) => ({
      ...s,
      atQn: idx > 0 && idx < base.length - 1 && s.atQn % 1 === 0 ? s.atQn - 0.25 : s.atQn,
      tone:
        s.tone === 'fifth'
          ? ('octave' as const)
          : s.tone === 'third'
            ? ('fifth' as const)
            : s.tone,
    }))
    .filter((s) => s.atQn >= 0)
    .sort((a, b) => a.atQn - b.atQn);
}

function buildSingleBassCandidate(
  chords: ReadonlyArray<{ symbol: string; startQn: number; endQn: number }>,
  meter: ParsedTimeSignature,
  archetype: BassArchetype,
  mutationVariant: number,
  approachVariant: number,
): NoteEvent[] {
  const notes: NoteEvent[] = [];
  const barQn = meter.quarterNotesPerBar;

  for (let segIdx = 0; segIdx < chords.length; segIdx++) {
    const { symbol, startQn, endQn } = chords[segIdx];
    const spanQn = endQn - startQn;
    if (spanQn <= 0) continue;

    const pitches = chordSymbolToMidi(symbol, 2);
    const nextSymbol = chords[(segIdx + 1) % chords.length]?.symbol ?? symbol;
    const nextRoot = foldBassRegister(chordSymbolToMidi(nextSymbol, 2)[0] ?? 36, 46);
    const isTurnaround = segIdx === chords.length - 1 || (segIdx + 1) % 4 === 0;
    const rawTemplate = isTurnaround ? archetype.turnaroundSteps : archetype.steps;
    const template = mutateBassSteps(rawTemplate, mutationVariant, segIdx);

    const cycleQn = barQn > 0 ? barQn : 4;
    const passes = Math.max(1, Math.ceil(spanQn / 4));
    const segSteps: Array<{ absAt: number; maxDur: number; tone: BassToneKind; vel: number }> = [];

    for (let pass = 0; pass < passes; pass++) {
      const baseOffset = pass * Math.min(4, cycleQn);
      for (const s of template) {
        const relAt = Math.round((baseOffset + s.atQn) * 4) / 4;
        if (relAt >= spanQn - 1e-6) continue;
        if (segSteps.length > 0 && Math.abs(segSteps[segSteps.length - 1].absAt - (startQn + relAt)) < 1e-4) {
          continue;
        }
        segSteps.push({
          absAt: startQn + relAt,
          maxDur: Math.max(0.25, Math.round(s.durQn * 4) / 4),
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

function composeBrowserBassNotes(
  chords: ReadonlyArray<{ symbol: string; startQn: number; endQn: number }>,
  meter: ParsedTimeSignature,
  userReq: string,
  previousSig?: string,
): NoteEvent[] {
  const matched = BASS_ARCHETYPES.filter((a) => a.match?.test(userReq));
  const candidates = matched.length > 0 ? matched : BASS_ARCHETYPES;

  let chosen: NoteEvent[] = [];
  let chosenArchetypeId = candidates[0].id;
  const baseSeed = ++patternTakeCounter;

  for (let attempt = 0; attempt < 16; attempt++) {
    const stepSeed = baseSeed + attempt;
    const freshPool = candidates.filter((a) => a.id !== lastBassArchetypeId);
    const pool = freshPool.length > 0 ? freshPool : candidates;
    const archetype = pool[stepSeed % pool.length];
    const mutationVariant = (stepSeed + Math.floor(attempt / pool.length)) % 6;
    const approachVariant = stepSeed;
    const candidateNotes = buildSingleBassCandidate(
      chords,
      meter,
      archetype,
      mutationVariant,
      approachVariant,
    );
    const sig = midiSignatureOf(candidateNotes);
    if (candidateNotes.length > 0 && sig !== previousSig) {
      chosen = candidateNotes;
      chosenArchetypeId = archetype.id;
      if (!recentMidiSignatures.includes(sig)) {
        recordMidiSignature(sig);
        lastBassArchetypeId = chosenArchetypeId;
        return chosen;
      }
    } else if (chosen.length === 0) {
      chosen = candidateNotes;
      chosenArchetypeId = archetype.id;
    }
  }

  lastBassArchetypeId = chosenArchetypeId;
  recordMidiSignature(midiSignatureOf(chosen));
  return chosen;
}

type SynthIdiom = 'pad' | 'stab' | 'arp' | 'pluck' | 'techno_riff' | 'lead';

function detectSynthRoleAndIdiom(userReq: string): { role: string; idiom: SynthIdiom } {
  if (/\b(pad|pads|ambient|lush|atmosphere|strings|choir|drone|swell)\b/i.test(userReq)) {
    return { role: 'pads', idiom: 'pad' };
  }
  if (/\b(arp|arpeggio|sequence|sequencer|16th|trance)\b/i.test(userReq)) {
    return { role: 'arp', idiom: 'arp' };
  }
  if (/\b(stab|stabs|chord|chords|organ|dub|house|keys|piano|rhodes)\b/i.test(userReq)) {
    return { role: /\b(keys|piano|rhodes|organ)\b/i.test(userReq) ? 'keys' : 'chords', idiom: 'stab' };
  }
  if (/\b(pluck|marimba|vibraphone|xylophone|kalimba|mallet|bell|chime|glock)\b/i.test(userReq)) {
    return { role: 'pluck', idiom: 'pluck' };
  }
  if (/\b(techno|rave|industrial|ebm|dark|minimal)\b/i.test(userReq)) {
    return { role: 'lead', idiom: 'techno_riff' };
  }
  if (/\b(brass|horn|fanfare)\b/i.test(userReq)) {
    return { role: 'brass', idiom: 'stab' };
  }
  return { role: 'lead', idiom: 'lead' };
}

function buildSynthIdiomCandidate(
  chords: ReadonlyArray<{ symbol: string; startQn: number; endQn: number }>,
  meter: ParsedTimeSignature,
  idiom: SynthIdiom,
  baseOctave: number,
  variant: number,
): NoteEvent[] {
  const notes: NoteEvent[] = [];
  const v = ((variant % 6) + 6) % 6;

  for (let segIdx = 0; segIdx < chords.length; segIdx++) {
    const { symbol, startQn, endQn } = chords[segIdx];
    const spanQn = endQn - startQn;
    if (spanQn <= 0) continue;
    const baseTriad = chordSymbolToMidi(symbol, baseOctave);
    const extended = [
      ...baseTriad,
      (baseTriad[0] ?? 60) + 12,
      (baseTriad[1] ?? 64) + 12,
      (baseTriad[2] ?? 67) + 12,
    ];

    if (idiom === 'pad') {
      // 6 distinct polyphonic pad textures (sustained close, half-bar pulse, dotted swell,
      // open-fifth spread, staggered bloom, and syncopated breath)
      const padPulses: ReadonlyArray<readonly number[]> = [
        [0],
        [0, 2],
        [0, 1.5, 3],
        [0, 2.5],
        [0.25, 2],
        [0, 1, 2.5],
      ];
      const pulse = padPulses[v % padPulses.length];
      for (let pIdx = 0; pIdx < pulse.length; pIdx++) {
        const rel = pulse[pIdx];
        if (rel >= spanQn - 1e-6) continue;
        const nextRel = pIdx + 1 < pulse.length && pulse[pIdx + 1] < spanQn ? pulse[pIdx + 1] : spanQn;
        const dur = Math.max(0.25, (nextRel - rel) * (v === 4 ? 0.85 : 0.92));
        const inv = (v + segIdx + pIdx) % 3;
        const voicing =
          v === 3
            ? [extended[0], extended[2], extended[3]]
            : v === 5
              ? [extended[1], extended[2], extended[4]]
              : [extended[inv], extended[inv + 1], extended[inv + 2]];
        for (let w = 0; w < voicing.length; w++) {
          const stagger = v === 4 ? Math.min(0.25 * w, Math.max(0, dur - 0.25)) : 0;
          notes.push(note(voicing[w], startQn + rel + stagger, Math.max(0.25, dur - stagger), 74 + ((pIdx + w + v) % 3) * 6));
        }
      }
      continue;
    }

    if (idiom === 'stab') {
      const stabGrids: ReadonlyArray<readonly number[]> = [
        [0, 0.75, 1.5, 2.5, 3.5],
        [0.5, 1.5, 2.5, 3.5],
        [0, 1.5, 2.25, 3],
        [0, 0.75, 2, 2.75, 3.5],
        [0.25, 1, 1.75, 2.5, 3.25],
        [0, 1, 1.75, 2.75],
      ];
      const grid = stabGrids[(v + (segIdx % 2)) % stabGrids.length];
      for (let i = 0; i < grid.length; i++) {
        const rel = grid[i];
        if (rel >= spanQn - 1e-6) continue;
        const nextRel = i + 1 < grid.length && grid[i + 1] < spanQn ? grid[i + 1] : spanQn;
        const dur = Math.min(0.45, Math.max(0.2, (nextRel - rel) * 0.7));
        const inv = (v + i + segIdx) % 3;
        notes.push(note(extended[inv], startQn + rel, dur, i % 2 === 0 ? 96 : 82));
        notes.push(note(extended[inv + 1], startQn + rel, dur, i % 2 === 0 ? 90 : 78));
      }
      continue;
    }

    if (idiom === 'arp') {
      const arpShapes: ReadonlyArray<readonly number[]> = [
        [0, 1, 2, 3, 2, 1, 0, 2],
        [3, 2, 1, 0, 1, 2, 3, 4],
        [0, 2, 1, 3, 2, 4, 3, 1],
        [0, 1, 3, 2, 4, 2, 1, 3],
        [2, 0, 3, 1, 4, 2, 3, 0],
        [0, 3, 1, 4, 2, 3, 1, 2],
      ];
      const shape = arpShapes[v % arpShapes.length];
      const step = Math.max(0.25, meter.qnPerSlot * 0.25);
      for (let i = 0; startQn + i * step < endQn - 1e-6; i++) {
        // Leave occasional musical breath on step 7 or 15 in odd variants
        if (v % 2 === 1 && i % 8 === 6) continue;
        const at = startQn + i * step;
        const pitch = extended[shape[i % shape.length] % extended.length];
        notes.push(note(pitch, at, Math.min(endQn - at, step * 0.8), i % 4 === 0 ? 102 : i % 2 === 0 ? 88 : 74));
      }
      continue;
    }

    if (idiom === 'pluck' || idiom === 'techno_riff') {
      const riffTemplates: ReadonlyArray<ReadonlyArray<{ at: number; dur: number; deg: number; vel: number }>> = [
        [
          { at: 0, dur: 0.5, deg: 0, vel: 104 },
          { at: 0.75, dur: 0.5, deg: 2, vel: 92 },
          { at: 1.5, dur: 0.5, deg: 1, vel: 96 },
          { at: 2.5, dur: 0.5, deg: 3, vel: 100 },
          { at: 3.25, dur: 0.5, deg: 2, vel: 88 },
        ],
        [
          { at: 0, dur: 0.25, deg: 0, vel: 108 },
          { at: 0.5, dur: 0.25, deg: 3, vel: 90 },
          { at: 1, dur: 0.5, deg: 1, vel: 96 },
          { at: 1.75, dur: 0.25, deg: 2, vel: 86 },
          { at: 2.25, dur: 0.5, deg: 4, vel: 102 },
          { at: 3, dur: 0.25, deg: 2, vel: 90 },
          { at: 3.5, dur: 0.5, deg: 1, vel: 94 },
        ],
        [
          { at: 0.5, dur: 0.5, deg: 2, vel: 98 },
          { at: 1.25, dur: 0.5, deg: 0, vel: 92 },
          { at: 2, dur: 0.75, deg: 3, vel: 104 },
          { at: 3, dur: 0.5, deg: 1, vel: 88 },
          { at: 3.5, dur: 0.5, deg: 4, vel: 96 },
        ],
        [
          { at: 0, dur: 0.75, deg: 0, vel: 106 },
          { at: 0.75, dur: 0.75, deg: 1, vel: 94 },
          { at: 1.5, dur: 1, deg: 2, vel: 100 },
          { at: 2.75, dur: 0.5, deg: 4, vel: 96 },
          { at: 3.5, dur: 0.5, deg: 2, vel: 88 },
        ],
        [
          { at: 0, dur: 0.25, deg: 3, vel: 104 },
          { at: 0.25, dur: 0.5, deg: 0, vel: 86 },
          { at: 1, dur: 0.5, deg: 2, vel: 98 },
          { at: 2, dur: 0.25, deg: 4, vel: 106 },
          { at: 2.5, dur: 0.5, deg: 1, vel: 90 },
          { at: 3.25, dur: 0.75, deg: 2, vel: 94 },
        ],
        [
          { at: 0, dur: 0.5, deg: 1, vel: 100 },
          { at: 0.75, dur: 0.25, deg: 2, vel: 86 },
          { at: 1.25, dur: 0.5, deg: 3, vel: 102 },
          { at: 2.25, dur: 0.5, deg: 0, vel: 94 },
          { at: 3, dur: 0.75, deg: 2, vel: 98 },
        ],
      ];
      const tpl = riffTemplates[(v + (segIdx % 2)) % riffTemplates.length];
      for (let i = 0; i < tpl.length; i++) {
        const s = tpl[i];
        if (s.at >= spanQn - 1e-6) continue;
        const nextAt = i + 1 < tpl.length && tpl[i + 1].at < spanQn ? tpl[i + 1].at : spanQn;
        const dur = Math.min(s.dur, nextAt - s.at, spanQn - s.at);
        if (dur < 0.125) continue;
        notes.push(note(extended[s.deg % extended.length], startQn + s.at, dur, s.vel));
      }
      continue;
    }

    // Expressive melodic lead phrases (with held notes, syncopation, and 2-bar phrasing)
    const leadPhrases: ReadonlyArray<ReadonlyArray<{ at: number; dur: number; deg: number; vel: number }>> = [
      [
        { at: 0, dur: 1.25, deg: 0, vel: 102 },
        { at: 1.5, dur: 0.5, deg: 1, vel: 88 },
        { at: 2, dur: 1, deg: 2, vel: 98 },
        { at: 3.25, dur: 0.75, deg: 3, vel: 92 },
      ],
      [
        { at: 0.5, dur: 0.75, deg: 2, vel: 98 },
        { at: 1.5, dur: 0.5, deg: 3, vel: 94 },
        { at: 2, dur: 1.25, deg: 4, vel: 106 },
        { at: 3.5, dur: 0.5, deg: 2, vel: 86 },
      ],
      [
        { at: 0, dur: 0.5, deg: 0, vel: 96 },
        { at: 0.5, dur: 0.5, deg: 1, vel: 86 },
        { at: 1, dur: 1.5, deg: 2, vel: 104 },
        { at: 2.75, dur: 0.5, deg: 1, vel: 88 },
        { at: 3.5, dur: 0.5, deg: 0, vel: 92 },
      ],
      [
        { at: 0, dur: 0.75, deg: 3, vel: 104 },
        { at: 0.75, dur: 0.75, deg: 2, vel: 94 },
        { at: 1.5, dur: 0.5, deg: 1, vel: 88 },
        { at: 2.25, dur: 1.5, deg: 0, vel: 100 },
      ],
      [
        { at: 0, dur: 0.5, deg: 1, vel: 94 },
        { at: 0.75, dur: 0.75, deg: 2, vel: 100 },
        { at: 1.75, dur: 0.5, deg: 4, vel: 106 },
        { at: 2.5, dur: 0.75, deg: 3, vel: 96 },
        { at: 3.5, dur: 0.5, deg: 1, vel: 86 },
      ],
      [
        { at: 0.25, dur: 0.75, deg: 0, vel: 96 },
        { at: 1, dur: 1, deg: 3, vel: 104 },
        { at: 2.25, dur: 0.75, deg: 2, vel: 94 },
        { at: 3, dur: 0.75, deg: 1, vel: 90 },
      ],
    ];
    const phrase = leadPhrases[(v + (segIdx % 2)) % leadPhrases.length];
    for (let i = 0; i < phrase.length; i++) {
      const s = phrase[i];
      if (s.at >= spanQn - 1e-6) continue;
      const nextAt = i + 1 < phrase.length && phrase[i + 1].at < spanQn ? phrase[i + 1].at : spanQn;
      const dur = Math.min(s.dur, nextAt - s.at, spanQn - s.at);
      if (dur < 0.125) continue;
      notes.push(note(extended[s.deg % extended.length], startQn + s.at, dur, s.vel));
    }
  }

  // Ensure at least 2 distinct pitches even on very short sub-bar meters
  if (notes.length >= 2 && new Set(notes.map((n) => n.pitch)).size < 2) {
    notes[1] = { ...notes[1], pitch: notes[0].pitch + 7 };
  }
  return notes;
}

function composeBrowserSynthNotes(
  chords: ReadonlyArray<{ symbol: string; startQn: number; endQn: number }>,
  meter: ParsedTimeSignature,
  userReq: string,
  highBellOrMallet: boolean,
  previousSig?: string,
): { role: string; notes: NoteEvent[] } {
  const { role, idiom } = detectSynthRoleAndIdiom(userReq);
  const baseOctave = highBellOrMallet ? 5 : 4;
  const idiomPool: readonly SynthIdiom[] =
    idiom === 'lead' ? ['lead', 'pluck', 'arp', 'techno_riff'] : [idiom];

  let chosen: NoteEvent[] = [];
  const baseSeed = ++patternTakeCounter;
  for (let attempt = 0; attempt < 24; attempt++) {
    const candidateIdiom = idiomPool[(baseSeed + attempt) % idiomPool.length];
    const variant = (baseSeed + Math.floor(attempt / idiomPool.length)) % 6;
    const candidate = buildSynthIdiomCandidate(chords, meter, candidateIdiom, baseOctave, variant);
    const sig = midiSignatureOf(candidate);
    if (candidate.length > 0 && sig !== previousSig) {
      chosen = candidate;
      if (!recentMidiSignatures.includes(sig)) {
        recordMidiSignature(sig);
        return { role, notes: chosen };
      }
    } else if (chosen.length === 0) {
      chosen = candidate;
    }
  }
  recordMidiSignature(midiSignatureOf(chosen));
  return { role, notes: chosen };
}

type DrumGrooveFamily = 'hat_closed' | 'hat_open' | 'snare' | 'kick' | 'tom_perc' | 'fx_hit';

function drumRhythmSignatureOf(
  notes: ReadonlyArray<{ startBeat: number; durationBeats: number }>,
): string {
  return notes.map((n) => `drum@${n.startBeat.toFixed(3)}:${n.durationBeats.toFixed(2)}`).join(',');
}

function classifyBrowserDrumRequest(
  request: string,
  targetRole: string | null,
  availableRoles?: readonly string[],
): { role: string; family: DrumGrooveFamily } {
  const hasAvail = Array.isArray(availableRoles) && availableRoles.length > 0;
  const pickAvail = (candidates: readonly string[], fallback: string): string => {
    if (!hasAvail) return fallback;
    for (const c of candidates) {
      if (availableRoles!.includes(c)) return c;
    }
    return availableRoles![0] ?? fallback;
  };

  let explicitCandidates: readonly string[] | null = null;
  let explicitFallback = 'kick';
  let explicitFamily: DrumGrooveFamily = 'kick';

  if (/\b(?:open[\s-]*hats?|oh)\b/i.test(request)) {
    explicitCandidates = ['hat-open', 'hat', 'hat-closed'];
    explicitFallback = 'hat';
    explicitFamily = 'hat_open';
  } else if (/\b(?:hi[\s-]*hats?|high[\s-]*hats?|closed[\s-]*hats?|hats?|hh)\b/i.test(request)) {
    explicitCandidates = ['hat', 'hat-closed', 'hat-open'];
    explicitFallback = 'hat';
    explicitFamily = 'hat_closed';
  } else if (/\b(?:shakers?|maracas?)\b/i.test(request)) {
    explicitCandidates = ['shaker', 'hat', 'hat-closed'];
    explicitFallback = 'hat';
    explicitFamily = 'hat_closed';
  } else if (/\b(?:tambou?rines?)\b/i.test(request)) {
    explicitCandidates = ['tamborine', 'tambourine', 'shaker', 'hat'];
    explicitFallback = 'hat';
    explicitFamily = 'hat_closed';
  } else if (/\b(?:rides?)\b/i.test(request)) {
    explicitCandidates = ['cymbal-ride', 'hat-open', 'hat'];
    explicitFallback = 'hat';
    explicitFamily = 'hat_open';
  } else if (/\b(?:crash(?:es)?)\b/i.test(request)) {
    explicitCandidates = ['cymbal-crash', 'cymbal-splash', 'hat-open', 'hat'];
    explicitFallback = 'hat';
    explicitFamily = 'fx_hit';
  } else if (/\b(?:splash(?:es)?|cymbals?)\b/i.test(request)) {
    explicitCandidates = ['cymbal-splash', 'cymbal-crash', 'cymbal-ride', 'hat'];
    explicitFallback = 'hat';
    explicitFamily = 'hat_open';
  } else if (/\b(?:claps?|snaps?)\b/i.test(request)) {
    explicitCandidates = ['clap', 'snare', 'snare-standard'];
    explicitFallback = 'snare';
    explicitFamily = 'snare';
  } else if (/\b(?:rims?|rimshots?|sidesticks?)\b/i.test(request)) {
    explicitCandidates = ['snare-rim', 'snare', 'snare-standard'];
    explicitFallback = 'snare';
    explicitFamily = 'snare';
  } else if (/\b(?:snares?)\b/i.test(request)) {
    explicitCandidates = ['snare', 'snare-standard', 'clap'];
    explicitFallback = 'snare';
    explicitFamily = 'snare';
  } else if (/\b(?:808s?)\b/i.test(request)) {
    explicitCandidates = ['808', 'kick'];
    explicitFallback = 'kick';
    explicitFamily = 'kick';
  } else if (/\b(?:hi(?:gh)?[\s-]*toms?)\b/i.test(request)) {
    explicitCandidates = ['tom-hi', 'tom', 'tom-mid'];
    explicitFallback = 'tom';
    explicitFamily = 'tom_perc';
  } else if (/\b(?:low[\s-]*toms?|floor[\s-]*toms?)\b/i.test(request)) {
    explicitCandidates = ['tom-low', 'tom', 'tom-mid'];
    explicitFallback = 'tom';
    explicitFamily = 'tom_perc';
  } else if (/\b(?:toms?)\b/i.test(request)) {
    explicitCandidates = ['tom-mid', 'tom', 'tom-low', 'tom-hi'];
    explicitFallback = 'tom';
    explicitFamily = 'tom_perc';
  } else if (/\b(?:perc(?:ussion)?|foley|congas?|bongos?|woodblocks?|cowbells?)\b/i.test(request)) {
    explicitCandidates = ['foley-perc', 'hit', 'tom-mid', 'tom'];
    explicitFallback = 'tom';
    explicitFamily = 'tom_perc';
  } else if (/\b(?:risers?|uplifters?)\b/i.test(request)) {
    explicitCandidates = ['riser', 'sweep', 'cymbal-crash'];
    explicitFallback = 'hat';
    explicitFamily = 'fx_hit';
  } else if (/\b(?:downlifters?|impacts?|sub[\s-]*drops?|sweeps?|textures?)\b/i.test(request)) {
    explicitCandidates = ['impact', 'sub-drop', 'downlifter', 'sweep', 'texture'];
    explicitFallback = 'kick';
    explicitFamily = 'fx_hit';
  } else if (/\b(?:zaps?|lasers?|hits?)\b/i.test(request)) {
    explicitCandidates = ['hit', 'zap', 'foley-perc'];
    explicitFallback = 'snare';
    explicitFamily = 'tom_perc';
  } else if (/\b(?:kicks?|bd|bass[\s-]*drums?)\b/i.test(request)) {
    explicitCandidates = ['kick', '808'];
    explicitFallback = 'kick';
    explicitFamily = 'kick';
  }

  const familyForRole = (r: string): DrumGrooveFamily => {
    if (/hat-open|ride|splash/i.test(r)) return 'hat_open';
    if (/hat|shaker|tamb/i.test(r)) return 'hat_closed';
    if (/snare|clap|rim/i.test(r)) return 'snare';
    if (/tom|perc|hit|zap/i.test(r)) return 'tom_perc';
    if (/crash|riser|downlifter|impact|drop|sweep|texture/i.test(r)) return 'fx_hit';
    return 'kick';
  };

  if (explicitCandidates) {
    const resolved = pickAvail(explicitCandidates, explicitFallback);
    if (targetRole && explicitCandidates.includes(targetRole) && (!hasAvail || availableRoles!.includes(targetRole))) {
      return { role: targetRole, family: familyForRole(targetRole) };
    }
    return { role: resolved, family: explicitFamily };
  }

  if (targetRole && (!hasAvail || availableRoles!.includes(targetRole))) {
    return { role: targetRole, family: familyForRole(targetRole) };
  }

  const defaultKick = pickAvail(['kick', '808'], 'kick');
  return { role: defaultKick, family: 'kick' };
}

function buildDrumCandidate(
  family: DrumGrooveFamily,
  bars: number,
  meter: ParsedTimeSignature,
  variant: number,
): NoteEvent[] {
  const barQn = meter.quarterNotesPerBar;
  const scale = barQn / 4;
  const notes: NoteEvent[] = [];
  const pitch = 60;
  const v = ((variant % 8) + 8) % 8;

  const pushBarHits = (
    bar: number,
    hits: ReadonlyArray<{ at4: number; dur: number; vel: number }>,
  ): void => {
    const barStart = bar * barQn;
    const barEnd = barStart + barQn;
    for (const h of hits) {
      const start = Math.round((barStart + h.at4 * scale) * 1000) / 1000;
      if (start >= barEnd - 1e-4) continue;
      const dur = Math.min(h.dur, Math.max(0.08, barEnd - start));
      notes.push(note(pitch, start, dur, Math.max(25, Math.min(126, h.vel))));
    }
  };

  if (family === 'hat_closed') {
    for (let bar = 0; bar < bars; bar++) {
      const isTurn = bar === bars - 1 || bar % 2 === 1;
      if (v === 0) {
        // Straight 8th notes with downbeat/offbeat dynamic groove
        const eighthCount = Math.max(2, Math.round(barQn * 2));
        const step = barQn / eighthCount;
        for (let i = 0; i < eighthCount; i++) {
          notes.push(note(pitch, bar * barQn + i * step, Math.min(0.2, step * 0.5), i % 2 === 0 ? 74 : 96));
        }
      } else if (v === 1) {
        // Driving 16th-note techno chug with 4-step accent wave
        const sixteenthCount = Math.max(4, Math.round(barQn * 4));
        const step = barQn / sixteenthCount;
        const vels = [92, 56, 108, 62];
        for (let i = 0; i < sixteenthCount; i++) {
          notes.push(note(pitch, bar * barQn + i * step, Math.min(0.15, step * 0.6), vels[i % 4]));
        }
      } else if (v === 2) {
        // Classic house offbeat hats + turnaround 16th pickup
        const base = [
          { at4: 0.5, dur: 0.22, vel: 106 },
          { at4: 1.5, dur: 0.22, vel: 104 },
          { at4: 2.5, dur: 0.22, vel: 108 },
          { at4: 3.5, dur: 0.22, vel: 105 },
          ...(isTurn ? [{ at4: 3.75, dur: 0.14, vel: 78 }] : [{ at4: 1.75, dur: 0.14, vel: 68 }]),
        ];
        pushBarHits(bar, base);
      } else if (v === 3) {
        // Syncopated broken-beat / UK garage hi-hat pocket
        pushBarHits(bar, [
          { at4: 0, dur: 0.18, vel: 86 },
          { at4: 0.5, dur: 0.2, vel: 104 },
          { at4: 0.75, dur: 0.14, vel: 68 },
          { at4: 1.5, dur: 0.22, vel: 102 },
          { at4: 2.25, dur: 0.16, vel: 76 },
          { at4: 2.5, dur: 0.2, vel: 106 },
          { at4: 3.25, dur: 0.15, vel: 74 },
          { at4: 3.5, dur: 0.2, vel: 100 },
          ...(isTurn ? [{ at4: 3.75, dur: 0.14, vel: 84 }] : []),
        ]);
      } else if (v === 4) {
        // Trap / electro hats with triplet/32nd ratchet roll at bar end
        pushBarHits(bar, [
          { at4: 0, dur: 0.18, vel: 96 },
          { at4: 0.5, dur: 0.18, vel: 82 },
          { at4: 1, dur: 0.18, vel: 94 },
          { at4: 1.5, dur: 0.12, vel: 76 },
          { at4: 1.625, dur: 0.1, vel: 84 },
          { at4: 1.75, dur: 0.1, vel: 92 },
          { at4: 2, dur: 0.18, vel: 98 },
          { at4: 2.5, dur: 0.18, vel: 84 },
          { at4: 3, dur: 0.18, vel: 94 },
          { at4: 3.5, dur: 0.1, vel: 74 },
          { at4: 3.667, dur: 0.1, vel: 88 },
          { at4: 3.833, dur: 0.1, vel: 104 },
        ]);
      } else if (v === 5) {
        // Galloping 16th-16th-8th driving rave pattern
        pushBarHits(bar, [
          { at4: 0, dur: 0.14, vel: 90 },
          { at4: 0.25, dur: 0.14, vel: 66 },
          { at4: 0.5, dur: 0.22, vel: 108 },
          { at4: 1, dur: 0.14, vel: 88 },
          { at4: 1.25, dur: 0.14, vel: 64 },
          { at4: 1.5, dur: 0.22, vel: 106 },
          { at4: 2, dur: 0.14, vel: 92 },
          { at4: 2.25, dur: 0.14, vel: 68 },
          { at4: 2.5, dur: 0.22, vel: 110 },
          { at4: 3, dur: 0.14, vel: 88 },
          { at4: 3.5, dur: 0.22, vel: 106 },
          ...(isTurn ? [{ at4: 3.75, dur: 0.14, vel: 84 }] : []),
        ]);
      } else if (v === 6) {
        // Minimal dotted-8th + offbeat techno polymetric groove
        pushBarHits(bar, [
          { at4: 0.5, dur: 0.2, vel: 102 },
          { at4: 1.25, dur: 0.18, vel: 88 },
          { at4: 2, dur: 0.18, vel: 84 },
          { at4: 2.5, dur: 0.22, vel: 108 },
          { at4: 3.25, dur: 0.18, vel: 90 },
          { at4: 3.75, dur: 0.15, vel: 82 },
        ]);
      } else {
        // Swung 16th shuffle groove (micro-timing push on odd 16ths)
        const swing = 0.045;
        pushBarHits(bar, [
          { at4: 0, dur: 0.16, vel: 94 },
          { at4: 0.25 + swing, dur: 0.12, vel: 58 },
          { at4: 0.5, dur: 0.18, vel: 104 },
          { at4: 1, dur: 0.16, vel: 88 },
          { at4: 1.5, dur: 0.18, vel: 106 },
          { at4: 1.75 + swing, dur: 0.12, vel: 64 },
          { at4: 2, dur: 0.16, vel: 94 },
          { at4: 2.25 + swing, dur: 0.12, vel: 60 },
          { at4: 2.5, dur: 0.18, vel: 108 },
          { at4: 3.5, dur: 0.18, vel: 104 },
          { at4: 3.75 + swing, dur: 0.12, vel: 72 },
        ]);
      }
    }
    return notes;
  }

  if (family === 'hat_open') {
    const patterns: ReadonlyArray<ReadonlyArray<{ at4: number; dur: number; vel: number }>> = [
      [{ at4: 0.5, dur: 0.4, vel: 104 }, { at4: 1.5, dur: 0.4, vel: 100 }, { at4: 2.5, dur: 0.4, vel: 106 }, { at4: 3.5, dur: 0.4, vel: 102 }],
      [{ at4: 0.5, dur: 0.45, vel: 106 }, { at4: 2.5, dur: 0.45, vel: 108 }],
      [{ at4: 1.5, dur: 0.45, vel: 104 }, { at4: 3.5, dur: 0.45, vel: 108 }, { at4: 3.75, dur: 0.2, vel: 84 }],
      [{ at4: 0, dur: 0.35, vel: 98 }, { at4: 0.75, dur: 0.35, vel: 90 }, { at4: 1.5, dur: 0.4, vel: 104 }, { at4: 2.5, dur: 0.4, vel: 102 }, { at4: 3.25, dur: 0.35, vel: 92 }],
      [{ at4: 0, dur: 0.3, vel: 94 }, { at4: 1, dur: 0.3, vel: 88 }, { at4: 1.5, dur: 0.25, vel: 102 }, { at4: 2, dur: 0.3, vel: 96 }, { at4: 3, dur: 0.3, vel: 90 }, { at4: 3.5, dur: 0.25, vel: 104 }],
      [{ at4: 0.75, dur: 0.35, vel: 98 }, { at4: 2.5, dur: 0.45, vel: 108 }, { at4: 3.5, dur: 0.35, vel: 96 }],
      [{ at4: 0.5, dur: 0.35, vel: 102 }, { at4: 1.75, dur: 0.35, vel: 92 }, { at4: 2.5, dur: 0.35, vel: 106 }, { at4: 3.75, dur: 0.22, vel: 88 }],
      [{ at4: 1.5, dur: 0.5, vel: 108 }, { at4: 2.75, dur: 0.35, vel: 94 }, { at4: 3.5, dur: 0.4, vel: 102 }],
    ];
    for (let bar = 0; bar < bars; bar++) {
      pushBarHits(bar, patterns[v % patterns.length]);
    }
    return notes;
  }

  if (family === 'snare') {
    const patterns: ReadonlyArray<ReadonlyArray<{ at4: number; dur: number; vel: number }>> = [
      [{ at4: 1, dur: 0.25, vel: 112 }, { at4: 3, dur: 0.25, vel: 114 }],
      [{ at4: 1, dur: 0.25, vel: 112 }, { at4: 1.75, dur: 0.15, vel: 58 }, { at4: 2.25, dur: 0.15, vel: 54 }, { at4: 3, dur: 0.25, vel: 116 }, { at4: 3.75, dur: 0.15, vel: 68 }],
      [{ at4: 2, dur: 0.3, vel: 118 }],
      [{ at4: 1, dur: 0.25, vel: 110 }, { at4: 2.5, dur: 0.22, vel: 98 }, { at4: 3.25, dur: 0.2, vel: 88 }],
      [{ at4: 0.75, dur: 0.2, vel: 96 }, { at4: 1.5, dur: 0.22, vel: 104 }, { at4: 2.75, dur: 0.2, vel: 98 }, { at4: 3.5, dur: 0.22, vel: 106 }],
      [{ at4: 1, dur: 0.25, vel: 112 }, { at4: 2.75, dur: 0.18, vel: 76 }, { at4: 3, dur: 0.25, vel: 114 }, { at4: 3.5, dur: 0.18, vel: 86 }],
      [{ at4: 1.5, dur: 0.25, vel: 108 }, { at4: 3, dur: 0.25, vel: 114 }],
      [{ at4: 1, dur: 0.25, vel: 112 }, { at4: 2.25, dur: 0.15, vel: 62 }, { at4: 3, dur: 0.25, vel: 115 }, { at4: 3.5, dur: 0.15, vel: 82 }, { at4: 3.75, dur: 0.15, vel: 96 }],
    ];
    for (let bar = 0; bar < bars; bar++) {
      pushBarHits(bar, patterns[v % patterns.length]);
    }
    return notes;
  }

  if (family === 'tom_perc') {
    const patterns: ReadonlyArray<ReadonlyArray<{ at4: number; dur: number; vel: number }>> = [
      [{ at4: 0.75, dur: 0.22, vel: 94 }, { at4: 2.25, dur: 0.22, vel: 88 }, { at4: 3.5, dur: 0.25, vel: 104 }],
      [{ at4: 0.5, dur: 0.2, vel: 86 }, { at4: 1.25, dur: 0.2, vel: 96 }, { at4: 2.75, dur: 0.2, vel: 92 }, { at4: 3.25, dur: 0.2, vel: 100 }, { at4: 3.75, dur: 0.2, vel: 108 }],
      [{ at4: 1.75, dur: 0.22, vel: 90 }, { at4: 3, dur: 0.22, vel: 96 }, { at4: 3.5, dur: 0.2, vel: 104 }, { at4: 3.75, dur: 0.2, vel: 112 }],
      [{ at4: 0, dur: 0.2, vel: 92 }, { at4: 0.75, dur: 0.2, vel: 84 }, { at4: 1.5, dur: 0.2, vel: 98 }, { at4: 2.5, dur: 0.2, vel: 88 }, { at4: 3.25, dur: 0.2, vel: 102 }],
      [{ at4: 2.5, dur: 0.25, vel: 94 }, { at4: 3.25, dur: 0.22, vel: 102 }, { at4: 3.75, dur: 0.22, vel: 110 }],
      [{ at4: 0.25, dur: 0.18, vel: 80 }, { at4: 1.5, dur: 0.22, vel: 96 }, { at4: 2.25, dur: 0.18, vel: 84 }, { at4: 3.5, dur: 0.25, vel: 106 }],
      [{ at4: 1.25, dur: 0.22, vel: 92 }, { at4: 2.75, dur: 0.22, vel: 98 }, { at4: 3.5, dur: 0.22, vel: 108 }],
      [{ at4: 0.75, dur: 0.2, vel: 88 }, { at4: 1.75, dur: 0.2, vel: 92 }, { at4: 3, dur: 0.2, vel: 96 }, { at4: 3.5, dur: 0.2, vel: 104 }],
    ];
    for (let bar = 0; bar < bars; bar++) {
      pushBarHits(bar, patterns[v % patterns.length]);
    }
    return notes;
  }

  if (family === 'fx_hit') {
    for (let bar = 0; bar < bars; bar++) {
      if (v % 4 === 0 && bar === 0) pushBarHits(bar, [{ at4: 0, dur: 1, vel: 112 }]);
      else if (v % 4 === 1 && bar % 2 === 0) pushBarHits(bar, [{ at4: 0, dur: 0.75, vel: 108 }]);
      else if (v % 4 === 2 && bar === bars - 1) pushBarHits(bar, [{ at4: 2, dur: 1.5, vel: 110 }]);
      else if (v % 4 === 3 && (bar === 0 || bar === bars - 1)) pushBarHits(bar, [{ at4: bar === 0 ? 0 : 3, dur: 0.75, vel: 106 }]);
    }
    if (notes.length === 0) pushBarHits(0, [{ at4: 0, dur: 1, vel: 110 }]);
    return notes;
  }

  // Kick / 808 patterns
  const kickPatterns: ReadonlyArray<ReadonlyArray<{ at4: number; dur: number; vel: number }>> = [
    [{ at4: 0, dur: 0.25, vel: 116 }, { at4: 1, dur: 0.25, vel: 112 }, { at4: 2, dur: 0.25, vel: 114 }, { at4: 3, dur: 0.25, vel: 112 }],
    [{ at4: 0, dur: 0.25, vel: 118 }, { at4: 1, dur: 0.25, vel: 112 }, { at4: 2, dur: 0.25, vel: 114 }, { at4: 3, dur: 0.25, vel: 112 }, { at4: 3.75, dur: 0.2, vel: 92 }],
    [{ at4: 0, dur: 0.25, vel: 118 }, { at4: 0.75, dur: 0.2, vel: 94 }, { at4: 2, dur: 0.25, vel: 114 }, { at4: 2.5, dur: 0.22, vel: 102 }],
    [{ at4: 0, dur: 0.25, vel: 118 }, { at4: 1.5, dur: 0.22, vel: 104 }, { at4: 2.5, dur: 0.25, vel: 110 }, { at4: 3.5, dur: 0.2, vel: 96 }],
    [{ at4: 0, dur: 0.3, vel: 120 }, { at4: 1.75, dur: 0.22, vel: 98 }, { at4: 2.5, dur: 0.28, vel: 112 }],
    [{ at4: 0, dur: 0.25, vel: 118 }, { at4: 1, dur: 0.25, vel: 112 }, { at4: 1.75, dur: 0.18, vel: 86 }, { at4: 2, dur: 0.25, vel: 115 }, { at4: 3, dur: 0.25, vel: 112 }, { at4: 3.5, dur: 0.2, vel: 94 }],
    [{ at4: 0, dur: 0.25, vel: 118 }, { at4: 1.25, dur: 0.22, vel: 100 }, { at4: 2.5, dur: 0.25, vel: 112 }, { at4: 3.25, dur: 0.2, vel: 94 }],
    [{ at4: 0, dur: 0.25, vel: 118 }, { at4: 0.5, dur: 0.2, vel: 92 }, { at4: 2, dur: 0.25, vel: 114 }, { at4: 2.75, dur: 0.22, vel: 100 }, { at4: 3.5, dur: 0.2, vel: 96 }],
  ];
  for (let bar = 0; bar < bars; bar++) {
    const base = kickPatterns[v % kickPatterns.length];
    // On variant 1, keep the 16th rumble pickup on turnaround bars so multi-bar phrases breathe
    const filtered = v === 1 && bars > 1 && bar % 2 === 0 ? base.slice(0, 4) : base;
    pushBarHits(bar, filtered);
  }
  return notes;
}

function applyDrumTurnaroundSpice(
  baseNotes: readonly NoteEvent[],
  bars: number,
  meter: ParsedTimeSignature,
  spiceIndex: number,
): NoteEvent[] {
  if (spiceIndex <= 0 || baseNotes.length === 0) return [...baseNotes];
  const barQn = meter.quarterNotesPerBar;
  const scale = barQn / 4;
  const lastBarStart = (bars - 1) * barQn;
  const clipEnd = bars * barQn;
  const spiceSlots = [3.75, 3.625, 3.25, 2.75, 1.75, 3.875];
  const at4 = spiceSlots[spiceIndex % spiceSlots.length];
  const spiceBeat = Math.round((lastBarStart + at4 * scale) * 1000) / 1000;
  if (spiceBeat >= clipEnd - 0.08) return [...baseNotes];
  const out = [...baseNotes];
  const existingIdx = out.findIndex((n) => Math.abs(n.startBeat - spiceBeat) < 0.03);
  if (existingIdx >= 0 && out.length > 2) {
    out.splice(existingIdx, 1);
  } else {
    out.push(note(60, spiceBeat, Math.min(0.14, clipEnd - spiceBeat), 92));
    out.sort((a, b) => a.startBeat - b.startBeat);
  }
  return out;
}

function composeBrowserDrumPattern(
  prompt: string,
  bars: number,
  meter: ParsedTimeSignature,
  options?: BrowserPatternOptions,
): { role: string; notes: NoteEvent[] } {
  const request = prompt.match(/user request:\s*"([^"]*)"/i)?.[1] ?? prompt;
  const targetRole = prompt.match(/generating the "([^"]+)" layer/i)?.[1] ?? null;
  const { role, family } = classifyBrowserDrumRequest(request, targetRole, options?.availableRoles);
  const prevDrumSig =
    options?.previousNotes && options.previousNotes.length > 0
      ? drumRhythmSignatureOf(options.previousNotes)
      : undefined;

  let chosen: NoteEvent[] = [];
  const baseSeed = ++patternTakeCounter;
  for (let attempt = 0; attempt < 24; attempt++) {
    const variant = (baseSeed + attempt) % 8;
    const spice = Math.floor(attempt / 8);
    const rawCandidate = buildDrumCandidate(family, bars, meter, variant);
    const candidate = applyDrumTurnaroundSpice(rawCandidate, bars, meter, spice > 0 ? baseSeed + spice : 0);
    const sig = drumRhythmSignatureOf(candidate);
    if (candidate.length > 0 && sig !== prevDrumSig) {
      chosen = candidate;
      if (!recentMidiSignatures.includes(sig)) {
        recordMidiSignature(sig);
        return { role, notes: chosen };
      }
    } else if (chosen.length === 0) {
      chosen = candidate;
    }
  }
  recordMidiSignature(drumRhythmSignatureOf(chosen));
  return { role, notes: chosen };
}

export interface BrowserPatternOptions {
  availableRoles?: readonly string[];
  previousNotes?: ReadonlyArray<{ pitch: number; startBeat: number; durationBeats: number }>;
}

export function browserPattern(
  pluginId: string,
  prompt: string,
  scene?: BrowserSceneRecord,
  options?: BrowserPatternOptions,
) {
  const { chords, bars, meter } = browserHarmony(scene);
  const notes: NoteEvent[] = [];
  if (pluginId.includes('drum')) {
    return composeBrowserDrumPattern(prompt, bars, meter, options);
  }
  const prevMelodicSig =
    options?.previousNotes && options.previousNotes.length > 0
      ? midiSignatureOf(options.previousNotes.map((n) => note(n.pitch, n.startBeat, n.durationBeats, 90)))
      : undefined;
  const userReq = prompt.match(/user request:\s*"([^"]*)"/i)?.[1] ?? prompt;
  const bass = pluginId.includes('bass') || /\b(bass|bassline|303|acid|reese|sub|808|moog)\b/i.test(userReq);
  if (bass) {
    return {
      role: 'bass',
      category: 'keys',
      notes: composeBrowserBassNotes(chords, meter, userReq, prevMelodicSig),
    };
  }
  const highBellOrMallet = /\b(marimba|vibraphone|xylophone|kalimba|mallet|bell|chime|glock)\b/i.test(userReq);
  const flute = pluginId.includes('instrument') && /\bflute\b/i.test(prompt);
  if (flute) {
    const contour = [2, 1, 0, 1];
    for (const { symbol, startQn, endQn } of chords) {
      const pitches = chordSymbolToMidi(symbol, 4);
      const step = meter.qnPerSlot;
      for (let i = 0; startQn + i * step < endQn; i++) {
        const at = startQn + i * step;
        const pitch = pitches[contour[i % contour.length] % pitches.length];
        notes.push(note(pitch, at, Math.min(endQn - at, step * 0.92), i % 2 ? 75 : 94));
      }
    }
    return { role: 'lead', category: 'flute', notes };
  }

  const composed = composeBrowserSynthNotes(chords, meter, userReq, highBellOrMallet, prevMelodicSig);
  return { role: composed.role, category: 'keys', notes: composed.notes };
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
