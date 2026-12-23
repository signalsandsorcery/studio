/**
 * Built-in Web Audio polyphonic synthesizer voice renderer (Option 2).
 * Plays real, distinct presets from src/shared/audio/webSynthPresets.ts using
 * detuned dual oscillators, resonant BiquadFilter envelope, smooth ADSR, optional vibrato,
 * headroom scaling for chords, and automatic node cleanup on voice completion.
 */

import { midiToFreq } from '../../music-engine/music-theory-constants';
import {
  getWebSynthPresetById,
  resolveDefaultWebSynthPreset,
  type WebSynthPreset,
} from '../../shared/audio/webSynthPresets';

export interface WebSynthActiveSource {
  stop?: (when?: number) => void;
  disconnect?: () => void;
  onended?: (() => void) | null;
}

function clampFinite(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

export function playWebSynthNote(opts: {
  ctx: BaseAudioContext | null;
  out: AudioNode | null;
  preset: WebSynthPreset;
  midiNote: number;
  velocity?: number;
  when: number;
  durationSec: number;
  gainScale?: number;
  /** -1 left to 1 right. */
  pan?: number;
  trackSource?: (src: WebSynthActiveSource, extras?: WebSynthActiveSource[]) => void;
}): number {
  const { ctx, out, preset, midiNote, velocity = 0.85, when, durationSec, gainScale = 1, pan = 0, trackSource } = opts;
  if (!ctx || !out || !Number.isFinite(when) || when < 0 || durationSec <= 0 || gainScale <= 0) {
    return 0;
  }

  const safeMidi = clampFinite(midiNote, 12, 108, 60);
  const safeVel = clampFinite(velocity, 0.05, 1.0, 0.85);
  const attack = clampFinite(preset.attack, 0.002, 1.5, 0.01);
  const decay = clampFinite(preset.decay, 0.01, 2.0, 0.2);
  const sustain = clampFinite(preset.sustain, 0.001, 1.0, 0.5);
  const release = clampFinite(preset.release, 0.02, 2.5, 0.2);
  const baseFreq = midiToFreq(safeMidi);
  const osc2Freq = midiToFreq(safeMidi + preset.osc2OctaveOffset * 12);

  const filter = ctx.createBiquadFilter();
  filter.type = preset.filterType;
  const fBase = clampFinite(preset.filterFreqHz, 80, 16000, 1600);
  const fPeak = clampFinite(fBase + preset.filterEnvAmountHz * safeVel, 80, 18000, fBase);
  filter.Q.setValueAtTime(clampFinite(preset.filterQ, 0.2, 14, 1), when);
  filter.frequency.setValueAtTime(fBase, when);
  filter.frequency.linearRampToValueAtTime(fPeak, when + Math.min(attack, durationSec * 0.5));
  filter.frequency.exponentialRampToValueAtTime(
    Math.max(80, fBase),
    when + Math.min(attack + decay, durationSec + release * 0.5),
  );

  const envGain = ctx.createGain();
  const peakGain = Math.max(0.001, clampFinite(preset.gain, 0.02, 0.8, 0.25) * safeVel * gainScale);
  const sustainGain = Math.max(0.0005, peakGain * sustain);
  const attackEnd = when + Math.min(attack, durationSec * 0.8);
  const decayEnd = Math.min(when + durationSec, attackEnd + decay);
  const releaseStart = Math.max(attackEnd, when + durationSec);
  const stopAt = releaseStart + release;

  envGain.gain.setValueAtTime(0.0001, when);
  envGain.gain.linearRampToValueAtTime(peakGain, attackEnd);
  envGain.gain.exponentialRampToValueAtTime(sustainGain, Math.max(attackEnd + 0.001, decayEnd));
  envGain.gain.setValueAtTime(sustainGain, releaseStart);
  envGain.gain.exponentialRampToValueAtTime(0.0001, Math.max(releaseStart + 0.01, stopAt));

  filter.connect(envGain);
  const side = clampFinite(pan, -1, 1, 0);
  const panner = side !== 0 && typeof ctx.createStereoPanner === 'function' ? ctx.createStereoPanner() : null;
  if (panner) {
    panner.pan.value = side;
    envGain.connect(panner);
    panner.connect(out);
  } else {
    envGain.connect(out);
  }

  const osc1 = ctx.createOscillator();
  osc1.type = preset.osc1Type;
  osc1.frequency.setValueAtTime(baseFreq, when);
  osc1.connect(filter);

  const osc2 = ctx.createOscillator();
  const osc2Gain = ctx.createGain();
  osc2.type = preset.osc2Type;
  osc2.frequency.setValueAtTime(osc2Freq, when);
  if (osc2.detune && typeof osc2.detune.setValueAtTime === 'function') {
    osc2.detune.setValueAtTime(clampFinite(preset.osc2DetuneCents, -100, 100, 0), when);
  }
  osc2Gain.gain.setValueAtTime(clampFinite(preset.osc2Mix, 0, 1, 0.35), when);
  osc2.connect(osc2Gain);
  osc2Gain.connect(filter);

  const extras: WebSynthActiveSource[] = [
    osc2 as unknown as WebSynthActiveSource,
    osc2Gain as unknown as WebSynthActiveSource,
    filter as unknown as WebSynthActiveSource,
    envGain as unknown as WebSynthActiveSource,
    ...(panner ? [panner as unknown as WebSynthActiveSource] : []),
  ];

  let lfo: OscillatorNode | null = null;
  if (preset.vibratoHz && preset.vibratoDepthCents) {
    lfo = ctx.createOscillator();
    const lfoGain = ctx.createGain();
    lfo.type = 'sine';
    lfo.frequency.setValueAtTime(clampFinite(preset.vibratoHz, 0.5, 12, 4.5), when);
    lfoGain.gain.setValueAtTime(clampFinite(preset.vibratoDepthCents, 1, 40, 6), when);
    lfo.connect(lfoGain);
    if (osc1.detune) lfoGain.connect(osc1.detune);
    if (osc2.detune) lfoGain.connect(osc2.detune);
    extras.push(lfo as unknown as WebSynthActiveSource, lfoGain as unknown as WebSynthActiveSource);
    lfo.start(when);
    lfo.stop(stopAt + 0.02);
  }

  if (trackSource) {
    trackSource(osc1 as unknown as WebSynthActiveSource, extras);
  } else {
    osc1.onended = () => {
      for (const node of [osc1, osc2, osc2Gain, filter, envGain, ...(panner ? [panner] : []), ...(lfo ? [lfo] : [])]) {
        try {
          node.disconnect();
        } catch {
          // ignore
        }
      }
    };
  }

  osc1.start(when);
  osc2.start(when);
  osc1.stop(stopAt + 0.02);
  osc2.stop(stopAt + 0.02);
  return 1;
}

export function playWebSynthChord(opts: {
  ctx: AudioContext | null;
  out: AudioNode | null;
  preset: WebSynthPreset;
  midiNotes: readonly number[];
  velocity?: number;
  when: number;
  durationSec: number;
  gainScale?: number;
  trackSource?: (src: WebSynthActiveSource, extras?: WebSynthActiveSource[]) => void;
}): number {
  const { midiNotes, gainScale = 1 } = opts;
  if (midiNotes.length === 0) return 0;
  const polyScale = gainScale / Math.sqrt(midiNotes.length);
  let scheduled = 0;
  for (const midiNote of midiNotes) {
    scheduled += playWebSynthNote({ ...opts, midiNote, gainScale: polyScale });
  }
  return scheduled;
}

export function auditionWebSynthPreset(
  ctx: AudioContext | null,
  out: AudioNode | null,
  presetId?: string | null,
): number {
  if (!ctx || !out) return 0;
  const preset = getWebSynthPresetById(presetId) ?? resolveDefaultWebSynthPreset('synth');
  const now = Number.isFinite(ctx.currentTime) && ctx.currentTime >= 0 ? ctx.currentTime : 0;
  if (preset.category === 'bass') {
    return playWebSynthNote({ ctx, out, preset, midiNote: 45, when: now, durationSec: 0.45 });
  }
  return playWebSynthChord({ ctx, out, preset, midiNotes: [60, 64, 67], when: now, durationSec: 0.65 });
}
