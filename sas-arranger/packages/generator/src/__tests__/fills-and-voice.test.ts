/**
 * Fill + voice awareness (brain-0.15.0).
 *
 * FILL stems (layer_kind:'fill') are tail-only punctuation borrowing drum-kit
 * roles: the brain must not read them as groove foundation (density, role
 * exclusions, thin drops, seam-roll carving) and places them boundary-leaning
 * — the section's final loop pass, every pass only in peaks. VOICE stems
 * (role:'vocals') are the sung topline: out of intros, thinned last, entering
 * on phrase starts. Everything is gated on presence — fill-free and
 * voice-free projects keep byte-identical prompts and contracts (pinned by
 * alt-tracks.test.ts and brain.test.ts).
 */
import { describe, expect, it } from 'vitest';

import type { BundleManifest } from '../manifest';
import { buildMatrixPrompt, lowerMatrix } from '../matrix';
import { remixContract } from '../remix';
import { profileScene } from '../profile';
import {
  buildSectionLanes,
  buildHandoffBlendLanes,
  planSeamHits,
  type GeneratedLane,
} from '../blocks';
import { makeRng } from '../rng';

interface StemOpts {
  role?: string;
  altGroupId?: string;
  altGroupOrder?: number;
  layerKind?: 'fill';
}

function stem(name: string, opts: StemOpts = {}) {
  return {
    content_hash: `${'0'.repeat(54)}${name.padEnd(10, 'x').slice(0, 10)}`,
    track_id: `t_${name}`,
    name,
    role: opts.role ?? 'lead',
    family: null,
    volume: 0.8,
    pan: 0,
    lufs_i: -14,
    ...(opts.altGroupId
      ? { alt_group_id: opts.altGroupId, alt_group_order: opts.altGroupOrder ?? 0 }
      : {}),
    ...(opts.layerKind ? { layer_kind: opts.layerKind } : {}),
  };
}

/** Groove + voice + two single-track fills (a rotation group). */
function manifest(): BundleManifest {
  return {
    manifest_version: 'bundle/0',
    project: { title: 'FV', bpm: 120, canonical_sample_rate: 48000 },
    files: [],
    scenes: [
      {
        scene_id: 'sc_a',
        name: 'groove',
        position: 0,
        bars: 8,
        time_signature: '4/4',
        key: 'C minor',
        genre: 'techno',
        stems: [
          stem('kick', { role: 'kick' }),
          stem('snare', { role: 'snare' }),
          stem('voice', { role: 'vocals' }),
          stem('fillA', { role: 'snare', layerKind: 'fill', altGroupId: 'grp_fill', altGroupOrder: 0 }),
          stem('fillB', { role: 'kick', layerKind: 'fill', altGroupId: 'grp_fill', altGroupOrder: 1 }),
        ],
      },
    ],
    performance_stack: [{ position: 0, scene_id: 'sc_a', repeat_count: 1 }],
  };
}

function tables(m: BundleManifest) {
  const scene = m.scenes[0];
  const profile = profileScene(scene);
  const refBySha = new Map<string, string>();
  const roleByRef = new Map<string, string | null>();
  scene.stems.forEach((s, i) => {
    const ref = `s_${scene.scene_id}_${i}`;
    refBySha.set(s.content_hash, ref);
    roleByRef.set(ref, s.role ?? null);
  });
  return { profile, refBySha, roleByRef };
}

const REF_KICK = 's_sc_a_0';
const REF_VOICE = 's_sc_a_2';
const REF_FILL_A = 's_sc_a_3';
const REF_FILL_B = 's_sc_a_4';

describe('matrix prompt tags + rules', () => {
  it('tags fill and voice rows and states both gated rules', () => {
    const { prompt } = buildMatrixPrompt(manifest());
    expect(prompt).toMatch(/\[FILL — audio only in the loop’s final bars; punctuation, not groove\]/);
    expect(prompt).toMatch(/\[VOICE — the sung topline\]/);
    expect(prompt).toContain('- FILL rows:');
    expect(prompt).toContain('- VOICE rows are the sung topline');
  });

  it('keeps both rules OUT of fill-free/voice-free prompts (byte discipline)', () => {
    const bare = manifest();
    bare.scenes[0].stems = [stem('kick', { role: 'kick' }), stem('lead', { role: 'lead' })];
    const { prompt } = buildMatrixPrompt(bare);
    expect(prompt).not.toContain('FILL');
    expect(prompt).not.toContain('VOICE');
  });
});

