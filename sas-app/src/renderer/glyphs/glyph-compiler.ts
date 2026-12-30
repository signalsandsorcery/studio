/**
 * Deterministic Runepact Glyph Compiler for Studio / Web Lab
 *
 * Pure, zero-dependency, O(tracks + chords) compiler mapping Lab `Scene`, `LoopTrack[]`,
 * and `AudioTrack[]` into semantic Arcane Puzzle Lock & Transition Glyph recipes:
 *   1. Key & Mode      -> Camelot 12-hue wheel + Major sun-star vs Minor diamond keystone
 *   2. Time Signature  -> Outer sacred polygon + clockwise perimeter beat pillars (4, 3, 6, 5, 7)
 *   3. Chord Timeline  -> Articulated bronze harmony shutters + harmonic tension warmth
 *   4. Track Roles     -> Additive concentric mechanisms (1 active role zone per track family)
 *   5. Patch Hash      -> FNV-1a deterministic waveform teeth ('saw'|'square'|'sine'|'fm') + 8-bit rune mask
 */

import type { AudioTrack, LoopTrack, Scene } from '../../music-engine/models/LoopProject';
import { chordSlotToString, collapseSlotRuns } from '../../shared/utils/chord-grid';

export type GlyphRole = 'kick_core' | 'perc_orbit' | 'bass_coil' | 'pad_halo' | 'lead_crown';
export type PatchWave = 'saw' | 'square' | 'sine' | 'fm';

export interface CompiledChordSector {
  symbol: string;
  tension: number; // 0..1
}

export interface CompiledGlyphPart {
  role: GlyphRole;
  trackCount: number;
  patchHash: number;
  patchNotchMask: number; // 8-bit binary rune studs
  patchWave: PatchWave;
  density: number; // 0..1
  teeth: number;
}

export interface CompiledLabGlyph {
  kind: 'scene' | 'transition';
  sceneId: string;
  label: string;
  digest: string;
  camelotCode: string;
  hueDeg: number;
  secondaryHueDeg: number; // Used by transition glyphs (from -> to hue blend)
  isMajor: boolean;
  timeSignature: string;
  meterPillars: number;
  meterAccents: number[];
  bars: number;
  chords: CompiledChordSector[];
  parts: CompiledGlyphPart[];
  sparseness: number; // 0..1 (open air gaps vs heavy solid plates)
  intensity: number;  // 0..1 (perimeter corona spikes & escapement rate)
  energy: number;     // 0..1
  transitionKind: 'bridge' | 'crossfade' | 'cut';
}

const CAMELOT_MAP: Record<string, { code: string; hue: number; major: boolean }> = {
  'Ab:minor': { code: '1A', hue: 175, major: false },
  'G#:minor': { code: '1A', hue: 175, major: false },
  'B:major':  { code: '1B', hue: 175, major: true },
  'Eb:minor': { code: '2A', hue: 148, major: false },
  'D#:minor': { code: '2A', hue: 148, major: false },
  'F#:major': { code: '2B', hue: 148, major: true },
  'Gb:major': { code: '2B', hue: 148, major: true },
  'Bb:minor': { code: '3A', hue: 120, major: false },
  'A#:minor': { code: '3A', hue: 120, major: false },
  'Db:major': { code: '3B', hue: 120, major: true },
  'C#:major': { code: '3B', hue: 120, major: true },
  'F:minor':  { code: '4A', hue: 192, major: false },
  'Ab:major': { code: '4B', hue: 192, major: true },
  'G#:major': { code: '4B', hue: 192, major: true },
  'C:minor':  { code: '5A', hue: 212, major: false },
  'Eb:major': { code: '5B', hue: 212, major: true },
  'D#:major': { code: '5B', hue: 212, major: true },
  'G:minor':  { code: '6A', hue: 238, major: false },
  'Bb:major': { code: '6B', hue: 238, major: true },
  'A#:major': { code: '6B', hue: 238, major: true },
  'D:minor':  { code: '7A', hue: 268, major: false },
  'F:major':  { code: '7B', hue: 268, major: true },
  'A:minor':  { code: '8A', hue: 296, major: false },
  'C:major':  { code: '8B', hue: 296, major: true },
  'E:minor':  { code: '9A', hue: 326, major: false },
  'G:major':  { code: '9B', hue: 326, major: true },
  'B:minor':  { code: '10A', hue: 354, major: false },
  'D:major':  { code: '10B', hue: 354, major: true },
  'F#:minor': { code: '11A', hue: 26, major: false },
  'Gb:minor': { code: '11A', hue: 26, major: false },
  'A:major':  { code: '11B', hue: 26, major: true },
  'Db:minor': { code: '12A', hue: 52, major: false },
  'C#:minor': { code: '12A', hue: 52, major: false },
  'E:major':  { code: '12B', hue: 52, major: true },
};

