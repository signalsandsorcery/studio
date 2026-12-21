/**
 * Pure Web Audio chord-pad synthesizer helper for browser mode.
 * Parses simple chord symbols (e.g. "C:maj", "A:min", "F:maj", "G:maj", "Dm7")
 * into MIDI frequencies and schedules soft detuned triangle OscillatorNodes.
 */

const NOTE_SEMITONES: Record<string, number> = {
  C: 0,
  'C#': 1,
  DB: 1,
  D: 2,
  'D#': 3,
  EB: 3,
  E: 4,
  F: 5,
  'F#': 6,
  GB: 6,
  G: 7,
  'G#': 8,
  AB: 8,
  A: 9,
  'A#': 10,
  BB: 10,
  B: 11,
};

export function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export function parseChordSymbolToMidi(symbol: string): number[] {
  if (typeof symbol !== 'string') return [];
  const trimmed = symbol.trim();
  if (!trimmed || /^(n|nc|none|-)$/i.test(trimmed)) return [];

  const match = trimmed.match(/^([A-Ga-g])([#b]?)(?::)?(.*)$/);
  if (!match) return [];

  const rootKey = `${match[1].toUpperCase()}${match[2] ? match[2].toUpperCase() : ''}`;
  const semitone = NOTE_SEMITONES[rootKey];
  if (semitone === undefined) return [];

  const rootMidi = 48 + semitone; // C3..B3 pad register
  const qual = match[3].trim().toLowerCase();

  if (qual === 'dim' || qual === 'dim7') {
    return [rootMidi, rootMidi + 3, rootMidi + 6];
  }
  if (qual === 'aug' || qual === '+') {
    return [rootMidi, rootMidi + 4, rootMidi + 8];
  }
  if (qual === 'sus2') {
    return [rootMidi, rootMidi + 2, rootMidi + 7];
  }
  if (qual === 'sus4' || qual === 'sus') {
    return [rootMidi, rootMidi + 5, rootMidi + 7];
  }
  if (qual.startsWith('min7') || qual === 'm7') {
    return [rootMidi, rootMidi + 3, rootMidi + 7, rootMidi + 10];
  }
  if (qual.startsWith('min') || (qual.startsWith('m') && !qual.startsWith('maj'))) {
    return [rootMidi, rootMidi + 3, rootMidi + 7];
  }
  if (qual.startsWith('maj7')) {
    return [rootMidi, rootMidi + 4, rootMidi + 7, rootMidi + 11];
  }
  if (qual === '7' || qual === 'dom7') {
    return [rootMidi, rootMidi + 4, rootMidi + 7, rootMidi + 10];
  }
  return [rootMidi, rootMidi + 4, rootMidi + 7];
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