describe('profileScene', () => {
  it('fill stems stay lanes but never read as groove/density', () => {
    const withFills = profileScene(manifest().scenes[0]);
    // fillB borrows the kick sound but must not set hasKick by itself…
    const fillOnly = profileScene({
      ...manifest().scenes[0],
      stems: [stem('fillB', { role: 'kick', layerKind: 'fill' })],
    });
    expect(fillOnly.hasKick).toBe(false);
    expect(fillOnly.stems).toHaveLength(1); // …while remaining a lane
    // …and fills don't inflate energy: same scene minus fills has equal energy.
    const noFills = profileScene({
      ...manifest().scenes[0],
      stems: manifest().scenes[0].stems.filter((s) => s.layer_kind !== 'fill'),
    });
    expect(withFills.energy).toBe(noFills.energy);
  });
});

describe('buildSectionLanes — boundary-leaning fills', () => {
  function lanesFor(formRole: Parameters<typeof buildSectionLanes>[1], lengthBars: number) {
    const { profile, refBySha, roleByRef } = tables(manifest());
    return buildSectionLanes(
      profile, formRole, lengthBars, refBySha, roleByRef, makeRng(7), 'blk_01', 0
    );
  }

  it('a fill lane enters on the FINAL loop repeat outside peaks', () => {
    const plan = lanesFor('verse', 24); // 3 repeats of the 8-bar loop
    const fill = plan.lanes.find(
      (l) => l.stem_ref === REF_FILL_A || l.stem_ref === REF_FILL_B
    );
    expect(fill).toBeDefined();
    expect(fill!.enter_bar).toBe(17); // (repeats-1)*bars + 1
    expect(fill!.fade_in_beats).toBe(0); // never fade a tail-only stem
  });

  it('peaks keep the live-app behavior: fill on every pass', () => {
    const plan = lanesFor('drop', 24);
    const fill = plan.lanes.find(
      (l) => l.stem_ref === REF_FILL_A || l.stem_ref === REF_FILL_B
    );
    expect(fill!.enter_bar).toBe(1);
  });

  it('exactly ONE fill of the group survives per section (alt rotation)', () => {
    const plan = lanesFor('verse', 24);
    const fills = plan.lanes.filter(
      (l) => l.stem_ref === REF_FILL_A || l.stem_ref === REF_FILL_B
    );
    expect(fills).toHaveLength(1);
  });

  it('a snare-role fill is NOT swept out of intro by the snares exclusion — the voice IS', () => {
    const plan = lanesFor('intro', 16);
    const refs = plan.lanes.map((l) => l.stem_ref);
    expect(refs.some((r) => r === REF_FILL_A || r === REF_FILL_B)).toBe(true);
    expect(refs).not.toContain(REF_VOICE);
    expect(refs).not.toContain(REF_KICK); // groove exclusion still applies
  });

  it('the voice enters on a phrase start (loop-repeat boundary)', () => {
    // Find a seed whose entry mode gives the voice a late entry; the snap
    // rule then forces it onto a repeat boundary (bar % 8 === 1).
    for (let seed = 1; seed <= 40; seed++) {
      const { profile, refBySha, roleByRef } = tables(manifest());
      const plan = buildSectionLanes(
        profile, 'verse', 24, refBySha, roleByRef, makeRng(seed), 'blk_01', 0
      );
      const voice = plan.lanes.find((l) => l.stem_ref === REF_VOICE);
      if (!voice) continue;
      expect((voice.enter_bar - 1) % 8).toBe(0);
    }
  });

  it('thin never drops a fill, and drops the voice only as a last resort', () => {
    for (let seed = 1; seed <= 60; seed++) {
      const { profile, refBySha, roleByRef } = tables(manifest());
      const plan = buildSectionLanes(
        profile, 'verse', 24, refBySha, roleByRef, makeRng(seed), 'blk_01', 0, 'thin'
      );
      const refs = plan.lanes.map((l) => l.stem_ref);
      // The one surviving fill unit is still there…
      expect(refs.some((r) => r === REF_FILL_A || r === REF_FILL_B)).toBe(true);
      // …and the voice survives (the lead layer is the drop candidate).
      expect(refs).toContain(REF_VOICE);
    }
  });
});

