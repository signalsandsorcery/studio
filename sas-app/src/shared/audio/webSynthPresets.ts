/**
 * Curated built-in Web Audio poly-synth preset bank (zero-Node, shared metadata).
 * Gives Web Studio immediate, distinct, musical playback across all generator panels
 * (Bass, Lead/Synth, Pad, Keys/Instruments, Pluck/Arp, Ensemble/Strings) with zero downloads.
 */

export type WebSynthCategory = 'bass' | 'lead' | 'pad' | 'keys' | 'arp' | 'ensemble';

export type WebSynthOscType = 'sine' | 'triangle' | 'sawtooth' | 'square';

export interface WebSynthPreset {
  id: string;
  name: string;
  category: WebSynthCategory;
  description: string;
  osc1Type: WebSynthOscType;
  osc2Type: WebSynthOscType;
  osc2DetuneCents: number;
  osc2OctaveOffset: number;
  osc2Mix: number;
  filterType: 'lowpass' | 'bandpass' | 'highpass';
  filterFreqHz: number;
  filterQ: number;
  filterEnvAmountHz: number;
  attack: number;
  decay: number;
  sustain: number;
  release: number;
  gain: number;
  vibratoHz?: number;
  vibratoDepthCents?: number;
}

export const WEB_SYNTH_CATEGORIES: readonly WebSynthCategory[] = [
  'bass',
  'lead',
  'pad',
  'keys',
  'arp',
  'ensemble',
];

