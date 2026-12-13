/**
 * FX Preset Definitions
 *
 * 5 presets per FX category (30 total).
 *
 * Parameter names must match the legacy engine's AutomatableParameter names
 * for each built-in plugin exactly (case-sensitive).
 *
 * Chorus & Phaser have ZERO automatable parameters — all values are set via
 * XML state (CachedValues on the plugin ValueTree).
 *
 * Values are research-backed "cliché" settings (classic studio/hardware starting
 * points). The wet/modulation effects (reverb, delay, chorus, phaser) default to
 * 30% wet — every stored mix value is <= 0.30 — and the user can adjust up from
 * there. EQ and compressor have no wet/dry blend (their slider scales processing
 * intensity), so they default to full strength via `defaultDryWet: 1.0`.
 *
 * Lives in shared/ so both main process (services) and renderer (UI) can import.
 */

import type { FxCategory, FxPresetConfig } from '../types/fx-toggle.types';

// ============================================================================
// EQ (4-Band Equaliser) — full strength by default (gain-scale slider).
// Parameter names: "Low-shelf freq", "Low-shelf gain", "Low-shelf Q",
//   "Mid freq 1", "Mid gain 1", "Mid Q 1",
//   "Mid freq 2", "Mid gain 2", "Mid Q 2",
//   "High-shelf freq", "High-shelf gain", "High-shelf Q"
// ============================================================================

const EQ_PRESETS: FxPresetConfig = {
  presets: [
    {
      name: 'Smiley',
      shortLabel: 'SM',
      params: {
        'Low-shelf freq': 80, 'Low-shelf gain': 4, 'Low-shelf Q': 0.7,
        'Mid freq 1': 500, 'Mid gain 1': -3, 'Mid Q 1': 0.8,
        'Mid freq 2': 1500, 'Mid gain 2': -3, 'Mid Q 2': 0.8,
        'High-shelf freq': 10000, 'High-shelf gain': 4, 'High-shelf Q': 0.7,
      },
    },
    {
      name: 'Vocal Presence & Air',
      shortLabel: 'VP',
      params: {
        'Low-shelf freq': 100, 'Low-shelf gain': -2, 'Low-shelf Q': 0.7,
        'Mid freq 1': 300, 'Mid gain 1': -3, 'Mid Q 1': 1.0,
        'Mid freq 2': 4000, 'Mid gain 2': 3.5, 'Mid Q 2': 0.9,
        'High-shelf freq': 11000, 'High-shelf gain': 3, 'High-shelf Q': 0.7,
      },
    },
    {
      name: 'Telephone',
      shortLabel: 'TL',
      params: {
        'Low-shelf freq': 400, 'Low-shelf gain': -20, 'Low-shelf Q': 0.7,
        'Mid freq 1': 1500, 'Mid gain 1': 6, 'Mid Q 1': 1.2,
        'Mid freq 2': 3000, 'Mid gain 2': 3, 'Mid Q 2': 2.0,
        'High-shelf freq': 5000, 'High-shelf gain': -20, 'High-shelf Q': 0.7,
      },
    },
    {
      name: 'Warmth',
      shortLabel: 'WM',
      params: {
        'Low-shelf freq': 100, 'Low-shelf gain': 2, 'Low-shelf Q': 0.7,
        'Mid freq 1': 200, 'Mid gain 1': 3, 'Mid Q 1': 0.8,
        'Mid freq 2': 5000, 'Mid gain 2': -2, 'Mid Q 2': 0.8,
        'High-shelf freq': 11000, 'High-shelf gain': -2, 'High-shelf Q': 0.7,
      },
    },
    {
      name: 'De-Mud / Clarity',
      shortLabel: 'DM',
      params: {
        'Low-shelf freq': 60, 'Low-shelf gain': -2, 'Low-shelf Q': 0.7,
        'Mid freq 1': 350, 'Mid gain 1': -4, 'Mid Q 1': 1.2,
        'Mid freq 2': 4000, 'Mid gain 2': 2, 'Mid Q 2': 0.9,
        'High-shelf freq': 12000, 'High-shelf gain': 2, 'High-shelf Q': 0.7,
      },
    },
  ],
  mixParamName: null,
  mixInterpolation: 'gain-scale',
  defaultDryWet: 1.0,
};