describe('seam machinery', () => {
  const roleByRef = new Map<string, string | null>([
    ['r_fill', 'snare'],
    ['r_snare', 'snare'],
    ['r_kick', 'kick'],
  ]);
  const lane = (ref: string): GeneratedLane => ({ stem_ref: ref, enter_bar: 1, fade_in_beats: 0 });

  it('planSeamHits never carves a fill stem into a roll', () => {
    const hits = planSeamHits(
      [lane('r_fill'), lane('r_kick')],
      [],
      roleByRef,
      new Set(['r_fill'])
    );
    expect(hits.fillRef).toBe('r_kick'); // falls through snare→drums→kicks
    const only = planSeamHits([lane('r_fill')], [], roleByRef, new Set(['r_fill']));
    expect(only.fillRef).toBeUndefined(); // nothing synthetic
  });

  it('buildHandoffBlendLanes holds a fill without stutter-rolling it', () => {
    const lanes = buildHandoffBlendLanes(
      [lane('r_fill'), lane('r_snare')],
      [],
      roleByRef,
      { fillKindRefs: new Set(['r_fill']) }
    );
    const fillHold = lanes.find((l) => l.stem_ref === 'r_fill');
    const snareHold = lanes.find((l) => l.stem_ref === 'r_snare');
    expect(fillHold?.direction).toBe('hold');
    expect(fillHold?.fill).toBeUndefined();
    expect(snareHold?.fill).toBe('stutter_roll');
  });
});

describe('lowerMatrix', () => {
  it('carries layer_kind onto the contract stem_refs', () => {
    const m = manifest();
    const grid: Record<string, string> = {};
    for (let i = 1; i <= 5; i++) grid[`L0${i}`] = '1'.repeat(8);
    const { contract } = lowerMatrix(m, 'ab'.repeat(32), 7, {
      sections: [{ label: 'intro', scene: 'S1', bars: 8 }],
      grid,
    });
    const refs = contract.stem_refs as Record<string, any>;
    expect(refs[REF_FILL_A].layer_kind).toBe('fill');
    expect(refs[REF_FILL_B].layer_kind).toBe('fill');
    expect('layer_kind' in refs[REF_KICK]).toBe(false);
  });
});

describe('remix rerolls', () => {
  it('keeps fill semantics through the contract round trip (layer_kind on stem_refs)', () => {
    // Flat-gen-shaped parent (the brain.test.ts idiom): 16-bar section over
    // an 8-bar scene (2 repeats), with one fill lane. The reroll must keep
    // treating the fill as punctuation — entering on the FINAL repeat, never
    // dropped — even though its role says 'snare'.
    const parent = {
      contract_version: 'arrangement/0',
      bundle_hash: 'cd'.repeat(32),
      project_bpm: 120,
      sample_rate: 48000,
      generator: { name: 'sas-arranger-flat', version: 'flat-0.1.0', seed: 7 },
      stem_refs: {
        r_kick: { content_hash: 'h1', scene_id: 'sc', track_id: 't1', role: 'kicks', family: 'neutral', bars: 8 },
        r_bass: { content_hash: 'h2', scene_id: 'sc', track_id: 't2', role: 'bass', family: 'harmonic', bars: 8 },
        r_pads: { content_hash: 'h3', scene_id: 'sc', track_id: 't3', role: 'pads', family: 'harmonic', bars: 8 },
        r_fill: { content_hash: 'h4', scene_id: 'sc', track_id: 't4', role: 'snare', family: 'neutral', bars: 8, layer_kind: 'fill' },
      },
      blocks: [
        {
          block_id: 'blk_01', kind: 'section', scene_id: 'sc', length_bars: 16,
          time_signature: '4/4',
          lanes: ['r_kick', 'r_bass', 'r_pads', 'r_fill'].map((ref) => ({
            stem_ref: ref, enter_bar: 1, fade_in_beats: 0,
          })),
        },
      ],
      mix: { stem_gain_db: {}, master: { target_lufs_i: -14, limiter_ceiling_dbfs: -1 } },
    };
    for (const dispositions of [{ blk_01: 'reroll' }]) {
      // Flat parents reroll as 'chorus' (a peak) — fill plays every pass →
      // enter_bar 1 is correct there; force a non-peak via form_role.
      const nonPeak = structuredClone(parent) as any;
      nonPeak.blocks[0].form_role = 'verse';
      const child = remixContract(nonPeak, 'p', dispositions) as any;
      const fillLane = child.blocks[0].lanes.find((l: any) => l.stem_ref === 'r_fill');
      expect(fillLane).toBeDefined();
      expect(fillLane.enter_bar).toBe(9); // final repeat of 2×8 bars
      expect(fillLane.fade_in_beats).toBe(0);
    }
  });
});