export const WEB_SYNTH_PRESETS: readonly WebSynthPreset[] = [
  // Bass
  {
    id: 'bass-sub-sine',
    name: 'Sub Sine Bass',
    category: 'bass',
    description: 'Deep rounded sine sub with gentle triangle upper harmonic.',
    osc1Type: 'sine',
    osc2Type: 'triangle',
    osc2DetuneCents: 0,
    osc2OctaveOffset: 1,
    osc2Mix: 0.22,
    filterType: 'lowpass',
    filterFreqHz: 260,
    filterQ: 0.9,
    filterEnvAmountHz: 180,
    attack: 0.008,
    decay: 0.16,
    sustain: 0.72,
    release: 0.12,
    gain: 0.48,
  },
  {
    id: 'bass-acid-saw',
    name: 'Acid Saw Bass',
    category: 'bass',
    description: 'Punchy resonant dual-saw bassline with snappy filter envelope.',
    osc1Type: 'sawtooth',
    osc2Type: 'square',
    osc2DetuneCents: -7,
    osc2OctaveOffset: -1,
    osc2Mix: 0.35,
    filterType: 'lowpass',
    filterFreqHz: 320,
    filterQ: 5.5,
    filterEnvAmountHz: 1400,
    attack: 0.005,
    decay: 0.18,
    sustain: 0.32,
    release: 0.09,
    gain: 0.32,
  },
  {
    id: 'bass-funky-pluck',
    name: 'Funky Pluck Bass',
    category: 'bass',
    description: 'Tight percussive funk bass with bright attack transient.',
    osc1Type: 'triangle',
    osc2Type: 'sawtooth',
    osc2DetuneCents: 4,
    osc2OctaveOffset: 0,
    osc2Mix: 0.45,
    filterType: 'lowpass',
    filterFreqHz: 420,
    filterQ: 2.2,
    filterEnvAmountHz: 1100,
    attack: 0.004,
    decay: 0.13,
    sustain: 0.22,
    release: 0.08,
    gain: 0.38,
  },

  // Lead
  {
    id: 'lead-analog-saw',
    name: 'Analog Saw Lead',
    category: 'lead',
    description: 'Classic detuned dual-saw lead with subtle vibrato.',
    osc1Type: 'sawtooth',
    osc2Type: 'sawtooth',
    osc2DetuneCents: 11,
    osc2OctaveOffset: 0,
    osc2Mix: 0.6,
    filterType: 'lowpass',
    filterFreqHz: 2400,
    filterQ: 2.0,
    filterEnvAmountHz: 1800,
    attack: 0.015,
    decay: 0.2,
    sustain: 0.68,
    release: 0.22,
    gain: 0.22,
    vibratoHz: 5.2,
    vibratoDepthCents: 6,
  },
  {
    id: 'lead-bright-square',
    name: 'Bright Square Lead',
    category: 'lead',
    description: 'Retro hollow square lead with crisp melodic edge.',
    osc1Type: 'square',
    osc2Type: 'sawtooth',
    osc2DetuneCents: -8,
    osc2OctaveOffset: 1,
    osc2Mix: 0.25,
    filterType: 'lowpass',
    filterFreqHz: 2800,
    filterQ: 1.5,
    filterEnvAmountHz: 900,
    attack: 0.01,
    decay: 0.18,
    sustain: 0.62,
    release: 0.16,
    gain: 0.18,
  },
  {
    id: 'lead-soft-sine',
    name: 'Soft Sine Lead',
    category: 'lead',
    description: 'Smooth flute-like mono lead for mellow toplines.',
    osc1Type: 'sine',
    osc2Type: 'triangle',
    osc2DetuneCents: 3,
    osc2OctaveOffset: 1,
    osc2Mix: 0.18,
    filterType: 'lowpass',
    filterFreqHz: 1900,
    filterQ: 0.7,
    filterEnvAmountHz: 400,
    attack: 0.03,
    decay: 0.15,
    sustain: 0.78,
    release: 0.28,
    gain: 0.28,
    vibratoHz: 4.5,
    vibratoDepthCents: 8,
  },

  // Pad
  {
    id: 'pad-warm-analog',
    name: 'Warm Analog Pad',
    category: 'pad',
    description: 'Lush detuned saw/triangle pad with slow filter bloom.',
    osc1Type: 'sawtooth',
    osc2Type: 'triangle',
    osc2DetuneCents: 9,
    osc2OctaveOffset: 0,
    osc2Mix: 0.75,
    filterType: 'lowpass',
    filterFreqHz: 950,
    filterQ: 1.1,
    filterEnvAmountHz: 750,
    attack: 0.22,
    decay: 0.45,
    sustain: 0.76,
    release: 0.55,
    gain: 0.16,
    vibratoHz: 3.2,
    vibratoDepthCents: 5,
  },
  {
    id: 'pad-shimmer-air',
    name: 'Shimmer Air Pad',
    category: 'pad',
    description: 'Airy octave-layered pad for spacious chords.',
    osc1Type: 'triangle',
    osc2Type: 'sine',
    osc2DetuneCents: -6,
    osc2OctaveOffset: 1,
    osc2Mix: 0.55,
    filterType: 'lowpass',
    filterFreqHz: 2200,
    filterQ: 0.8,
    filterEnvAmountHz: 600,
    attack: 0.3,
    decay: 0.5,
    sustain: 0.7,
    release: 0.7,
    gain: 0.18,
  },
  {
    id: 'pad-dark-tape',
    name: 'Dark Tape Pad',
    category: 'pad',
    description: 'Muted lo-fi tape pad with warm gentle wobble.',
    osc1Type: 'sawtooth',
    osc2Type: 'sawtooth',
    osc2DetuneCents: -13,
    osc2OctaveOffset: 0,
    osc2Mix: 0.65,
    filterType: 'lowpass',
    filterFreqHz: 620,
    filterQ: 1.4,
    filterEnvAmountHz: 380,
    attack: 0.25,
    decay: 0.4,
    sustain: 0.65,
    release: 0.6,
    gain: 0.18,
    vibratoHz: 2.1,
    vibratoDepthCents: 11,
  },

  // Keys
  {
    id: 'keys-warm-ep',
    name: 'Warm Electric Piano',
    category: 'keys',
    description: 'Soft bell-attack tine EP for neo-soul and funk chords.',
    osc1Type: 'sine',
    osc2Type: 'triangle',
    osc2DetuneCents: 2,
    osc2OctaveOffset: 1,
    osc2Mix: 0.32,
    filterType: 'lowpass',
    filterFreqHz: 1850,
    filterQ: 0.8,
    filterEnvAmountHz: 1100,
    attack: 0.008,
    decay: 0.42,
    sustain: 0.36,
    release: 0.34,
    gain: 0.28,
  },
  {
    id: 'keys-glass-fm',
    name: 'Glass FM Keys',
    category: 'keys',
    description: 'Crisp glassy octave keys with sparkling decay.',
    osc1Type: 'triangle',
    osc2Type: 'sine',
    osc2DetuneCents: 5,
    osc2OctaveOffset: 2,
    osc2Mix: 0.28,
    filterType: 'lowpass',
    filterFreqHz: 3400,
    filterQ: 1.0,
    filterEnvAmountHz: 1200,
    attack: 0.005,
    decay: 0.36,
    sustain: 0.25,
    release: 0.32,
    gain: 0.24,
  },
  {
    id: 'keys-lofi-rhodes',
    name: 'Lo-Fi Rhodes',
    category: 'keys',
    description: 'Mellow detuned keys with gentle pitch drift.',
    osc1Type: 'sine',
    osc2Type: 'triangle',
    osc2DetuneCents: -5,
    osc2OctaveOffset: 0,
    osc2Mix: 0.4,
    filterType: 'lowpass',
    filterFreqHz: 1150,
    filterQ: 0.9,
    filterEnvAmountHz: 480,
    attack: 0.012,
    decay: 0.48,
    sustain: 0.4,
    release: 0.4,
    gain: 0.28,
    vibratoHz: 3.8,
    vibratoDepthCents: 7,
  },

  // Arp / Pluck
  {
    id: 'arp-crystal-pluck',
    name: 'Crystal Pluck',
    category: 'arp',
    description: 'Snappy bright pluck ideal for 16th-note arpeggios.',
    osc1Type: 'triangle',
    osc2Type: 'sawtooth',
    osc2DetuneCents: 6,
    osc2OctaveOffset: 1,
    osc2Mix: 0.38,
    filterType: 'lowpass',
    filterFreqHz: 1200,
    filterQ: 2.4,
    filterEnvAmountHz: 2600,
    attack: 0.004,
    decay: 0.16,
    sustain: 0.12,
    release: 0.14,
    gain: 0.26,
  },
  {
    id: 'arp-retro-pulse',
    name: 'Retro Arp Pulse',
    category: 'arp',
    description: 'Punchy synthwave square arp with tight decay.',
    osc1Type: 'square',
    osc2Type: 'sawtooth',
    osc2DetuneCents: -5,
    osc2OctaveOffset: 0,
    osc2Mix: 0.42,
    filterType: 'lowpass',
    filterFreqHz: 950,
    filterQ: 2.8,
    filterEnvAmountHz: 1900,
    attack: 0.004,
    decay: 0.14,
    sustain: 0.16,
    release: 0.1,
    gain: 0.2,
  },
  {
    id: 'arp-muted-kalimba',
    name: 'Muted Kalimba',
    category: 'arp',
    description: 'Warm wooden mallet pluck with organic short release.',
    osc1Type: 'sine',
    osc2Type: 'triangle',
    osc2DetuneCents: 0,
    osc2OctaveOffset: 1,
    osc2Mix: 0.26,
    filterType: 'lowpass',
    filterFreqHz: 1600,
    filterQ: 1.2,
    filterEnvAmountHz: 950,
    attack: 0.003,
    decay: 0.2,
    sustain: 0.08,
    release: 0.16,
    gain: 0.32,
  },

  // Ensemble / Strings
  {
    id: 'ensemble-warm-strings',
    name: 'Warm String Section',
    category: 'ensemble',
    description: 'Detuned saw string ensemble with bowed attack.',
    osc1Type: 'sawtooth',
    osc2Type: 'sawtooth',
    osc2DetuneCents: 14,
    osc2OctaveOffset: 0,
    osc2Mix: 0.72,
    filterType: 'lowpass',
    filterFreqHz: 1500,
    filterQ: 0.9,
    filterEnvAmountHz: 650,
    attack: 0.18,
    decay: 0.35,
    sustain: 0.78,
    release: 0.48,
    gain: 0.15,
    vibratoHz: 4.8,
    vibratoDepthCents: 6,
  },
  {
    id: 'ensemble-brass-swell',
    name: 'Brass Swell',
    category: 'ensemble',
    description: 'Bold analog brass swell with rising filter cutoff.',
    osc1Type: 'sawtooth',
    osc2Type: 'square',
    osc2DetuneCents: 8,
    osc2OctaveOffset: 0,
    osc2Mix: 0.4,
    filterType: 'lowpass',
    filterFreqHz: 780,
    filterQ: 1.8,
    filterEnvAmountHz: 2100,
    attack: 0.09,
    decay: 0.28,
    sustain: 0.72,
    release: 0.26,
    gain: 0.18,
  },
  {
    id: 'ensemble-soft-choir',
    name: 'Soft Choir Pad',
    category: 'ensemble',
    description: 'Airy formant-inspired choir pad for harmonic layers.',
    osc1Type: 'triangle',
    osc2Type: 'sawtooth',
    osc2DetuneCents: -9,
    osc2OctaveOffset: 0,
    osc2Mix: 0.35,
    filterType: 'bandpass',
    filterFreqHz: 1050,
    filterQ: 1.6,
    filterEnvAmountHz: 350,
    attack: 0.26,
    decay: 0.4,
    sustain: 0.75,
    release: 0.55,
    gain: 0.24,
    vibratoHz: 4.2,
    vibratoDepthCents: 5,
  },
];