// ============================================================================
// Compressor — full strength by default (ratio-scale slider).
// Threshold is linear gain (0.01–1.0), NOT dB (= 10^(dB/20)).
// Ratio is inverted (param = 1 / displayed ratio; 0 = infinity, 0.95 ≈ 1:1).
// Attack/Release in ms. Output in dB.
// ============================================================================

const COMPRESSOR_PRESETS: FxPresetConfig = {
  presets: [
    {
      name: 'Vocal Leveler',
      shortLabel: 'VL',
      // -14 dB threshold, 3:1, medium attack — lets consonants through, then levels.
      params: { 'Threshold': 0.2, 'Ratio': 0.333, 'Attack': 18.0, 'Release': 180.0, 'Output': 3.0 },
    },
    {
      name: 'Drum Punch',
      shortLabel: 'DP',
      // -12 dB, 4:1, ~10 ms attack lets the transient bite before clamping (not a smash).
      params: { 'Threshold': 0.251, 'Ratio': 0.25, 'Attack': 10.0, 'Release': 100.0, 'Output': 2.0 },
    },
    {
      name: 'Bus Glue',
      shortLabel: 'BG',
      // -18 dB, 2:1, slow ~30 ms attack — classic SSL-style ~2 dB master-bus glue.
      params: { 'Threshold': 0.126, 'Ratio': 0.5, 'Attack': 30.0, 'Release': 200.0, 'Output': 2.0 },
    },
    {
      name: 'Bass Control',
      shortLabel: 'BC',
      // -15 dB, 4:1, fast attack — tightens low end, evens plucked-note levels.
      params: { 'Threshold': 0.178, 'Ratio': 0.25, 'Attack': 6.0, 'Release': 150.0, 'Output': 3.0 },
    },
    {
      name: 'Limiter / Safety',
      shortLabel: 'LM',
      // -3 dB, ~∞:1 brickwall, fastest attack — peak protection / ceiling, not tone.
      params: { 'Threshold': 0.708, 'Ratio': 0.05, 'Attack': 0.3, 'Release': 50.0, 'Output': 0.0 },
    },
  ],
  mixParamName: null,
  mixInterpolation: 'ratio-scale',
  defaultDryWet: 1.0,
};

// ============================================================================
// Chorus — ZERO automatable params. ALL values via xmlStateParams.
// XML attributes: depthMs, speedHz, width, mixProportion (mixProportion <= 0.30).
// ============================================================================

const CHORUS_PRESETS: FxPresetConfig = {
  presets: [
    {
      name: 'Subtle Thickener',
      shortLabel: 'TH',
      params: {},
      xmlStateParams: { depthMs: 1.0, speedHz: 0.4, width: 0.35, mixProportion: 0.12 },
    },
    {
      name: '80s Dimension-D',
      shortLabel: 'D2',
      params: {},
      xmlStateParams: { depthMs: 2.5, speedHz: 0.35, width: 1.0, mixProportion: 0.3 },
    },
    {
      name: 'Juno Warm',
      shortLabel: 'JU',
      params: {},
      xmlStateParams: { depthMs: 3.5, speedHz: 0.5, width: 0.85, mixProportion: 0.25 },
    },
    {
      name: 'Leslie Shimmer',
      shortLabel: 'LS',
      params: {},
      xmlStateParams: { depthMs: 4.0, speedHz: 6.0, width: 0.9, mixProportion: 0.28 },
    },
    {
      name: 'Seasick Wobble',
      shortLabel: 'SK',
      params: {},
      xmlStateParams: { depthMs: 8.0, speedHz: 0.3, width: 0.6, mixProportion: 0.3 },
    },
  ],
  mixParamName: null,
  mixXmlAttr: 'mixProportion',
  mixInterpolation: 'direct',
  defaultDryWet: 0.3,
};

// ============================================================================
// Phaser — ZERO automatable params. ALL values via xmlStateParams.
// XML attributes: depth, rate, feedback.
// Phaser has no native mix param. `depth` stores the FULL intended sweep and is
// used as the wet proxy: the UI dryWet 0→1 scales depth from 0 to the stored
// value, so wetness comes from `defaultDryWet` (0.30), not a stored proportion.
// ============================================================================

