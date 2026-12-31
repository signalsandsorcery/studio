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

export type GrooveCollarType = 'circular_4_4' | 'trilobe_compound' | 'hex_syncopated';

export interface BrowserGlyphTrackInput {
  id: string;
  sceneId: string;
  pluginId: string;
  name: string;
  role?: string | null;
  presetHint?: string;
  noteCount?: number;
  bars?: number;
}

export interface PublishedSceneGlyphRecipe {
  id: string;
  name: string;
  camelotKey: string;
  timeSig: string;
  collar: GrooveCollarType;
  energy: number;
  sparseness: number;
  intensity: number;
  chords: CompiledChordSector[];
  tracks: Array<{
    role: GlyphRole;
    patchWave: PatchWave;
    patchHashNum: number;
    density: number;
  }>;
}

const CAMELOT_HUE_BY_CODE: Record<string, { hue: number; major: boolean }> = {
  '1A': { hue: 102, major: false },
  '2A': { hue: 136, major: false },
  '3A': { hue: 168, major: false },
  '4A': { hue: 192, major: false },
  '5A': { hue: 214, major: false },
  '6A': { hue: 242, major: false },
  '7A': { hue: 274, major: false },
  '8A': { hue: 308, major: false },
  '9A': { hue: 342, major: false },
  '10A': { hue: 18, major: false },
  '11A': { hue: 46, major: false },
  '12A': { hue: 74, major: false },
  '1B': { hue: 108, major: true },
  '2B': { hue: 142, major: true },
  '3B': { hue: 174, major: true },
  '4B': { hue: 198, major: true },
  '5B': { hue: 220, major: true },
  '6B': { hue: 248, major: true },
  '7B': { hue: 280, major: true },
  '8B': { hue: 314, major: true },
  '9B': { hue: 348, major: true },
  '10B': { hue: 24, major: true },
  '11B': { hue: 52, major: true },
  '12B': { hue: 80, major: true },
};

