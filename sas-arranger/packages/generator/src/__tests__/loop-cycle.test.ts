/**
 * Loop cycle (brain-0.19.0) — the BRAIN stage of the bar-loop golden fixture
 * (sas-arranger/packages/contract/fixtures/loop-cycle, see its README). The
 * push-shaped manifest + an LLM-shaped matrix lower to contract.json byte for
 * byte, exactly as `cli.ts lower-matrix` does with production defaults. The
 * render compiler (sas-gateway), the Ableton exporter (sas-app) and the Live
 * importer (sas-ableton-extension) consume that contract in their own suites.
 *
 * UPDATE_GOLDEN=1 rewrites contract.json after an intentional change.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loopGeometry, loopSourceBarAt } from '@signalsandsorcery/arranger-contract';
import { describe, expect, it } from 'vitest';

import { BRAIN_VERSION } from '../generate';
import type { BundleManifest } from '../manifest';
import { lowerMatrix, type ArrangementMatrix } from '../matrix';

const FIXTURE = resolve(dirname(fileURLToPath(import.meta.url)), '../../../contract/fixtures/loop-cycle');
const BUNDLE_HASH = '5a'.repeat(32);
const SEED = 11;

const KICK = 's_sc_groove_0';
const HATS = 's_sc_groove_1';
const BASS = 's_sc_groove_2';
const PADS = 's_sc_groove_3';
const KEYS = 's_sc_groove_4';
const CHORDS = 's_sc_lift_1';
const LEAD = 's_sc_lift_2';

function lowerFixture(): { contract: any; repairs: string[] } {
  const manifest = JSON.parse(readFileSync(resolve(FIXTURE, 'manifest.json'), 'utf8')) as BundleManifest;
  const matrix = JSON.parse(readFileSync(resolve(FIXTURE, 'matrix.json'), 'utf8')) as ArrangementMatrix;
  // cli.ts lower-matrix with production defaults: peak fill, seam hits and
  // assets on, no AI seams, no brief/priors/locks. The fixture has no
  // same-role stems, so implicit alternatives change nothing.
  const lowered = lowerMatrix(manifest, BUNDLE_HASH, SEED, matrix, undefined, {
    style: undefined,
    aiSeams: false,
    seamHits: true,
    assets: true,
    priors: null,
    peakFill: true,
    brief: null,
    lockedTiles: [],
  });
  return { contract: lowered.contract, repairs: lowered.repairs };
}

const loops = (block: any, ref: string): any[] =>
  (block.treatments ?? []).filter((t: any) => t.type === 'loop' && t.stem_ref === ref);

describe('loop cycle — brain stage', () => {
  const { contract, repairs } = lowerFixture();
  const sections = (contract.blocks as any[]).filter((b) => b.kind === 'section');
  const [intro, groove, drop, outro] = sections;

  it('matches the golden contract.json byte for byte', () => {
    const json = `${JSON.stringify(contract, null, 2)}\n`;
    const file = resolve(FIXTURE, 'contract.json');
    if (process.env.UPDATE_GOLDEN === '1') writeFileSync(file, json);
    expect(json).toBe(readFileSync(file, 'utf8'));
    expect(contract.generator.version).toBe(BRAIN_VERSION);
    expect(contract.bundle_hash).toBe(BUNDLE_HASH);
    expect(contract.generator.seed).toBe(SEED);
  });

  it('intro: the keys hold is mirrored onto the pads', () => {
    expect(loops(intro, KEYS)).toEqual([
      { stem_ref: KEYS, bar: 5, type: 'loop', params: { bars: 4, window_bars: 1, src_bar: 1 } },
    ]);
    expect(loops(intro, PADS)).toEqual([
      { stem_ref: PADS, bar: 5, type: 'loop', params: { bars: 4, window_bars: 1, src_bar: 1, follows: KEYS } },
    ]);
  });

  it('groove: the hats loop alone, the bass hold carries the pads, the stutter inside it drops', () => {
    expect(loops(groove, HATS)).toEqual([
      { stem_ref: HATS, bar: 9, type: 'loop', params: { bars: 2, window_bars: 1, src_bar: 2 } },
    ]);
    expect(loops(groove, BASS)).toEqual([
      { stem_ref: BASS, bar: 13, type: 'loop', params: { bars: 4, window_bars: 2, src_bar: 3 } },
    ]);
    expect(loops(groove, PADS)).toEqual([
      { stem_ref: PADS, bar: 13, type: 'loop', params: { bars: 4, window_bars: 2, src_bar: 3, follows: BASS } },
    ]);
    const types = (groove.treatments as any[]).map((t) => `${t.stem_ref}:${t.type}@${t.bar}`);
    expect(types).not.toContain(`${BASS}:stutter@16`);
    expect(types).toEqual(expect.arrayContaining([`${KICK}:fill_roll8@8`, `${KICK}:fill_roll8@15`, `${KICK}:fill_roll16@16`]));
    expect(repairs.some((r) => r.includes('stutter on') && r.includes('sits inside a loop'))).toBe(true);
  });

  it('drop: the lead follows the chords and its own clashing loop is dropped', () => {
    expect(loops(drop, CHORDS)).toEqual([
      { stem_ref: CHORDS, bar: 7, type: 'loop', params: { bars: 2, window_bars: 1, src_bar: 1 } },
    ]);
    expect(loops(drop, LEAD)).toEqual([
      { stem_ref: LEAD, bar: 7, type: 'loop', params: { bars: 2, window_bars: 1, src_bar: 1, follows: CHORDS } },
    ]);
    expect(repairs.some((r) => r.includes('repeats a different source bar'))).toBe(true);
  });

  it('outro: the kick loop clamps to where the kick plays; the pads hold alone', () => {
    expect(loops(outro, KICK)).toEqual([
      { stem_ref: KICK, bar: 3, type: 'loop', params: { bars: 2, window_bars: 1, src_bar: 1 } },
    ]);
    expect(loops(outro, PADS)).toEqual([
      { stem_ref: PADS, bar: 1, type: 'loop', params: { bars: 8, window_bars: 2, src_bar: 7 } },
    ]);
    expect(JSON.stringify(outro.treatments)).not.toContain('follows');
    expect(repairs.some((r) => r.includes('clamped to 3–4 where it plays'))).toBe(true);
  });

  it('snapshots only authored loops; every block loop is exact geometry that holds the harmony', () => {
    expect(JSON.stringify(contract.plan.matrix)).not.toContain('follows');
    for (const block of sections) {
      const held = new Map<number, number>();
      for (const t of (block.treatments as any[]).filter((x) => x.type === 'loop')) {
        const stemBars = contract.stem_refs[t.stem_ref].bars;
        const g = loopGeometry(t, block.length_bars, stemBars)!;
        expect(g).toEqual({
          startBar: t.bar, endBar: t.bar + t.params.bars - 1, windowBars: t.params.window_bars, srcBar: t.params.src_bar,
        });
        if (contract.stem_refs[t.stem_ref].family !== 'harmonic') continue;
        for (let bar = g.startBar; bar <= g.endBar; bar++) {
          const src = loopSourceBarAt(g, bar)!;
          expect(held.get(bar) ?? src, `${block.block_id} bar ${bar}`).toBe(src);
          held.set(bar, src);
        }
      }
    }
  });
});
