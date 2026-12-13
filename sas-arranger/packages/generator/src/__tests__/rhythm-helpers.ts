/**
 * Shared S-010 test fixtures: a two-scene project with measured percussion.
 *
 *   sc_a (4-bar loop)  L01 beat   generic 'drums'  foundation   (DSC_HWD drum loop)
 *                      L02 accent generic 'fx'     fx_accent    (KVIP finger cymbals)
 *                      L03 bass   harmonic
 *                      L04 pad    harmonic
 *   sc_b (4-bar loop)  L05 kick   kit piece 'kick' foundation   (synth kick_hat_groove)
 *                      L06 top    generic (none)   groove_top   (lonely ride)
 *                      L07 perc   generic 'perc'   perc_texture (entrol perc)
 *                      L08 chords harmonic
 *
 * Section plan used by the matrix tests (8-bar tiles = two loop passes):
 *   1 intro(A) 2 verse(A) 3 build(A) 4 drop(B) 5 groove(B) 6 breakdown(A) 7 outro(A)
 */
import { RHYTHM_VECTORS, type RhythmFeatures } from '@signalsandsorcery/arranger-contract';

import type { BundleManifest, ManifestStem } from '../manifest';
import type { ArrangementMatrix } from '../matrix';

export function vector(name: string): RhythmFeatures {
  const hit = RHYTHM_VECTORS.find((v) => v.name === name);
  if (!hit) throw new Error(`no rhythm vector ${name}`);
  return { ...hit.features };
}

export const FOUNDATION = 'DSC_HWD_100_drum_loop_flash_tight';
export const FOUNDATION_WEAK = 'NH_DRP_170_kick_snare_candles';
export const ACCENT = 'KVIP_Fngr_Cyms_D_120';
export const TOP = 'jc_sr_130_drum_loop_lonely_ride_2';
export const PERC = 'xpfp_drum_100_entrol_perc';
export const KICK = 'synth:kick_hat_groove';

interface StemOpts {
  role?: string | null;
  family?: 'neutral' | 'harmonic' | null;
  rhythm?: RhythmFeatures | null;
  layerKind?: 'fill';
  altGroupId?: string;
  altGroupOrder?: number;
}

export function stem(name: string, opts: StemOpts = {}): ManifestStem {
  return {
    content_hash: `${'0'.repeat(54)}${name.padEnd(10, 'x').slice(0, 10)}`,
    track_id: `t_${name}`,
    name,
    role: opts.role === undefined ? null : opts.role,
    family: opts.family ?? null,
    volume: 0.8,
    pan: 0,
    lufs_i: -14,
    ...(opts.layerKind ? { layer_kind: opts.layerKind } : {}),
    ...(opts.altGroupId ? { alt_group_id: opts.altGroupId, alt_group_order: opts.altGroupOrder ?? 0 } : {}),
    ...(opts.rhythm ? { rhythm: opts.rhythm } : {}),
  };
}

/** The measured project (features on every percussive stem). */
export function rhythmManifest(extraA: ManifestStem[] = []): BundleManifest {
  return {
    manifest_version: 'bundle/0',
    project: { title: 'Rhythm', bpm: 120, canonical_sample_rate: 48000 },
    files: [],
    scenes: [
      {
        scene_id: 'sc_a',
        name: 'verse',
        position: 0,
        bars: 4,
        time_signature: '4/4',
        key: 'A minor',
        genre: 'house',
        stems: [
          stem('beat', { role: 'drums', family: 'neutral', rhythm: vector(FOUNDATION) }),
          stem('accent', { role: 'fx', family: 'neutral', rhythm: vector(ACCENT) }),
          stem('bass', { role: 'bass', family: 'harmonic' }),
          stem('pad', { role: 'pads', family: 'harmonic' }),
          ...extraA,
        ],
      },
      {
        scene_id: 'sc_b',
        name: 'drop',
        position: 1,
        bars: 4,
        time_signature: '4/4',
        key: 'A minor',
        genre: 'house',
        stems: [
          stem('kick', { role: 'kick', family: 'neutral', rhythm: vector(KICK) }),
          stem('top', { role: null, family: 'neutral', rhythm: vector(TOP) }),
          stem('perc', { role: 'perc', family: 'neutral', rhythm: vector(PERC) }),
          stem('chords', { role: 'chords', family: 'harmonic' }),
        ],
      },
    ],
    performance_stack: [
      { position: 0, scene_id: 'sc_a', repeat_count: 1 },
      { position: 1, scene_id: 'sc_b', repeat_count: 1 },
    ],
  };
}

/** The same project as pushed before S-010: no measured features. */
export function plainManifest(): BundleManifest {
  const m = rhythmManifest();
  for (const scene of m.scenes) for (const s of scene.stems) delete s.rhythm;
  return m;
}

export const SECTIONS: ArrangementMatrix['sections'] = [
  { label: 'intro', scene: 'S1', bars: 8 },
  { label: 'verse', scene: 'S1', bars: 8 },
  { label: 'build', scene: 'S1', bars: 8 },
  { label: 'drop', scene: 'S2', bars: 8 },
  { label: 'groove', scene: 'S2', bars: 8 },
  { label: 'breakdown', scene: 'S1', bars: 8 },
  { label: 'outro', scene: 'S1', bars: 8 },
];

const OFF = '00000000';
const ON = '11111111';

/** Rows as one 8-char string per section (7 sections). */
export function row(...perSection: string[]): string {
  if (perSection.length !== SECTIONS.length) throw new Error('row needs one cell string per section');
  return perSection.join('');
}

export function sectionCells(grid: Record<string, string>, id: string, section: number): string {
  const start = (section - 1) * 8;
  return grid[id].slice(start, start + 8);
}

/** A plausible LLM grid that breaks the rules on purpose. */
export function violatingMatrix(): ArrangementMatrix {
  return {
    sections: SECTIONS,
    grid: {
      // beat: rests in intro (allowed), MISSING in verse (floor), dropout of
      // 2 bars before the drop in build (allowed), rests in breakdown/outro.
      L01: row(OFF, OFF, '11111100', OFF, OFF, OFF, OFF),
      // accent: wall-to-wall in the verse, last pass only in the breakdown.
      L02: row(OFF, ON, OFF, OFF, OFF, '00001111', OFF),
      L03: row(OFF, ON, ON, OFF, OFF, OFF, OFF),
      L04: row(ON, ON, ON, OFF, OFF, ON, ON),
      // kick: plays the drop, MISSING in the groove (floor via the kick).
      L05: row(OFF, OFF, OFF, ON, OFF, OFF, OFF),
      L06: row(OFF, OFF, OFF, ON, ON, OFF, OFF),
      L07: row(OFF, OFF, OFF, OFF, ON, OFF, OFF),
      L08: row(OFF, OFF, OFF, ON, ON, OFF, OFF),
    },
  };
}

export const LOWER_OPTS = {
  aiSeams: false,
  seamHits: true,
  assets: true,
  priors: null,
  peakFill: true,
  brief: null,
  lockedTiles: [] as number[],
};