const CAMELOT_MAP: Record<string, { code: string; hue: number; major: boolean }> = {
  'Ab:minor': { code: '1A', hue: 102, major: false },
  'G#:minor': { code: '1A', hue: 102, major: false },
  'B:major':  { code: '1B', hue: 108, major: true },
  'Cb:major': { code: '1B', hue: 108, major: true },
  'Eb:minor': { code: '2A', hue: 136, major: false },
  'D#:minor': { code: '2A', hue: 136, major: false },
  'F#:major': { code: '2B', hue: 142, major: true },
  'Gb:major': { code: '2B', hue: 142, major: true },
  'Bb:minor': { code: '3A', hue: 168, major: false },
  'A#:minor': { code: '3A', hue: 168, major: false },
  'Db:major': { code: '3B', hue: 174, major: true },
  'C#:major': { code: '3B', hue: 174, major: true },
  'F:minor':  { code: '4A', hue: 192, major: false },
  'Ab:major': { code: '4B', hue: 198, major: true },
  'G#:major': { code: '4B', hue: 198, major: true },
  'C:minor':  { code: '5A', hue: 214, major: false },
  'Eb:major': { code: '5B', hue: 220, major: true },
  'D#:major': { code: '5B', hue: 220, major: true },
  'G:minor':  { code: '6A', hue: 242, major: false },
  'Bb:major': { code: '6B', hue: 248, major: true },
  'A#:major': { code: '6B', hue: 248, major: true },
  'D:minor':  { code: '7A', hue: 274, major: false },
  'F:major':  { code: '7B', hue: 280, major: true },
  'A:minor':  { code: '8A', hue: 308, major: false },
  'C:major':  { code: '8B', hue: 314, major: true },
  'E:minor':  { code: '9A', hue: 342, major: false },
  'G:major':  { code: '9B', hue: 348, major: true },
  'B:minor':  { code: '10A', hue: 18, major: false },
  'D:major':  { code: '10B', hue: 24, major: true },
  'F#:minor': { code: '11A', hue: 46, major: false },
  'Gb:minor': { code: '11A', hue: 46, major: false },
  'A:major':  { code: '11B', hue: 52, major: true },
  'Db:minor': { code: '12A', hue: 74, major: false },
  'C#:minor': { code: '12A', hue: 74, major: false },
  'E:major':  { code: '12B', hue: 80, major: true },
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
  const code = `${num}${major ? 'B' : 'A'}`;
  const info = CAMELOT_HUE_BY_CODE[code] ?? { hue: 192, major };
  return { code, hue: info.hue, major: info.major };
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
  if (s.includes('hat') || s.includes('perc') || s.includes('snare') || s.includes('clap') || s.includes('shaker') || s.includes('cymbal') || s.includes('break') || s.includes('tom') || s.includes('rim')) return 'perc_orbit';
  if (s.includes('kick') || s.includes('808') || s.includes('drum') || s.includes('kit') || s.includes('sampler')) return 'kick_core';
  if (s.includes('bass') || s.includes('sub') || s.includes('303')) return 'bass_coil';
  if (s.includes('lead') || s.includes('arp') || s.includes('pluck') || s.includes('solo') || s.includes('bell') || s.includes('keys')) return 'lead_crown';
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
  sampleHints: GlyphSampleHint[] = [],
  browserTracks: BrowserGlyphTrackInput[] = []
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
  const sceneBrowserTracks = browserTracks.filter((bt) => bt.sceneId === scene.id);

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

  for (const bt of sceneBrowserTracks) {
    const combinedHint = `${bt.pluginId} ${bt.role ?? ''} ${bt.name} ${bt.presetHint ?? ''}`;
    let role = inferGlyphRoleFromTrack(combinedHint);
    if (role === 'kick_core' && buckets.has('kick_core') && !buckets.has('perc_orbit')) {
      role = 'perc_orbit';
    } else if (role === 'pad_halo' && buckets.has('pad_halo') && !buckets.has('lead_crown')) {
      role = 'lead_crown';
    } else if (role === 'lead_crown' && buckets.has('lead_crown') && !buckets.has('bass_coil')) {
      role = 'bass_coil';
    }
    const noteDensity = typeof bt.noteCount === 'number'
      ? Math.max(0.25, Math.min(0.95, 0.28 + Math.min(1, bt.noteCount / (Math.max(1, bt.bars || scene.bars || 4) * 8)) * 0.65))
      : 0.58;
    const b = buckets.get(role) ?? { hints: [], densities: [], velocities: [] };
    b.hints.push(bt.presetHint || bt.role || bt.name || bt.pluginId || 'synth');
    b.densities.push(noteDensity);
    b.velocities.push(0.68);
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

  const totalTracks = sceneMidi.length + sceneAudio.length + sceneSamples.length + sceneBrowserTracks.length;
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

function normalizePublishedTimeSig(raw: string): string {
  const s = (raw || '4/4').trim();
  if (s === '4/4' || s === '3/4' || s === '6/8' || s === '5/4' || s === '7/8') return s;
  if (s === '9/8' || s === '12/8' || s === '6/4') return '6/8';
  if (s === '3/8' || s === '3/2') return '3/4';
  if (s === '5/8') return '5/4';
  if (s === '7/4') return '7/8';
  return '4/4';
}

function inferPublishedCollar(timeSig: string, label: string): GrooveCollarType {
  if (timeSig === '3/4' || timeSig === '6/8') return 'trilobe_compound';
  if (/\b(funk|raggae|reggae|dub|syncop|break|broken|twist|shuffle)\b/i.test(label || '')) {
    return 'hex_syncopated';
  }
  return 'circular_4_4';
}

/**
 * Serializes a `CompiledLabGlyph` into the compact canonical recipe attached on `POST /v1/songs`
 * (`X-Song-Glyphs`) so Minstrel renders the exact same 3D Glyph the artist composed in Lab.
 */
export function serializePublishedSceneGlyphRecipe(glyph: CompiledLabGlyph): PublishedSceneGlyphRecipe {
  const timeSig = normalizePublishedTimeSig(glyph.timeSignature);
  return {
    id: glyph.sceneId,
    name: glyph.label,
    camelotKey: glyph.camelotCode,
    timeSig,
    collar: inferPublishedCollar(timeSig, glyph.label),
    energy: Number(glyph.energy.toFixed(3)),
    sparseness: Number(glyph.sparseness.toFixed(3)),
    intensity: Number(glyph.intensity.toFixed(3)),
    chords: glyph.chords.slice(0, 8).map((c) => ({
      symbol: c.symbol,
      tension: Number(c.tension.toFixed(2)),
    })),
    tracks: glyph.parts.slice(0, 5).map((p) => ({
      role: p.role,
      patchWave: p.patchWave,
      patchHashNum: p.patchHash & 0xffff,
      density: Number(p.density.toFixed(3)),
    })),
  };
}

/**
 * Compiles a Web Lab `BrowserSceneRecord` + `BrowserGlyphTrackInput[]` using the exact same
 * `compileLabSceneGlyph` rules as the live Web Lab UI.
 */
export function compileBrowserSceneRecordGlyph(
  sceneId: string,
  record: {
    name?: string;
    key?: { tonic: string; mode: string } | null;
    chords?: readonly string[];
    timeSignature?: string;
    bars?: number;
  } | undefined,
  browserTracks: BrowserGlyphTrackInput[] = []
): CompiledLabGlyph {
  const sceneShape: Scene = {
    id: sceneId,
    name: record?.name || sceneId,
    displayName: record?.name || sceneId,
    position: 0,
    color: '#3B82F6',
    chordProgression: {
      key: {
        tonic: record?.key?.tonic || 'C',
        mode: (record?.key?.mode as Scene['chordProgression']['key']['mode']) || 'major',
      },
      chords: [...(record?.chords ?? [])],
      barsPerChord: 1,
      locked: false,
    },
    bars: record?.bars || 4,
    startBar: 0,
    engineFolderId: null,
    collapsed: false,
    timeSignature: record?.timeSignature || '4/4',
    createdAt: new Date(0),
  };
  return compileLabSceneGlyph(sceneShape, [], [], [sceneShape], [], browserTracks);
}