export function getWebSynthPresetCategories(): string[] {
  return [...WEB_SYNTH_CATEGORIES];
}

export function getWebSynthPresets(category?: string | null): WebSynthPreset[] {
  if (!category || !category.trim()) return [...WEB_SYNTH_PRESETS];
  const norm = category.trim().toLowerCase();
  return WEB_SYNTH_PRESETS.filter((p) => p.category === norm);
}

export function getWebSynthPresetById(id?: string | null): WebSynthPreset | null {
  if (!id || !id.trim()) return null;
  const norm = id.trim().toLowerCase();
  return WEB_SYNTH_PRESETS.find((p) => p.id === norm || p.name.toLowerCase() === norm) ?? null;
}

export function resolveDefaultWebSynthPreset(pluginId?: string | null, role?: string | null): WebSynthPreset {
  const hay = `${pluginId ?? ''} ${role ?? ''}`.toLowerCase();
  if (hay.includes('bass')) return WEB_SYNTH_PRESETS[2]; // Funky Pluck Bass
  if (hay.includes('arp') || hay.includes('pluck')) return WEB_SYNTH_PRESETS[12]; // Crystal Pluck
  if (hay.includes('ensemble') || hay.includes('string') || hay.includes('brass')) return WEB_SYNTH_PRESETS[15]; // Warm String Section
  if (hay.includes('pad') || hay.includes('ambient')) return WEB_SYNTH_PRESETS[6]; // Warm Analog Pad
  if (hay.includes('instrument') || hay.includes('key') || hay.includes('piano') || hay.includes('rhodes')) {
    return WEB_SYNTH_PRESETS[9]; // Warm Electric Piano
  }
  return WEB_SYNTH_PRESETS[3]; // Analog Saw Lead
}
