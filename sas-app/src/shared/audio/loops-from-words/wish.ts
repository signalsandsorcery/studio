/**
 * Loops of sound from words: what is asked of the account's service. It makes whole songs of 45 seconds and more, and lays a
 * shorter pattern out several times in a row. So one request brings the same bars back several times, and each time can
 * become a loop of its own (see cut.ts).
 */
import { SCALE_TYPES, tryNotePc } from '../../../music-engine/music-theory-constants';
import { DRUM_ROLES } from '../../../music-engine/constants/instrument-classification';
import { chordForService } from '../../sasplay/song-bridge';
import type { PluginChordTiming, PluginConcurrentTrackInfo } from '../../types/plugin-sdk.types';
import { parseTimeSignature } from '../../utils/time-signature';
import { LIMITS } from './limits';

export interface LoopWish {
  /** The person's own words. */
  words: string;
  bars: number;
  bpm: number;
  meter: string;
  key: string;
  mode: string;
  /** In quarter notes from the first bar. A progression shorter than the loop begins again. */
  chords: readonly PluginChordTiming[];
  genre: string | null;
  /** The scene's other parts. */
  around: readonly PartAround[];
  drums: boolean;
  voice: boolean;
}

export interface PartAround {
  role: string | null;
  /** The lowest and the highest note, or null where a part has no notes. */
  notes: readonly [number, number] | null;
}

/** What one stretch of the loop should sound like: pitch classes, 0 is C. */
export interface Harmony { fromQn: number; toQn: number; tones: readonly number[]; name: string }

export interface LoopPlan {
  bars: number;
  /** The project's tempo, and the whole number the service is asked for. */
  bpm: number;
  askedBpm: number;
  quartersPerBar: number;
  /** One place in the bar where a chord can change, in quarter notes. */
  slot: number;
  harmony: readonly Harmony[];
  /** True when the scene has no chords, so that only the key can be compared. */
  keyOnly: boolean;
  drums: boolean;
  voice: boolean;
  /** How often the loop should come back. */
  passes: number;
  /** The body of the request. */
  request: Record<string, unknown>;
}

export const MOST_WORDS = 500;
/** The service's own limits. */
const MOST_DESCRIPTION = 1000;
const [LEAST_BPM, MOST_BPM] = [60, 200];
const LEAST_SONG = 45;
const MOST_ASKED_BARS = 256;
const MOST_CHORDS = 512;

const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const noteName = (midi: number): string => NOTES[midi % 12] + String(Math.floor(midi / 12) - 1);

const isDrums = (role: string | null): boolean => role !== null && (DRUM_ROLES.has(role.toLowerCase()) || /\b(drum|kick|snare|hat|clap|perc|cymbal|tom)/i.test(role));
const isBass = (role: string | null): boolean => role !== null && /\b(bass|808)/i.test(role);

export function partsAround(tracks: readonly PluginConcurrentTrackInfo[]): PartAround[] {
  return tracks.map(({ role, notesByChord }) => {
    const pitches = notesByChord.flatMap(({ notes }) => notes.map(({ pitch }) => pitch));
    return { role: role ?? null, notes: pitches.length ? [pitches.reduce((a, b) => Math.min(a, b)), pitches.reduce((a, b) => Math.max(a, b))] : null };
  });
}

