/**
 * The phone's plan (S-198) against the contract's own geometry: every voice
 * is a slice of a run read seam to seam (source(t) = (sourceOffsetFrames +
 * t − startFrame) mod N), so for every run of every literal scenario the
 * voices tile [startFrame, endFrame) exactly and match the compiler-frame
 * passes one for one; treatments become their clips; silences follow M / S
 * and the composer; the look-ahead wraps at the loop.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { applyOps, planGeometry, lowerLiteral, type ArrangementContract, type Op, type SceneCatalog, type TrackId } from '@signalsandsorcery/arranger-contract';

import { envelopeAt, liveVoices, livePlan, lookAhead, voicesBetween } from '../plan';
import { peaksOf } from '../peaks';

const FIXTURES = resolve(__dirname, '../../../../contract/fixtures/literal');
const read = <T,>(rel: string): T => JSON.parse(readFileSync(resolve(FIXTURES, rel), 'utf8')) as T;
const CATALOG = read<SceneCatalog>('catalog.json');
const CATALOG_FX = read<SceneCatalog>('catalog-fx.json');
const CATALOG_113 = read<SceneCatalog>('catalog-113.json');
const CATALOG_68 = read<SceneCatalog>('catalog-68.json'); // S-373: the 6/8 beat-resolution scenario
const scenarios = readdirSync(FIXTURES).filter((d) => {
  try {
    return readFileSync(resolve(FIXTURES, d, 'ops.json')) && readFileSync(resolve(FIXTURES, d, 'contract.json'));
  } catch {
    return false;
  }
});
const T = (s: string) => s as TrackId;

describe('voices = the compiler geometry, seam to seam', () => {
  it.each(scenarios)('%s: each run tiled exactly; one voice per compiler-frame pass', (name) => {
    const doc = applyOps(null, read<Op[]>(`${name}/ops.json`)).doc!;
    const contract = read<ArrangementContract>(`${name}/contract.json`);
    const catalog = name === 'treatments' ? CATALOG_FX : name.startsWith('long-113') ? CATALOG_113 : name === 'beats-6-8' ? CATALOG_68 : CATALOG;
    const plan = livePlan(doc, catalog, { bpm: 120, sampleRate: 48000, stemRefs: contract.stem_refs });
    const voices = liveVoices(plan);
    expect(voices.length).toBeGreaterThan(0);
    expect(new Set(voices.map((v) => v.id)).size).toBe(voices.length);
    for (const layer of plan.geometry.layers) {
      if (!plan.hashOf[layer.stemRef]) continue;
      layer.runs.forEach((run, r) => {
        const mine = voices.filter((v) => v.id.startsWith(`${layer.stemRef}|${r}|${run.startFrame}|`));
        const total = mine.reduce((n, v) => n + v.lengthFrames, 0);
        expect([name, layer.stemRef, r, total]).toEqual([name, layer.stemRef, r, run.endFrame! - run.startFrame!]);
        for (let i = 1; i < mine.length; i++) expect(mine[i].startFrame).toBe(mine[i - 1].startFrame + mine[i - 1].lengthFrames);
        for (const v of mine) expect(v.offsetFrame + v.lengthFrames).toBeLessThanOrEqual(run.loopFrames!);
        // Compiler frames: the passes ARE the seam-to-seam reads.
        for (const pass of run.passes) {
          if (pass.startFrame === undefined || !pass.lengthFrames) continue;
          expect(mine.some((v) => v.startFrame === pass.startFrame && v.lengthFrames === pass.lengthFrames)).toBe(true);
        }
      });
    }
  });

  it('the plan is the cloud compiler’s reading of the same doc (compiler frames, every treatment carved)', () => {
    const doc = applyOps(null, read<Op[]>('treatments/ops.json')).doc!;
    const plan = livePlan(doc, CATALOG_FX, { bpm: 120, sampleRate: 48000, stemRefs: read<ArrangementContract>('treatments/contract.json').stem_refs });
    const reference = planGeometry(lowerLiteral(doc, CATALOG_FX), CATALOG_FX, { bpm: 120, sampleRate: 48000 }, { frames: 'compiler', carve: 'all' });
    expect(plan.geometry).toEqual(reference);
    const clips = liveVoices(plan).filter((v) => v.job);
    expect(clips.length).toBe((reference.treatments ?? []).reduce((n, j) => n + j.clips.length, 0));
  });
});

describe('scene levels (S-270)', () => {
  it('the live player plays a scene level on every stem of the scene, a guest included, on top of its lane gain', () => {
    const doc = applyOps(null, read<Op[]>('scene-gains/ops.json')).doc!;
    const contract = read<ArrangementContract>('scene-gains/contract.json');
    const voices = liveVoices(livePlan(doc, CATALOG, { bpm: 120, sampleRate: 48000, stemRefs: contract.stem_refs }));
    const gainsOf = (ref: string) => [...new Set(voices.filter((v) => v.id.startsWith(`${ref}|`)).map((v) => Number(v.gain.toFixed(4))))];
    expect(gainsOf('t_a_kick')).toEqual([1.2589]); // +2 dB, its own section and as a guest in b
    expect(gainsOf('t_a_bass')).toEqual([1.4962]); // +1.5 lane, +2 scene
    expect(gainsOf('t_b_chords')).toEqual([0.4732]); // −3 lane, −3.5 scene
    expect(gainsOf('t_c_bell')).toEqual([1.1482]); // +1.2 by hand
  });
});

describe('what is silent, and what is near the playhead', () => {
  it("the arrangement's M / S silences rows; legacy composerSilenced is ignored for parity", () => {
    const base = applyOps(null, read<Op[]>('paint/ops.json')).doc!;
    const doc = applyOps(base, [{ op: 'set_track_mute', trackId: T('t_a_kick'), muted: true }], { catalog: CATALOG }).doc!;
    const plan = livePlan(doc, CATALOG, { bpm: 120, sampleRate: 48000, stemRefs: read<ArrangementContract>('paint/contract.json').stem_refs, composerSilenced: [T('t_b_lead')] });
    expect([...plan.silent].sort()).toEqual(['t_a_kick']);
  });

  it("the synced mix's push gain rides on the stem's voices; its pan goes to the row", () => {
    const doc = applyOps(null, read<Op[]>('paint/ops.json')).doc!;
    const contract = read<ArrangementContract>('paint/contract.json');
    const [ref, info] = Object.entries(contract.stem_refs)[0];
    const plain = liveVoices(livePlan(doc, CATALOG, { bpm: 120, sampleRate: 48000, stemRefs: contract.stem_refs }));
    const plan = livePlan(doc, CATALOG, { bpm: 120, sampleRate: 48000, stemRefs: contract.stem_refs, mix: { stem_gain_db: { [ref]: -6 }, stem_pan: { [ref]: -0.5 } } });
    const loud = liveVoices(plan);
    const mine = (vs: typeof plain) => vs.filter((v) => v.id.startsWith(`${ref}|`));
    expect(mine(loud).length).toBeGreaterThan(0);
    mine(loud).forEach((v, i) => expect(v.gain).toBeCloseTo(mine(plain)[i].gain * Math.pow(10, -6 / 20), 9));
    expect(plan.pan).toEqual({ [info.track_id]: -0.5 });
  });

  it('voices in a window; the look-ahead wraps at the loop; envelopes interpolate and hold', () => {
    const voices = [
      { id: 'a', startFrame: 0, lengthFrames: 100, offsetFrame: 0, gain: 1 },
      { id: 'b', startFrame: 100, lengthFrames: 100, offsetFrame: 0, gain: 1 },
      { id: 'c', startFrame: 300, lengthFrames: 50, offsetFrame: 0, gain: 1 },
    ];
    expect(voicesBetween(voices, 150, 310).map((v) => v.id)).toEqual(['b', 'c']);
    expect(lookAhead(900, 300, { start: 0, end: 1000 })).toEqual([
      { from: 900, to: 1000, after: 0 },
      { from: 0, to: 200, after: 100 },
    ]);
    expect(lookAhead(1500, 300, { start: 0, end: 1000 })).toEqual([{ from: 1500, to: 1800, after: 0 }]); // outside the loop: straight on
    const env = [{ frame: 0, gain: 0 }, { frame: 100, gain: 1 }];
    expect([envelopeAt(env, -5), envelopeAt(env, 50), envelopeAt(env, 500)]).toEqual([0, 0.5, 1]);
  });

  it('peaks from a decoded stem: four resolutions, one loop pass, channels merged', () => {
    const data = Float32Array.from({ length: 1000 }, (_, i) => (i % 2 ? 0.5 : -0.25));
    const buffer = { length: 1000, sampleRate: 48000, numberOfChannels: 2, getChannelData: () => data };
    const peaks = peaksOf(buffer);
    expect([peaks.loopFrames, peaks.levels.map((l) => [l.samplesPerPeak, l.max.length])]).toEqual([1000, [[64, 16], [256, 4], [1024, 1], [4096, 1]]]);
    expect([peaks.levels[0].min[0], peaks.levels[0].max[0]]).toEqual([-0.25, 0.5]);
  });
});