const PHASER_PRESETS: FxPresetConfig = {
  presets: [
    {
      name: 'Phase 90',
      shortLabel: 'P9',
      params: {},
      xmlStateParams: { depth: 3.0, rate: 0.5, feedback: 0.2 },
    },
    {
      name: 'Funky Quack',
      shortLabel: 'FQ',
      params: {},
      xmlStateParams: { depth: 5.5, rate: 3.5, feedback: 0.8 },
    },
    {
      name: 'Jet Plane',
      shortLabel: 'JT',
      params: {},
      xmlStateParams: { depth: 8.0, rate: 0.15, feedback: 0.85 },
    },
    {
      name: 'Pad Shimmer',
      shortLabel: 'PS',
      params: {},
      xmlStateParams: { depth: 2.0, rate: 0.2, feedback: 0.15 },
    },
    {
      name: 'Resonant Classic',
      shortLabel: 'RC',
      params: {},
      xmlStateParams: { depth: 4.5, rate: 0.7, feedback: 0.6 },
    },
  ],
  mixParamName: null,
  mixXmlAttr: 'depth',
  mixInterpolation: 'direct',
  defaultDryWet: 0.3,
};

// ============================================================================
// Delay (4 BPM-synced via noteMultiplier, 1 fixed via fixedLengthMs).
// Feedback is in dB (range -30 to 0). 0 dB = infinite, -6 dB ≈ 4 echoes.
// Mix proportion <= 0.30.
// ============================================================================

const DELAY_PRESETS: FxPresetConfig = {
  presets: [
    {
      name: 'Slapback',
      shortLabel: 'SB',
      fixedLengthMs: 110,
      params: { 'Feedback': -20.0, 'Mix proportion': 0.22 },
    },
    {
      name: 'Quarter Echo',
      shortLabel: 'QE',
      noteMultiplier: 1.0,
      params: { 'Feedback': -9.0, 'Mix proportion': 0.2 },
    },
    {
      name: 'The Edge',
      shortLabel: 'TE',
      noteMultiplier: 0.75, // dotted-eighth (3/16)
      params: { 'Feedback': -12.0, 'Mix proportion': 0.2 },
    },
    {
      name: 'Eighth Rhythm',
      shortLabel: 'ER',
      noteMultiplier: 0.5,
      params: { 'Feedback': -8.0, 'Mix proportion': 0.18 },
    },
    {
      name: 'Dub Wash',
      shortLabel: 'DW',
      noteMultiplier: 0.5,
      params: { 'Feedback': -3.0, 'Mix proportion': 0.28 },
    },
  ],
  mixParamName: 'Mix proportion',
  mixInterpolation: 'direct',
  defaultDryWet: 0.3,
};

// ============================================================================
// Reverb (all automatable). Wet Level <= 0.30; higher Dry Level keeps the
// source up front so the reverb sits behind it.
// ============================================================================

const REVERB_PRESETS: FxPresetConfig = {
  presets: [
    {
      name: 'Drum Room',
      shortLabel: 'DR',
      params: { 'Room Size': 0.2, 'Damping': 0.25, 'Wet Level': 0.14, 'Dry Level': 0.85, 'Width': 0.8 },
    },
    {
      name: 'Vocal Plate',
      shortLabel: 'VP',
      params: { 'Room Size': 0.4, 'Damping': 0.85, 'Wet Level': 0.22, 'Dry Level': 0.8, 'Width': 1.0 },
    },
    {
      name: 'Warm Hall',
      shortLabel: 'WH',
      params: { 'Room Size': 0.8, 'Damping': 0.6, 'Wet Level': 0.2, 'Dry Level': 0.75, 'Width': 1.0 },
    },
    {
      name: 'Studio Chamber',
      shortLabel: 'SC',
      params: { 'Room Size': 0.45, 'Damping': 0.3, 'Wet Level': 0.18, 'Dry Level': 0.85, 'Width': 0.9 },
    },
    {
      name: 'Cathedral',
      shortLabel: 'CT',
      params: { 'Room Size': 1.0, 'Damping': 0.12, 'Wet Level': 0.28, 'Dry Level': 0.7, 'Width': 1.0 },
    },
  ],
  mixParamName: 'Wet Level',
  mixInterpolation: 'direct',
  defaultDryWet: 0.3,
};

// ============================================================================
// Export
// ============================================================================

/** All preset configs keyed by FX category */
export const FX_PRESET_CONFIGS: Record<FxCategory, FxPresetConfig> = {
  eq: EQ_PRESETS,
  compressor: COMPRESSOR_PRESETS,
  chorus: CHORUS_PRESETS,
  phaser: PHASER_PRESETS,
  delay: DELAY_PRESETS,
  reverb: REVERB_PRESETS,
};
