/**
 * Refresh when a layer's AUDIO changed (Steve 2026-08-09): "I upload
 * significantly updated stems… the arranger is smart enough to know there
 * are new stems, because it tells me so. BUT when I click re-render I get
 * the same mix presented."
 *
 * The existing refresh suite covers assets being ADDED and layers being
 * added/removed. This one covers the case in that report: the SAME
 * (scene_id, track_id) layers, with different audio behind them. Identity is
 * ids, content is content_hash (blueprint §10) — so the arrangement must
 * carry over verbatim while every stem reference re-points at the NEW bytes.
 *
 * The failure this locks out is a refresh that carries the parent's contract
 * forward wholesale: structurally perfect, audibly identical, indistinguishable
 * from "nothing happened" to the person who just pushed new stems.
 */
import { describe, expect, it } from 'vitest';

import type { BundleManifest } from '../manifest';
import { lowerMatrix, type ArrangementMatrix } from '../matrix';
import { refreshContract, remapMatrix } from '../refresh';

const sha = (name: string): string =>
  `${'0'.repeat(54)}${name.padEnd(10, 'x').slice(0, 10)}`;

function stem(name: string, role: string, extra?: Record<string, unknown>) {
  return {
    content_hash: sha(name),
    track_id: `t_${name}`,
    name,
    role,
    family: null,
    volume: 0.8,
    pan: 0,
    lufs_i: -16,
    ...(extra ?? {}),
  };
}

function parentManifest(): BundleManifest {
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

/**
 * The re-push in the report: identical scenes, identical track ids, identical
 * ORDER — only the rendered audio moved. This is what a desktop re-render of
 * an edited track produces.
 */
function reRenderedManifest(changed: string[] = ['bass', 'pads']): BundleManifest {
  const m = parentManifest();
  for (const scene of m.scenes) {
    for (const s of scene.stems) {
      if (changed.includes(s.name as string)) s.content_hash = sha(`${s.name}-v2`);
    }
  }
  return m;
}

const parentMatrix = (): ArrangementMatrix => ({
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
  fades: [{ layer: 'L03', section: 1, fade: 'in', beats: 8 }],
  gains: { L02: -3 },
  treatments: [{ layer: 'L01', section: 1, bar: 8, type: 'fill_roll16' }],
});

const parentContract = (): Record<string, unknown> =>
  lowerMatrix(parentManifest(), 'aa'.repeat(32), 5, parentMatrix()).contract;

type StemRef = { content_hash: string; scene_id: string; track_id: string };
const stemRefs = (contract: Record<string, unknown>): Record<string, StemRef> =>
  contract.stem_refs as Record<string, StemRef>;

/** content_hash keyed by the identity that survives a re-push. */
function hashByIdentity(contract: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const ref of Object.values(stemRefs(contract))) {
    out[`${ref.scene_id}|${ref.track_id}`] = ref.content_hash;
  }
  return out;
}

