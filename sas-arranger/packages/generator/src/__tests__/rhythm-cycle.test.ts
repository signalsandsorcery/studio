/**
 * Rhythm cycle (brain-0.20.0, S-010) — the BRAIN stage of the drum-loop golden
 * fixture (sas-arranger/packages/contract/fixtures/rhythm-cycle, see its
 * README). A push-shaped manifest carrying measured `rhythm` features + an
 * LLM-shaped matrix that breaks the rules lower to contract.json byte for
 * byte, exactly as `cli.ts lower-matrix` does with production defaults (the
 * cli fold runs first). The render compiler (sas-gateway), the Ableton
 * exporter (sas-app) and the Live importer (sas-ableton-extension) consume
 * that contract in their own suites.
 *
 * UPDATE_GOLDEN=1 rewrites contract.json after an intentional change.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { BRAIN_VERSION } from '../generate';
import type { BundleManifest } from '../manifest';
import { lowerMatrix, type ArrangementMatrix } from '../matrix';
import { foldRhythm } from '../rhythm';

const FIXTURE = resolve(dirname(fileURLToPath(import.meta.url)), '../../../contract/fixtures/rhythm-cycle');
const BUNDLE_HASH = '9e'.repeat(32);
const SEED = 23;

const BEAT = 's_sc_verse_0';
const ACCENT = 's_sc_verse_1';
const KICK = 's_sc_drop_0';
const TOP = 's_sc_drop_1';
const PERC = 's_sc_drop_2';

function lowerFixture(): { contract: any; repairs: string[] } {
  const manifest = JSON.parse(readFileSync(resolve(FIXTURE, 'manifest.json'), 'utf8')) as BundleManifest;
  const matrix = JSON.parse(readFileSync(resolve(FIXTURE, 'matrix.json'), 'utf8')) as ArrangementMatrix;
  // cli.ts lower-matrix with production defaults: the rhythm fold, then peak
  // fill, seam hits and assets on; no AI seams, no brief/priors/locks.
  const lowered = lowerMatrix(foldRhythm(manifest), BUNDLE_HASH, SEED, matrix, undefined, {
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

const cells = (contract: any, id: string, section: number): string =>
  contract.plan.matrix.grid[id].slice((section - 1) * 8, section * 8);

describe('rhythm cycle — brain stage', () => {
  const { contract, repairs } = lowerFixture();
  const sections = (contract.blocks as any[]).filter((b) => b.kind === 'section');
  const blends = (contract.blocks as any[]).filter((b) => b.kind === 'blend');

  it('matches the golden contract.json byte for byte', () => {
    const json = `${JSON.stringify(contract, null, 2)}\n`;
    const file = resolve(FIXTURE, 'contract.json');
    if (process.env.UPDATE_GOLDEN === '1') writeFileSync(file, json);
    expect(json).toBe(readFileSync(file, 'utf8'));
    expect(contract.generator.version).toBe(BRAIN_VERSION);
  });

  it('stamps the measured stems and keeps what the desktop pushed', () => {
    const refs = contract.stem_refs;
    expect(refs[BEAT]).toMatchObject({ role: 'drums', name: 'beat1', rhythm: { class: 'foundation', role: 'drums', kick: true } });
    expect(refs[ACCENT]).toMatchObject({ role: 'fx', name: 'fx1', rhythm: { class: 'fx_accent', role: 'fx' } });
    expect(refs[KICK]).toMatchObject({ role: 'kick', name: 'kick1', rhythm: { class: 'foundation', kick: true } });
    expect(refs[KICK].rhythm.role).toBeUndefined();
    // Pushed as 'drums' (the sample category), heard as a ride groove.
    expect(refs[TOP]).toMatchObject({ role: 'drums', name: 'top1', rhythm: { class: 'groove_top', role: 'hats' } });
    expect(refs[PERC]).toMatchObject({ role: 'perc', name: 'perc1', rhythm: { class: 'perc_texture', role: 'perc' } });
  });

  it('the beat is on through every main section, rests where allowed', () => {
    expect(cells(contract, 'L01', 1)).toBe('00000000'); // intro rests
    expect(cells(contract, 'L01', 2)).toBe('11111111'); // verse: floor repair
    expect(cells(contract, 'L01', 3)).toBe('11111100'); // build: dropout before the drop kept
    expect(cells(contract, 'L01', 6)).toBe('00000000'); // breakdown rests
    expect(cells(contract, 'L05', 5)).toBe('11111111'); // groove: the kick carries scene B
    expect(repairs).toEqual(
      expect.arrayContaining([
        'foundation floor: L01 switched on for "verse" (A2) -- a beat carries every main section',
        'foundation floor: L05 switched on for "groove" (B2) -- a beat carries every main section',
      ])
    );
  });

  it('accents land on the arrival pass', () => {
    expect(cells(contract, 'L02', 2)).toBe('11110000');
    expect(cells(contract, 'L02', 6)).toBe('11110000');
  });

  it('the beat still loops (brain-0.19.0) inside its audible run', () => {
    const build = sections[2];
    expect((build.treatments ?? []).filter((t: any) => t.type === 'loop' && t.stem_ref === BEAT)).toEqual([
      { stem_ref: BEAT, bar: 3, type: 'loop', params: { bars: 2, window_bars: 1, src_bar: 1 } },
    ]);
  });

  it('groove → breakdown seam: the drum loops hold, the kick rolls into the change', () => {
    const seam = blends.find((b) => b.from_scene === 'sc_drop' && b.to_scene === 'sc_verse');
    const lane = (ref: string) => seam.lanes.find((l: any) => l.stem_ref === ref);
    expect(lane(KICK)).toMatchObject({ direction: 'hold', fill: 'stutter_roll' });
    expect(lane(PERC)).toMatchObject({ direction: 'hold', fill: 'stutter_roll' });
    expect(lane(TOP)).toMatchObject({ direction: 'hold' });
    expect(lane(TOP).fill).toBeUndefined();
    const groove = sections[4];
    expect((groove.treatments ?? []).find((t: any) => t.type === 'fill_roll16')).toMatchObject({ stem_ref: KICK });
  });
});