export function fnv1aHash(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function resolveCamelotFromKey(tonic?: string | null, mode?: string | null, fallbackSeed = 'scene'): {
  code: string;
  hue: number;
  major: boolean;
} {
  if (tonic) {
    const cleanTonic = tonic.trim().replace('♭', 'b').replace('♯', '#');
    const isMajorLike = mode === 'major' || mode === 'lydian' || mode === 'mixolydian';
    const lookup = `${cleanTonic}:${isMajorLike ? 'major' : 'minor'}`;
    if (CAMELOT_MAP[lookup]) return CAMELOT_MAP[lookup];
  }
  const h = fnv1aHash(fallbackSeed);
  const num = (h % 12) + 1;
  const major = (h & 1) === 1;
  return { code: `${num}${major ? 'B' : 'A'}`, hue: (num * 30) % 360, major };
}

export function parseMeterPillars(timeSignature?: string | null): {
  label: string;
  pillars: number;
  accents: number[];
} {
  const raw = (timeSignature || '4/4').trim();
  const [numStr] = raw.split('/');
  const num = Math.max(2, Math.min(12, parseInt(numStr || '4', 10) || 4));
  if (num === 3) return { label: raw, pillars: 3, accents: [0] };
  if (num === 5) return { label: raw, pillars: 5, accents: [0, 3] };
  if (num === 6) return { label: raw, pillars: 6, accents: [0, 3] };
  if (num === 7) return { label: raw, pillars: 7, accents: [0, 2, 4] };
  if (num >= 9 && num % 3 === 0) return { label: raw, pillars: Math.min(9, num), accents: [0, 3, 6] };
  return { label: raw, pillars: num <= 8 ? num : 4, accents: num === 4 ? [0, 2] : [0] };
}

function scoreChordTension(symbol: string): number {
  const s = symbol.toLowerCase();
  if (s.includes('alt') || s.includes('dim') || s.includes('b9') || s.includes('#9') || s.includes('#11')) return 0.88;
  if (s.includes('aug') || s.includes('sus') || (s.includes('7') && !s.includes('maj7') && !s.includes('min7') && !s.includes('m7'))) return 0.68;
  if (s.includes('9') || s.includes('11') || s.includes('13')) return 0.42;
  return 0.24;
}

function inferGlyphRoleFromTrack(hint: string): GlyphRole {
  const s = hint.toLowerCase();
  if (s.includes('kick') || s.includes('808') || s.includes('drum') || s.includes('kit')) return 'kick_core';
  if (s.includes('hat') || s.includes('perc') || s.includes('snare') || s.includes('clap') || s.includes('shaker') || s.includes('cymbal') || s.includes('break')) return 'perc_orbit';
  if (s.includes('bass') || s.includes('sub') || s.includes('303')) return 'bass_coil';
  if (s.includes('lead') || s.includes('arp') || s.includes('pluck') || s.includes('solo') || s.includes('bell')) return 'lead_crown';
  return 'pad_halo';
}

function inferPatchWave(hint: string, hash: number): PatchWave {
  const s = hint.toLowerCase();
  if (s.includes('303') || s.includes('saw') || s.includes('acid') || s.includes('brass') || s.includes('supersaw')) return 'saw';
  if (s.includes('sub') || s.includes('808') || s.includes('sine') || s.includes('flute') || s.includes('warm')) return 'sine';
  if (s.includes('fm') || s.includes('bell') || s.includes('glass') || s.includes('crystal') || s.includes('pluck')) return 'fm';
  if (s.includes('square') || s.includes('pulse') || s.includes('chip') || s.includes('hollow')) return 'square';
  const waves: PatchWave[] = ['saw', 'square', 'sine', 'fm'];
  return waves[hash % waves.length];
}

const ROLE_ORDER: GlyphRole[] = ['kick_core', 'perc_orbit', 'bass_coil', 'pad_halo', 'lead_crown'];

export interface GlyphSampleHint {
  sceneId?: string;
  label: string;
}

export function compileLabSceneGlyph(
  scene: Scene,
  midiTracks: LoopTrack[] = [],
  audioTracks: AudioTrack[] = [],
  allScenes: Scene[] = [],
  sampleHints: GlyphSampleHint[] = []
): CompiledLabGlyph {
  const isTransition = scene.sceneType === 'transition';
  const tonic = scene.chordProgression?.key?.tonic ?? null;
  const mode = scene.chordProgression?.key?.mode ?? null;
  const cam = resolveCamelotFromKey(tonic, mode, scene.id);

  let secondaryHueDeg = cam.hue;
  let hueDeg = cam.hue;
  if (isTransition && allScenes.length > 0) {
    const fromSc = allScenes.find((s) => s.id === scene.transitionFromSceneId);
    const toSc = allScenes.find((s) => s.id === scene.transitionToSceneId);
    if (fromSc) {
      hueDeg = resolveCamelotFromKey(fromSc.chordProgression?.key?.tonic, fromSc.chordProgression?.key?.mode, fromSc.id).hue;
    }
    if (toSc) {
      secondaryHueDeg = resolveCamelotFromKey(toSc.chordProgression?.key?.tonic, toSc.chordProgression?.key?.mode, toSc.id).hue;
    } else {
      secondaryHueDeg = (hueDeg + 45) % 360;
    }
  }

  const meter = parseMeterPillars(scene.timeSignature);
  const rawChordSlots = scene.chordProgression?.chords ?? [];
  const collapsedChords = collapseSlotRuns(rawChordSlots.length, (i) => chordSlotToString(rawChordSlots[i]))
    .map((run) => run.value)
    .filter((sym) => sym.length > 0);
  const effectiveChords = collapsedChords.length > 0 ? collapsedChords : ['Im7'];
  const chords: CompiledChordSector[] = effectiveChords.slice(0, 8).map((sym) => ({
    symbol: sym,
    tension: scoreChordTension(sym),
  }));

  const sceneMidi = midiTracks.filter((t) => t.sceneId === scene.id || (!t.sceneId && !t.transitionId));
  const sceneAudio = audioTracks.filter((a) => a.sceneId === scene.id);
  const sceneSamples = sampleHints.filter((s) => !s.sceneId || s.sceneId === scene.id);

  const buckets = new Map<GlyphRole, { hints: string[]; densities: number[]; velocities: number[] }>();

  for (const t of sceneMidi) {
    const roleHint = `${t.role ?? ''} ${t.presetCategory ?? ''} ${t.name ?? ''} ${t.plugin?.preset ?? ''} ${t.prompt ?? ''}`;
    let role = inferGlyphRoleFromTrack(roleHint);
    // If a full drum kit track exists and perc_orbit is empty while kick_core is already populated, split second drum track to perc_orbit
    if (role === 'kick_core' && buckets.has('kick_core') && !buckets.has('perc_orbit')) {
      role = 'perc_orbit';
    }
    const b = buckets.get(role) ?? { hints: [], densities: [], velocities: [] };
    b.hints.push(`${t.plugin?.preset || t.presetCategory || t.role || 'synth'}`);
    b.densities.push(typeof t.params?.density === 'number' ? t.params.density : 0.55);
    b.velocities.push(typeof t.params?.velocity === 'number' ? t.params.velocity : 0.65);
    buckets.set(role, b);
  }

  for (const a of sceneAudio) {
    const aLabel = a.description || a.engineTrack?.trackName || a.audioFile?.fileName || a.id;
    let role = inferGlyphRoleFromTrack(aLabel);
    if (buckets.has(role) && !buckets.has('lead_crown')) role = 'lead_crown';
    const b = buckets.get(role) ?? { hints: [], densities: [], velocities: [] };
    b.hints.push(aLabel);
    b.densities.push(0.6);
    b.velocities.push(0.68);
    buckets.set(role, b);
  }

  for (const s of sceneSamples) {
    let role = inferGlyphRoleFromTrack(s.label);
    if (role === 'kick_core' && buckets.has('kick_core') && !buckets.has('perc_orbit')) {
      role = 'perc_orbit';
    }
    const b = buckets.get(role) ?? { hints: [], densities: [], velocities: [] };
    b.hints.push(s.label);
    b.densities.push(0.58);
    b.velocities.push(0.66);
    buckets.set(role, b);
  }

  const parts: CompiledGlyphPart[] = [];
  let sumDensity = 0;
  let sumVelocity = 0;

  for (const role of ROLE_ORDER) {
    const b = buckets.get(role);
    if (!b) continue;
    const patchSignature = b.hints.join('|');
    const patchHash = fnv1aHash(patchSignature);
    const patchNotchMask = (patchHash & 0xff) || 0xa5;
    const avgDensity = b.densities.reduce((acc, v) => acc + v, 0) / b.densities.length;
    const avgVel = b.velocities.reduce((acc, v) => acc + v, 0) / b.velocities.length;
    sumDensity += avgDensity;
    sumVelocity += avgVel;

    parts.push({
      role,
      trackCount: b.hints.length,
      patchHash,
      patchNotchMask,
      patchWave: inferPatchWave(patchSignature, patchHash),
      density: avgDensity,
      teeth: Math.max(6, Math.min(18, Math.round(6 + avgDensity * 10))),
    });
  }

  const totalTracks = sceneMidi.length + sceneAudio.length + sceneSamples.length;
  const meanDensity = parts.length > 0 ? sumDensity / parts.length : 0.25;
  const meanVel = parts.length > 0 ? sumVelocity / parts.length : 0.35;
  const avgTension = chords.reduce((acc, c) => acc + c.tension, 0) / Math.max(1, chords.length);

  const fullness = Math.min(1, totalTracks * 0.16 + meanDensity * 0.36);
  const sparseness = Math.max(0.08, Math.min(0.94, 1 - fullness));
  const energy = Math.max(0.12, Math.min(0.98, totalTracks * 0.13 + meanVel * 0.42 + (parts.some((p) => p.role === 'kick_core') ? 0.18 : 0)));
  const intensity = Math.max(0.10, Math.min(0.96, meanDensity * 0.44 + avgTension * 0.34 + (parts.some((p) => p.role === 'lead_crown') ? 0.16 : 0)));

  const bars = Math.max(1, scene.bars || 4);
  const transitionKind: 'bridge' | 'crossfade' | 'cut' = bars <= 1 ? 'cut' : bars >= 4 ? 'crossfade' : 'bridge';

  const digest = [
    scene.id,
    isTransition ? 'tr' : 'sc',
    cam.code,
    hueDeg,
    secondaryHueDeg,
    meter.label,
    bars,
    chords.map((c) => c.symbol).join(','),
    parts.map((p) => `${p.role}:${p.patchHash.toString(16)}:${p.trackCount}:${p.density.toFixed(2)}`).join(';'),
  ].join('|');

  return {
    kind: isTransition ? 'transition' : 'scene',
    sceneId: scene.id,
    label: scene.displayName || scene.name || 'Scene',
    digest,
    camelotCode: cam.code,
    hueDeg,
    secondaryHueDeg,
    isMajor: cam.major,
    timeSignature: meter.label,
    meterPillars: meter.pillars,
    meterAccents: meter.accents,
    bars,
    chords,
    parts,
    sparseness,
    intensity,
    energy,
    transitionKind,
  };
}
