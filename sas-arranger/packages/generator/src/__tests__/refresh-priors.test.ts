/**
 * Refresh + duel priors (2026-08-30): refresh was the one brain mode that
 * never forwarded the project's priors to the lowering, so a re-push quietly
 * dropped everything the duels had taught. Pins: absent ⇒ byte-identical
 * output (the determinism contract the byte-identity suites rely on), and
 * present ⇒ provenance stamped while an opinion-free blob changes no draw.
 */
import { describe, expect, it } from 'vitest';

import type { BundleManifest } from '../manifest';
import { lowerMatrix, type ArrangementMatrix } from '../matrix';
import type { Priors } from '../priors';
import { refreshContract } from '../refresh';

const sha = (name: string): string => `${'0'.repeat(54)}${name.padEnd(10, 'x').slice(0, 10)}`;

function stem(name: string, role: string) {
  return {
    content_hash: sha(name),
    track_id: `t_${name}`,
    name,
    role,
    family: null,
    volume: 0.8,
    pan: 0,
    lufs_i: -16,
  };
}

function manifest(): BundleManifest {
  return {
    manifest_version: 'bundle/0',
    project: { title: 'T', bpm: 120, canonical_sample_rate: 48000 },
    files: [],
    scenes: [
      {
        scene_id: 'sc_a', name: 'a', position: 0, bars: 8, time_signature: '4/4',
        key: 'C minor', genre: 'techno',
        stems: [stem('kick', 'kick'), stem('bass', 'bass'), stem('pads', 'pads')],
      },
      {
        scene_id: 'sc_b', name: 'b', position: 1, bars: 8, time_signature: '4/4',
        key: 'C minor', genre: 'techno',
        stems: [stem('kick2', 'kick'), stem('keys', 'keys')],
      },
    ],
    performance_stack: [
      { position: 0, scene_id: 'sc_a', repeat_count: 1 },
      { position: 1, scene_id: 'sc_b', repeat_count: 1 },
    ],
  };
}

function rePushed(): BundleManifest {
  const m = manifest();
  m.scenes[0].stems[1].content_hash = sha('bass-v2');
  return m;
}

const matrix = (): ArrangementMatrix => ({
  sections: [
    { label: 'groove', scene: 'sc_a', bars: 8 },
    { label: 'peak', scene: 'sc_b', bars: 8 },
  ],
  grid: {
    L01: '1111111100000000',
    L02: '1111111100000000',
    L03: '0000111100000000',
    L04: '0000000011111111',
    L05: '0000000011111111',
  },
});

const matrixParent = (): Record<string, unknown> =>
  lowerMatrix(manifest(), 'aa'.repeat(32), 5, matrix()).contract;

/** A blob with provenance but no opinions: must stamp, must not bend. */
const emptyPriors: Priors = { v: 1, hash: 'h-refresh', n_events: 3 } as Priors;

describe('refreshContract — priors plumbing', () => {
  it('is byte-identical with priors absent, null, or undefined (matrix parent)', () => {
    const a = refreshContract(rePushed(), 'bb'.repeat(32), 5, matrixParent(), manifest());
    const b = refreshContract(rePushed(), 'bb'.repeat(32), 5, matrixParent(), manifest(), { priors: null });
    const c = refreshContract(rePushed(), 'bb'.repeat(32), 5, matrixParent(), manifest(), { priors: undefined });
    expect(JSON.stringify(b.contract)).toBe(JSON.stringify(a.contract));
    expect(JSON.stringify(c.contract)).toBe(JSON.stringify(a.contract));
  });

  it('is byte-identical with priors absent or null (procedural parent)', () => {
    const parent = { plan: {}, generator: { seed: 5 } };
    const a = refreshContract(rePushed(), 'bb'.repeat(32), 5, parent, manifest());
    const b = refreshContract(rePushed(), 'bb'.repeat(32), 5, parent, manifest(), { priors: null });
    expect(JSON.stringify(b.contract)).toBe(JSON.stringify(a.contract));
  });

  it('stamps priors_hash when priors are present and leaves an opinion-free blob audibly inert', () => {
    const without = refreshContract(rePushed(), 'bb'.repeat(32), 5, matrixParent(), manifest());
    const withPriors = refreshContract(rePushed(), 'bb'.repeat(32), 5, matrixParent(), manifest(), {
      priors: emptyPriors,
    });
    const gen = withPriors.contract.generator as Record<string, unknown>;
    expect(gen.priors_hash).toBe('h-refresh');
    expect((without.contract.generator as Record<string, unknown>).priors_hash).toBeUndefined();
    // Same arrangement: the blob had nothing to say, so every block is unchanged.
    expect(withPriors.contract.blocks).toEqual(without.contract.blocks);
    expect(withPriors.contract.stem_refs).toEqual(without.contract.stem_refs);
  });
});
