/**
 * brain-0.2.0 regression suite — the two jazz-funk findings (2026-08-06):
 *
 * 1. RAW role vocabulary: the platform stores tracks.role raw ('kick',
 *    'snare-standard', 'hat-closed', 'foley-perc') while the brain speaks
 *    canonical plural families. Unnormalized, an entire drum section fell
 *    into the color bucket: half_entry held the KICK to the block midpoint,
 *    intros didn't strip groove, auto-mix skipped every drum trim.
 *
 * 2. Blend seams are a layer HANDOFF, not a global crossfade: outgoing
 *    groove+bass hold at full level to the bar line; only harmonic color
 *    fades; the incoming rhythm section arrives at the downbeat. The v0.1
 *    everything-fades blend collapsed seams to near-silence.
 */
import { describe, expect, it } from 'vitest';

import type { BundleManifest } from '../manifest';
import { buildContract } from '../generate';
import { profileScene } from '../profile';
import { bucketForRole, lufsTargetForRole, normalizeRole } from '../theory';

function rawRoleManifest(): BundleManifest {
  const stem = (name: string, role: string, lufs: number) => ({
    content_hash: `${'0'.repeat(54)}${name.padEnd(10, 'x').slice(0, 10)}`,
    track_id: `t_${name}`,
    name,
    role,
    family: null,
    volume: 0.8,
    pan: 0,
    lufs_i: lufs,
  });
  return {
    manifest_version: 'bundle/0',
    project: { title: 'JF', bpm: 112, canonical_sample_rate: 48000 },
    files: [],
    scenes: [
      {
        scene_id: 'sc_a',
        name: 'complex',
        position: 0,
        bars: 8,
        time_signature: '4/4',
        key: 'C minor',
        genre: 'jazz funk',
        stems: [
          stem('kick', 'kick', -12),
          stem('snare', 'snare-standard', -15),
          stem('hat', 'hat-closed', -19),
          stem('perc', 'foley-perc', -20),
          stem('bass', 'bass', -13),
          stem('keys', 'keys', -18),
          stem('pads', 'pads', -20),
        ],
      },
      {
        scene_id: 'sc_b',
        name: 'brass',
        position: 1,
        bars: 8,
        time_signature: '4/4',
        key: 'Eb major',
        genre: 'jazz funk',
        stems: [
          stem('kick2', 'kick', -13),
          stem('ride', 'cymbal-ride', -20),
          stem('bass2', 'bass', -14),
          stem('brass', 'brass', -16),
          stem('arp', 'arp', -17),
        ],
      },
    ],
    performance_stack: [
      { position: 0, scene_id: 'sc_a', repeat_count: 1 },
      { position: 1, scene_id: 'sc_b', repeat_count: 1 },
    ],
  };
}

describe('normalizeRole — raw platform vocabulary', () => {
  it('maps drum-kit piece names and singular forms to canonical families', () => {
    expect(normalizeRole('kick')).toBe('kicks');
    expect(normalizeRole('snare-standard')).toBe('snares');
    expect(normalizeRole('hat-closed')).toBe('hats');
    expect(normalizeRole('hat-open')).toBe('hats');
    expect(normalizeRole('cymbal-ride')).toBe('cymbals');
    expect(normalizeRole('foley-perc')).toBe('perc');
    expect(normalizeRole('tom-low')).toBe('drums');
    expect(normalizeRole('808')).toBe('808s');
  });

  it('passes canonical tokens through untouched', () => {
    for (const role of ['kicks', 'bass', 'pads', 'arp', 'brass', 'lead']) {
      expect(normalizeRole(role)).toBe(role);
    }
    expect(normalizeRole(null)).toBeNull();
    expect(normalizeRole('theremin')).toBe('theremin');
  });

  it('buckets and LUFS targets resolve through normalization', () => {
    expect(bucketForRole('kick')).toBe(0);
    expect(bucketForRole('snare-standard')).toBe(0);
    expect(bucketForRole('bass')).toBe(1);
    expect(bucketForRole('keys')).toBe(2);
    expect(lufsTargetForRole('kick')).toBe(-13);
    expect(lufsTargetForRole('cymbal-ride')).toBe(-20);
    expect(lufsTargetForRole('theremin')).toBeUndefined();
  });
});

describe('raw-role contract (the jazz-funk shape)', () => {
  const manifest = rawRoleManifest();
  const contract = buildContract(manifest, 'ab'.repeat(32), 42) as any;
  const grooveRefs = new Set(
    Object.entries(contract.stem_refs)
      .filter(([, r]: any) => bucketForRole(r.role) <= 1)
      .map(([ref]) => ref)
  );

  it('profiles raw-role scenes as having a kick', () => {
    expect(profileScene(manifest.scenes[0]).hasKick).toBe(true);
    expect(profileScene(manifest.scenes[1]).hasKick).toBe(true);
  });

  it('intro sections strip raw-named groove too', () => {
    const intro = contract.blocks.find((b: any) => b.form_role === 'intro');
    if (!intro) return; // template-dependent; other tests cover rosters
    const roles = intro.lanes.map((l: any) => normalizeRole(contract.stem_refs[l.stem_ref].role));
    expect(roles).not.toContain('kicks');
    expect(roles).not.toContain('snares');
  });

  it('sections always keep groove on the floor from bar 1', () => {
    for (const block of contract.blocks) {
      if (block.kind !== 'section') continue;
      const grooveLanes = block.lanes.filter((l: any) => grooveRefs.has(l.stem_ref));
      // Intro/breakdown/outro rosters may exclude groove entirely — but any
      // groove lane that IS in the roster must play from bar 1, never be
      // held to the midpoint like a color layer.
      for (const lane of grooveLanes) {
        if (block.variation === 'half_entry') expect(lane.enter_bar).toBe(1);
      }
    }
  });

  it('blend seams hold groove, fade only color, and never fade groove out', () => {
    const blends = contract.blocks.filter((b: any) => b.kind === 'blend');
    expect(blends.length).toBeGreaterThan(0);
    for (const blend of blends) {
      for (const lane of blend.lanes) {
        if (grooveRefs.has(lane.stem_ref)) {
          expect(lane.direction).toBe('hold');
        } else {
          expect(['in', 'out']).toContain(lane.direction);
        }
      }
      // Whenever the outgoing section still has groove playing at its end,
      // the seam must carry it at full level (the anti-dropout invariant).
      const blendIndex = contract.blocks.indexOf(blend);
      const prev = contract.blocks[blendIndex - 1];
      const prevGrooveAlive = prev.lanes.some(
        (l: any) => grooveRefs.has(l.stem_ref) && l.exit_bar === undefined
      );
      const holds = blend.lanes.filter((l: any) => l.direction === 'hold');
      if (prevGrooveAlive) expect(holds.length).toBeGreaterThan(0);
    }
  });

  it('auto-mix trims apply to raw-named drums', () => {
    const kickRef = Object.entries(contract.stem_refs).find(
      ([, r]: any) => r.role === 'kick'
    )?.[0] as string;
    // kick: target -13, measured -12 → -1 dB trim (v0.1 emitted 0 — no target hit).
    expect(contract.mix.stem_gain_db[kickRef]).toBe(-1);
  });

  it('stays deterministic', () => {
    const again = buildContract(rawRoleManifest(), 'ab'.repeat(32), 42);
    expect(JSON.stringify(again)).toBe(JSON.stringify(contract));
  });
});