/** The tones of a chord such as "F#m7", or null when it is none. The bass note after a slash is left out. */
export function chordTones(symbol: string): number[] | null {
  const [, root, quality] = /^([A-G][#b]?):?([^/]*)/.exec(symbol.trim()) ?? [];
  const tonic = root ? tryNotePc(root) : undefined;
  if (tonic === undefined) return null;
  const kind = quality.toLowerCase();
  const minor = /^(m(?!aj)|-)/.test(quality) || kind.startsWith('min');
  let steps = minor ? [0, 3, 7] : [0, 4, 7];
  if (/^(dim|°|o)/.test(kind) || /b5/.test(kind)) steps = [0, 3, 6];
  else if (/^(aug|\+)/.test(kind)) steps = [0, 4, 8];
  else if (/sus2/.test(kind)) steps = [0, 2, 7];
  else if (/sus/.test(kind)) steps = [0, 5, 7];
  else if (kind === '5') steps = [0, 7];
  if (/maj(7|9)/.test(kind)) steps.push(11);
  else if (/(7|9)/.test(kind) && !/add9/.test(kind)) steps.push(kind.startsWith('dim7') ? 9 : 10);
  else if (/6/.test(kind)) steps.push(9);
  return steps.map((step) => (tonic + step) % 12);
}

const SCALE_NAMES: Record<string, string> = { MINOR: 'NATURAL_MINOR', MIN: 'NATURAL_MINOR', MAJ: 'MAJOR' };

function scaleTones(key: string, mode: string): number[] | null {
  const tonic = tryNotePc(key);
  const name = mode.trim().toUpperCase().replace(/ /g, '_');
  const scale = Object.entries(SCALE_TYPES).find(([type]) => type === (SCALE_NAMES[name] ?? name));
  return tonic === undefined || !scale ? null : scale[1].intervals.map((step) => (tonic + step) % 12);
}

/** The chords of one pass, cut at every bar line: the service reads them bar by bar. */
export function chordsByBar(chords: readonly PluginChordTiming[], quartersPerBar: number, bars: number): PluginChordTiming[] {
  const known = chords.filter(({ startQn, endQn }) => endQn > startQn).sort((a, b) => a.startQn - b.startQn);
  const end = Math.max(0, ...known.map(({ endQn }) => endQn));
  if (!end) return [];
  // A progression that ends inside a bar begins again at the next bar line.
  const round = Math.ceil(end / quartersPerBar - 1e-6) * quartersPerBar;
  const out: PluginChordTiming[] = [];
  for (let bar = 0; bar < bars; bar += 1) {
    const at = (bar * quartersPerBar) % round;
    for (const { symbol, startQn, endQn } of known) {
      const [from, to] = [Math.max(startQn, at), Math.min(endQn, at + quartersPerBar)];
      if (to - from < 1e-6) continue;
      const startsAt = bar * quartersPerBar + from - at;
      const last = out.at(-1);
      if (last && last.symbol === symbol && last.startQn >= bar * quartersPerBar && Math.abs(last.endQn - startsAt) < 1e-6) last.endQn = startsAt + to - from;
      else out.push({ symbol, startQn: startsAt, endQn: startsAt + to - from });
    }
  }
  return out;
}

/**
 * How many passes to ask for: as many as fit. A request costs the same whatever its length, and each pass is one more chance
 * that a bar has the right chord. The service repeats what is shorter than 45 seconds by itself; beyond that the pattern is
 * written out several times. At least two passes even where that is longer: a loop closes with the sound that came before it.
 */
export function passesFor(seconds: number, most: number): { written: number; passes: number } {
  const all = Array.from({ length: Math.max(1, most) }, (_, i) => {
    const written = i + 1;
    return { written, passes: written * Math.max(1, Math.ceil(LEAST_SONG / (written * seconds) - 1e-9)) };
  });
  const several = all.filter(({ passes }) => passes > 1);
  const fitting = several.filter(({ passes }) => passes * seconds <= LIMITS.recording + 1e-9);
  return fitting.reduce<{ written: number; passes: number } | null>((best, one) => (best && best.passes >= one.passes ? best : one), null)
    ?? several[0] ?? all[0];
}

/** What is said beside the person's words. The words are never cut: a sentence of ours that does not fit is left out. */
export function describe({ words, genre, around, drums, voice }: Pick<LoopWish, 'words' | 'genre' | 'around' | 'drums' | 'voice'>, again?: { bars: number; times: number }): string {
  const own = words.trim().replace(/\s+/g, ' ').replace(/[.\s]+$/, '');
  const withDrums = around.some(({ role }) => isDrums(role));
  const withBass = around.some(({ role }) => isBass(role));
  const playing = [...new Set(around.flatMap(({ role, notes }) => {
    if (isDrums(role)) return ['drums'];
    if (!role) return [];
    return [notes ? `${role} ${noteName(notes[0])} to ${noteName(notes[1])}` : role];
  }))];
  const sentences = [
    ...(drums ? [] : ['No drums and no percussion']),
    ...(voice ? [] : ['No voice']),
    ...(withBass && !/\bbass\b/i.test(own) ? ['No bass line'] : []),
    ...(again ? [`The same ${again.bars === 1 ? 'bar plays' : `${again.bars} bars play`} ${again.times} times in a row without a break`] : []),
    'The same level and the same sound from beginning to end: no intro, no build, no fade',
    ...(genre ? [`Style of the track: ${genre}`] : []),
    ...(playing.length ? [`Already playing, leave room for it: ${playing.join(', ')}`] : []),
    ...(drums && withDrums ? ['The drums add to the ones that already play'] : []),
  ];
  let text = `One isolated layer for an existing track, not a full song: ${own}`;
  for (const sentence of sentences) if (text.length + sentence.length + 2 <= MOST_DESCRIPTION) text += `. ${sentence}`;
  return text;
}

/** The longest loop in whole bars that can be asked for at this tempo. */
export const mostBars = (bpm: number, meter: string): number => Math.max(1, Math.floor((LIMITS.recording * bpm) / 60 / parseTimeSignature(meter).quarterNotesPerBar + 1e-6));

export function planLoops(wish: LoopWish): { ok: true; plan: LoopPlan } | { ok: false; error: string } {
  const refuse = (error: string): { ok: false; error: string } => ({ ok: false, error });
  if (!wish.words.trim()) return refuse('Write what the loop should sound like.');
  if (wish.words.trim().length > MOST_WORDS) return refuse(`Use ${MOST_WORDS} characters or fewer.`);
  const askedBpm = Math.round(wish.bpm);
  if (!(askedBpm >= LEAST_BPM && askedBpm <= MOST_BPM)) return refuse(`Loops can be made from ${LEAST_BPM} to ${MOST_BPM} BPM. This project has ${wish.bpm}.`);
  if (!Number.isInteger(wish.bars) || wish.bars < 1) return refuse('A loop has at least one whole bar.');
  const { quarterNotesPerBar, qnPerSlot } = parseTimeSignature(wish.meter);
  const most = mostBars(wish.bpm, wish.meter);
  if (wish.bars > most) return refuse(`At this tempo a loop can have ${most} bars or fewer.`);
  const spoken = wish.chords.flatMap(({ symbol, ...time }) => {
    const known = chordForService(symbol);
    return known ? [{ symbol: known, ...time }] : [];
  });
  const chords = chordsByBar(spoken, quarterNotesPerBar, wish.bars);
  const scale = scaleTones(wish.key, wish.mode);
  const played: Harmony[] = chords.flatMap(({ symbol, startQn, endQn }) => {
    const tones = chordTones(symbol);
    return tones ? [{ fromQn: startQn, toQn: endQn, tones, name: symbol }] : [];
  });
  const harmony = played.length || !scale ? played : Array.from({ length: wish.bars }, (_, bar) => ({
    fromQn: bar * quarterNotesPerBar, toQn: (bar + 1) * quarterNotesPerBar, tones: scale, name: `${wish.key} ${wish.mode}`,
  }));
  const seconds = (wish.bars * quarterNotesPerBar * 60) / askedBpm;
  const fits = Math.min(Math.floor(MOST_ASKED_BARS / wish.bars), chords.length ? Math.floor(MOST_CHORDS / chords.length) : Infinity);
  const { written, passes } = passesFor(seconds, Math.min(fits, LIMITS.recording));
  const length = wish.bars * quarterNotesPerBar;
  return {
    ok: true,
    plan: {
      bars: wish.bars, bpm: wish.bpm, askedBpm, quartersPerBar: quarterNotesPerBar, slot: qnPerSlot,
      harmony, keyOnly: !played.length, drums: wish.drums, voice: wish.voice, passes,
      request: {
        generation: 'song', description: describe(wish, written > 1 ? { bars: wish.bars, times: written } : undefined), bpm: askedBpm, key: `${wish.key} ${wish.mode}`, time_sig: wish.meter,
        bar_count: wish.bars * written, instrumental: !wish.voice,
        chord_timeline: Array.from({ length: written }, (_, pass) => chords.map(({ symbol, startQn, endQn }) => (
          { symbol, start_qn: startQn + pass * length, end_qn: endQn + pass * length }))).flat(),
      },
    },
  };
}
