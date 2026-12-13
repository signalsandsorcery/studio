/**
 * Run-edge sidecars (J14, brain-0.21.0): a bundle/0 layer stem may carry
 * `cold` (the first pass from silence) and `tail` (the decay after the loop
 * end) next to its CYCLIC render. The brain copies them verbatim onto
 * stem_refs[*].cold / .tail on every path that builds stem_refs (matrix
 * lowering, the procedural brain, refresh) and keeps them on every path that
 * carries a parent's (remix, duel). Manifests without them lower exactly as
 * before.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { duelApply } from '../duel';
import { buildContract } from '../generate';
import type { BundleManifest } from '../manifest';
import { lowerMatrix, type ArrangementMatrix } from '../matrix';
import { refreshContract } from '../refresh';
import { remixContract } from '../remix';

const FIXTURE = resolve(dirname(fileURLToPath(import.meta.url)), '../../../contract/fixtures/loop-cycle');
const read = <T>(name: string): T => JSON.parse(readFileSync(resolve(FIXTURE, name), 'utf8')) as T;

const COLD = { content_hash: 'c0'.repeat(32), frames: 768000 };
const TAIL = { content_hash: 'd1'.repeat(32), frames: 212345 };

/** The loop-cycle manifest with sidecars on the kick (both) and the pads (tail only). */
function withSidecars(): BundleManifest {
  const manifest = read<BundleManifest>('manifest.json');
  const groove = manifest.scenes[0];
  Object.assign(groove.stems[0], { cold: COLD, tail: TAIL });
  Object.assign(groove.stems[3], { tail: TAIL });
  return manifest;
}

const lower = (manifest: BundleManifest) =>
  lowerMatrix(manifest, '5a'.repeat(32), 11, read<ArrangementMatrix>('matrix.json'), undefined, {
    aiSeams: false,
    seamHits: true,
    assets: true,
    priors: null,
    peakFill: true,
    brief: null,
    lockedTiles: [],
  }).contract as Record<string, any>;

/** A contract with every stem_ref's sidecars removed. */
function stripped(contract: Record<string, any>): Record<string, any> {
  const out = structuredClone(contract);
  for (const ref of Object.values(out.stem_refs as Record<string, any>)) {
    delete ref.cold;
    delete ref.tail;
  }
  return out;
}

describe('cold / tail sidecars ride from the manifest onto stem_refs', () => {
  it('matrix lowering copies them verbatim, only where the stem has them', () => {
    const contract = lower(withSidecars());
    expect(contract.stem_refs.s_sc_groove_0.cold).toEqual(COLD);
    expect(contract.stem_refs.s_sc_groove_0.tail).toEqual(TAIL);
    expect(contract.stem_refs.s_sc_groove_3.tail).toEqual(TAIL);
    expect(contract.stem_refs.s_sc_groove_3).not.toHaveProperty('cold');
    expect(contract.stem_refs.s_sc_groove_1).not.toHaveProperty('cold');
    expect(contract.stem_refs.s_sc_groove_1).not.toHaveProperty('tail');
    // Nothing else changes: the arrangement is the one the plain manifest gets.
    expect(JSON.stringify(stripped(contract))).toBe(JSON.stringify(lower(read<BundleManifest>('manifest.json'))));
  });

  it('the procedural brain copies them too', () => {
    const plain = buildContract(read<BundleManifest>('manifest.json'), 'ab'.repeat(32), 7) as Record<string, any>;
    const carried = buildContract(withSidecars(), 'ab'.repeat(32), 7) as Record<string, any>;
    expect(carried.stem_refs.s_sc_groove_0).toMatchObject({ cold: COLD, tail: TAIL });
    expect(JSON.stringify(stripped(carried))).toBe(JSON.stringify(plain));
  });

  it('only the pinned shape travels: {content_hash, frames}', () => {
    const manifest = withSidecars();
    Object.assign(manifest.scenes[0].stems[0], { cold: { ...COLD, peak_db: -3, path: '/local/x.wav' } });
    expect(lower(manifest).stem_refs.s_sc_groove_0.cold).toEqual(COLD);
  });

  it('refresh rebuilds stem_refs from the NEW manifest, sidecars included', () => {
    const parent = lower(read<BundleManifest>('manifest.json'));
    const { contract } = refreshContract(withSidecars(), 'ef'.repeat(32), 11, parent, read<BundleManifest>('manifest.json'));
    expect((contract.stem_refs as Record<string, any>).s_sc_groove_0).toMatchObject({ cold: COLD, tail: TAIL });
  });

  it("remix and duels keep a parent's sidecars", () => {
    const parent = lower(withSidecars());
    const section = (parent.blocks as any[]).find((b) => b.kind === 'section');
    const remixed = remixContract(parent, 'p', { [section.block_id]: 'reroll' }) as Record<string, any>;
    expect(remixed.stem_refs.s_sc_groove_0).toMatchObject({ cold: COLD, tail: TAIL });
    const dueled = duelApply(parent, 'p', []) as Record<string, any>;
    expect(dueled.stem_refs.s_sc_groove_3.tail).toEqual(TAIL);
  });
});