describe('refreshContract — a layer\'s AUDIO changed (the reported bug)', () => {
  it('re-points every changed layer at the NEW content hash', () => {
    const { contract } = refreshContract(
      reRenderedManifest(), 'bb'.repeat(32), 5, parentContract(), parentManifest()
    );

    const hashes = hashByIdentity(contract);
    expect(hashes['sc_a|t_bass']).toBe(sha('bass-v2'));
    expect(hashes['sc_a|t_pads']).toBe(sha('pads-v2'));
    // …and leaves the untouched ones alone, so a refresh is not a re-roll.
    expect(hashes['sc_a|t_kick']).toBe(sha('kick'));
    expect(hashes['sc_b|t_keys']).toBe(sha('keys'));
  });

  it('produces a contract that DIFFERS from the parent — the whole point', () => {
    const parent = parentContract();
    const { contract } = refreshContract(
      reRenderedManifest(), 'bb'.repeat(32), 5, parent, parentManifest()
    );
    // If this ever passes as deep-equal, the user clicked "update" and got
    // their old mix back — exactly the report.
    expect(stemRefs(contract)).not.toEqual(stemRefs(parent));
    expect(JSON.stringify(contract)).not.toBe(JSON.stringify(parent));
  });

  it('carries no stale content hash anywhere in the contract', () => {
    const { contract } = refreshContract(
      reRenderedManifest(), 'bb'.repeat(32), 5, parentContract(), parentManifest()
    );
    const serialized = JSON.stringify(contract);
    expect(serialized).not.toContain(sha('bass'));
    expect(serialized).not.toContain(sha('pads'));
    expect(serialized).toContain(sha('bass-v2'));
    expect(serialized).toContain(sha('pads-v2'));
  });

  it('keeps the ARRANGEMENT identical — same sections, grid, fades, gains, treatments', () => {
    const parent = parentContract();
    const { contract } = refreshContract(
      reRenderedManifest(), 'bb'.repeat(32), 5, parent, parentManifest()
    );
    const plan = (c: Record<string, unknown>): Record<string, unknown> =>
      (c.plan as Record<string, unknown>).matrix as Record<string, unknown>;
    expect(plan(contract).sections).toEqual(plan(parent).sections);
    expect(plan(contract).grid).toEqual(plan(parent).grid);
    expect(plan(contract).fades).toEqual(plan(parent).fades);
    expect(plan(contract).gains).toEqual(plan(parent).gains);
    expect(plan(contract).treatments).toEqual(plan(parent).treatments);
  });

  it('reports no repairs — nothing vanished, nothing was added', () => {
    const { repairs } = refreshContract(
      reRenderedManifest(), 'bb'.repeat(32), 5, parentContract(), parentManifest()
    );
    expect(repairs.filter((r) => /no longer exists|vanished/u.test(r))).toEqual([]);
    // A re-render is emphatically not a "new layer" — it must not be
    // announced as silent-until-you-edit-it-in.
    expect(repairs.filter((r) => /was not in the parent mix/u.test(r))).toEqual([]);
  });

  it('handles EVERY layer changing at once (a full re-render of the project)', () => {
    const all = ['kick', 'bass', 'pads', 'kick2', 'keys'];
    const { contract, repairs } = refreshContract(
      reRenderedManifest(all), 'bb'.repeat(32), 5, parentContract(), parentManifest()
    );
    const hashes = hashByIdentity(contract);
    for (const name of all) {
      expect(hashes[`${name === 'kick2' ? 'sc_b' : name === 'keys' ? 'sc_b' : 'sc_a'}|t_${name}`])
        .toBe(sha(`${name}-v2`));
    }
    expect(repairs.filter((r) => /vanished|no longer exists/u.test(r))).toEqual([]);
  });

  it('stays deterministic: the same re-push refreshed twice is deep-equal', () => {
    const args = [reRenderedManifest(), 'bb'.repeat(32), 5, parentContract(), parentManifest()] as const;
    const a = refreshContract(...args);
    const b = refreshContract(...args);
    expect(a.contract).toEqual(b.contract);
  });

  it('advances again on a SECOND re-render (no "one refresh only" latch)', () => {
    // v1 → v2, then v2 → v3, each refresh chaining off the previous child.
    const v2Manifest = reRenderedManifest(['bass']);
    const first = refreshContract(
      v2Manifest, 'bb'.repeat(32), 5, parentContract(), parentManifest()
    );
    const v3Manifest = parentManifest();
    v3Manifest.scenes[0].stems[1].content_hash = sha('bass-v3');
    const second = refreshContract(
      v3Manifest, 'cc'.repeat(32), 5, first.contract, v2Manifest
    );
    expect(hashByIdentity(second.contract)['sc_a|t_bass']).toBe(sha('bass-v3'));
    expect(JSON.stringify(second.contract)).not.toContain(sha('bass-v2'));
  });

  it('picks up a changed stem even when a layer was added in the same push', () => {
    const m = reRenderedManifest(['bass']);
    m.scenes[0].stems.splice(1, 0, stem('newLead', 'lead')); // shifts every Lnn after it
    const { contract } = refreshContract(
      m, 'bb'.repeat(32), 5, parentContract(), parentManifest()
    );
    const hashes = hashByIdentity(contract);
    expect(hashes['sc_a|t_bass']).toBe(sha('bass-v2')); // identity survived the shift
    expect(hashes['sc_a|t_kick']).toBe(sha('kick'));
  });
});

describe('remapMatrix — content changes are not identity changes', () => {
  it('maps rows onto the same Lnn ids when only content_hash moved', () => {
    const repairs: string[] = [];
    const remapped = remapMatrix(
      parentMatrix(), parentManifest(), reRenderedManifest(), repairs
    );
    expect(remapped.grid).toEqual(parentMatrix().grid);
    expect(repairs).toEqual([]);
  });

  it('does not treat a re-rendered layer as a new one', () => {
    const repairs: string[] = [];
    remapMatrix(parentMatrix(), parentManifest(), reRenderedManifest(['kick']), repairs);
    expect(repairs).toEqual([]);
  });
});
