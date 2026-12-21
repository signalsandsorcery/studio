/**
 * Pure Web Audio chord-pad synthesizer helper for browser mode.
 * Parses simple chord symbols (e.g. "C:maj", "A:min", "F:maj", "G:maj", "Dm7")
 * into MIDI frequencies and schedules soft detuned triangle OscillatorNodes.
 */

import {
  CHORD_TYPES,
  midiToFreq,
  tryNotePc,
} from '../../music-engine/music-theory-constants';

export { midiToFreq };

export function parseChordSymbolToMidi(symbol: string): number[] {
  if (typeof symbol !== 'string') return [];
  const trimmed = symbol.trim();
  if (!trimmed || /^(n|nc|none|-)$/i.test(trimmed)) return [];

  const match = trimmed.match(/^([A-Ga-g])([#b]?)(?::)?(.*)$/);
  if (!match) return [];

  const semitone = tryNotePc(`${match[1]}${match[2] ?? ''}`);
  if (semitone === undefined) return [];

  const rootMidi = 48 + semitone; // C3..B3 pad register
  const qual = match[3].trim().toLowerCase();

  let intervals: readonly number[];
  if (qual === 'dim7') {
    intervals = CHORD_TYPES.DIM7.intervals;
  } else if (qual === 'dim') {
    intervals = CHORD_TYPES.DIM.intervals;
  } else if (qual === 'aug' || qual === '+') {
    intervals = CHORD_TYPES.AUG.intervals;
  } else if (qual === 'sus2') {
    intervals = CHORD_TYPES.SUS2.intervals;
  } else if (qual === 'sus4' || qual === 'sus') {
    intervals = CHORD_TYPES.SUS4.intervals;
  } else if (qual.startsWith('min7') || qual === 'm7') {
    intervals = CHORD_TYPES.MIN7.intervals;
  } else if (qual.startsWith('min') || (qual.startsWith('m') && !qual.startsWith('maj'))) {
    intervals = CHORD_TYPES.MIN.intervals;
  } else if (qual.startsWith('maj7')) {
    intervals = CHORD_TYPES.MAJ7.intervals;
  } else if (qual === '7' || qual === 'dom7') {
    intervals = CHORD_TYPES.DOM7.intervals;
  } else {
    intervals = CHORD_TYPES.MAJ.intervals;
  }
  return intervals.map((iv) => rootMidi + iv);
}

export interface ChordPadActiveSource {
  stop?: (when?: number) => void;
  disconnect?: () => void;
  onended?: (() => void) | null;
}

export function scheduleChordPad(opts: {
  ctx: AudioContext | null;
  out: AudioNode | null;
  chordSymbol: string;
  when: number;
  durationSec: number;
  trackSource: (src: ChordPadActiveSource) => void;
  gainScale?: number;
}): number {
  const { ctx, out, chordSymbol, when, durationSec, trackSource, gainScale = 1 } = opts;
  if (!ctx || !out || gainScale <= 0 || durationSec <= 0) return 0;

  const notes = parseChordSymbolToMidi(chordSymbol);
  if (notes.length === 0) return 0;

  const padGain = ctx.createGain();
  const peak = Math.max(0.002, 0.08 * gainScale);
  const attackEnd = when + Math.min(0.05, durationSec * 0.15);
  const releaseStart = Math.max(attackEnd, when + durationSec * 0.85);
  const stopAt = when + durationSec;

  padGain.gain.setValueAtTime(0.0001, when);
  padGain.gain.exponentialRampToValueAtTime(peak, attackEnd);
  padGain.gain.setValueAtTime(peak, releaseStart);
  padGain.gain.exponentialRampToValueAtTime(0.0001, stopAt);
  padGain.connect(out);

  const detuneCents = [-4, 0, 4, 2];
  let scheduled = 0;
  notes.forEach((midi, idx) => {
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(midiToFreq(midi), when);
    if (osc.detune && typeof osc.detune.setValueAtTime === 'function') {
      osc.detune.setValueAtTime(detuneCents[idx % detuneCents.length], when);
    }
    osc.connect(padGain);
    trackSource(osc as unknown as ChordPadActiveSource);
    osc.start(when);
    osc.stop(stopAt + 0.01);
    scheduled += 1;
  });

  return scheduled;
}
