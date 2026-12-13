/**
 * J15 frames never read past a stem (S-168). A run's end is rounded on the
 * absolute grid and its passes on the loop's own grid (n frames each), so the
 * last pass could come out one frame longer than the loop has left — a read
 * past the stem's end (Steve's yapyap at 89 bpm: 2071012 frames of a
 * 2071011-frame stem → STEM_MISMATCH → silent playback). Now:
 * - a run that CONTINUES into the next block plays that frame from the
 *   loop's start (a 1-frame trailing pass the next clip extends: exact);
 * - any other run ENDS with its loop, one frame early — under its tail, or
 *   inside a free end's declick, which a 1-frame last clip couldn't carry
 *   (sas-app's seam check heard that click).
 */
import { describe, expect, it } from 'vitest';

import { jsRound } from '../../time';
import type { SectionBlock } from '../../types';
import { planGeometry } from '../geometry';
import type { GeometryRun, SceneCatalog, SceneId, TrackId } from '../types';

/**
 * One lane of a `loopBars`-bar 4/4 stem, starting after `leadBars` bars of
 * nothing, playing `playBars` — and, with `thenBars`, carrying on through a
 * next block (its run then CONTINUES).
 */
function layout(loopBars: number, leadBars: number, playBars: number, thenBars = 0): { lowered: { blocks: SectionBlock[] }; catalog: SceneCatalog } {
  const catalog: SceneCatalog = {
    scenes: [{ id: 's' as SceneId, name: 's', loopBars, meter: '4/4' }],
    tracks: [{ id: 't' as TrackId, homeSceneId: 's' as SceneId }],
  };
  const blocks: SectionBlock[] = [];
  if (leadBars > 0) blocks.push({ block_id: 'lead', kind: 'section', scene_id: 's', section_handle: 'A', length_bars: leadBars, time_signature: '4/4', lanes: [] } as SectionBlock);
  blocks.push({
    block_id: 'play',
    kind: 'section',
    scene_id: 's',
    section_handle: 'A',
    length_bars: playBars,
    time_signature: '4/4',
    lanes: [{ stem_ref: 't', enter_bar: 1, fade_in_beats: 0, source_offset_beats: 0 }],
  } as SectionBlock);
  if (thenBars > 0) {
    blocks.push({
      block_id: 'then',
      kind: 'section',
      scene_id: 's',
      section_handle: 'A',
      length_bars: thenBars,
      time_signature: '4/4',
      lanes: [{ stem_ref: 't', enter_bar: 1, fade_in_beats: 0, source_offset_beats: ((playBars * 4) % (loopBars * 4)) }],
    } as SectionBlock);
  }
  return { lowered: { blocks }, catalog };
}

/** Every read inside its loop, the passes contiguous, and together exactly the run's frames. */
function expectSound(run: GeometryRun, where: string): void {
  const n = run.loopFrames!;
  let at = run.startFrame!;
  run.passes.forEach((p, i) => {
    const from = i === 0 ? run.sourceOffsetFrames! : 0;
    expect(p.startFrame, `${where} pass ${i} starts where the last ended`).toBe(at);
    expect(from + p.lengthFrames!, `${where} pass ${i} reads past the loop`).toBeLessThanOrEqual(n);
    at += p.lengthFrames!;
  });
  expect(at, `${where} the passes cover the run`).toBe(run.endFrame);
}

describe('the yapyap case (S-168): 89 bpm, a 64-beat stem, starting at beat 8', () => {
  it.each([48000, 44100])('%i Hz, the run ENDS (a tail): its last pass stops at the loop, the run with it — one frame before the grid', (sampleRate) => {
    const { lowered, catalog } = layout(16, 2, 16);
    const [run] = planGeometry(lowered, catalog, { bpm: 89, sampleRate }).layers[0].runs;
    const fpb = (sampleRate * 60) / 89;
    const n = jsRound(64 * fpb);
    expect([run.loopFrames, run.exit]).toEqual([n, 'tail']);
    const grid = jsRound(72 * fpb);
    expect([grid - 1, grid]).toContain(run.endFrame);
    expectSound(run, `${sampleRate}`);
    expect(run.passes.at(-1)!.lengthFrames).toBeGreaterThan(1); // never a 1-frame last clip
    if (sampleRate === 48000) {
      // The plan Steve's engine refused was [258876, 2071012) of a 2071011-frame stem.
      expect([run.startFrame, run.endFrame, run.coldEndFrame]).toEqual([258876, 2329887, 2329887]);
      expect(run.passes.map((p) => [p.startFrame, p.lengthFrames])).toEqual([[258876, 2071011]]);
    }
  });

  it('the run CONTINUES into the next block: the frame plays from the loop start (a 1-frame pass the next clip extends)', () => {
    const { lowered, catalog } = layout(16, 2, 16, 16);
    const [run, next] = planGeometry(lowered, catalog, { bpm: 89, sampleRate: 48000 }).layers[0].runs;
    expect([run.exit, next.continues]).toEqual(['continue', true]);
    expect(run.passes.map((p) => [p.startFrame, p.lengthFrames, p.sourceOffsetBeats])).toEqual([
      [258876, 2071011, 0],
      [2329887, 1, 0],
    ]);
    expect([run.endFrame, next.startFrame]).toEqual([2329888, 2329888]); // gapless
  });

  it('where nothing overflowed, the plan is exactly as before: one pass of the loop', () => {
    const { lowered, catalog } = layout(16, 3, 16); // starts at beat 12
    const [run] = planGeometry(lowered, catalog, { bpm: 89, sampleRate: 48000 }).layers[0].runs;
    expect(run.passes.map((p) => [p.startFrame, p.lengthFrames])).toEqual([[388315, 2071011]]);
  });

  it("the cloud's 'compiler' frames are untouched", () => {
    const { lowered, catalog } = layout(16, 2, 16);
    const [run] = planGeometry(lowered, catalog, { bpm: 89, sampleRate: 48000 }, { frames: 'compiler' }).layers[0].runs;
    expect(run.passes).toHaveLength(1);
    expect(run.endFrame! - run.startFrame!).toBe(jsRound(64 * ((48000 * 60) / 89))); // its own per-block rounding, as ever
  });
});

describe('no pass reads past its stem: bpm 60–200 (½ steps) × bar starts × loop lengths × run lengths, ending or carrying on', () => {
  it('every read inside its loop; carried-on runs exact and contiguous; ending runs at most 1 frame early, never a 1-frame last pass', () => {
    const problems: string[] = [];
    let runs = 0;
    let capped = 0;
    let trailing = 0;
    for (let bpm = 60; bpm <= 200; bpm += 0.5) {
      for (const sampleRate of [48000, 44100]) {
        const fpb = (sampleRate * 60) / bpm;
        for (const loopBars of [1, 2, 4, 8, 16]) {
          for (let lead = 0; lead < 8; lead++) {
            for (const playBars of [loopBars, 2 * loopBars, loopBars + Math.max(1, loopBars >> 1)]) {
              for (const thenBars of [0, loopBars]) {
                const { lowered, catalog } = layout(loopBars, lead, playBars, thenBars);
                const [run] = planGeometry(lowered, catalog, { bpm, sampleRate }).layers[0].runs;
                runs++;
                const where = `${bpm} bpm ${sampleRate} Hz loop ${loopBars} lead ${lead} play ${playBars} then ${thenBars}`;
                const grid = jsRound((lead + playBars) * 4 * fpb);
                if (run.startFrame !== jsRound(lead * 4 * fpb)) problems.push(`${where}: start moved`);
                if (thenBars > 0) {
                  if (run.exit !== 'continue') problems.push(`${where}: should continue`);
                  if (run.endFrame !== grid) problems.push(`${where}: a carried-on run's end moved`);
                } else {
                  if (run.endFrame !== grid && run.endFrame !== grid - 1) problems.push(`${where}: ended more than 1 frame early`);
                  if (run.endFrame === grid - 1) capped++;
                  if (run.passes.length > 1 && run.passes[run.passes.length - 1].lengthFrames === 1) problems.push(`${where}: a 1-frame last pass`);
                }
                let at = run.startFrame!;
                run.passes.forEach((p, i) => {
                  const from = i === 0 ? run.sourceOffsetFrames! : 0;
                  if (p.startFrame !== at) problems.push(`${where}: pass ${i} not contiguous`);
                  if (from + p.lengthFrames! > run.loopFrames!) problems.push(`${where}: pass ${i} reads past the loop`);
                  at += p.lengthFrames!;
                });
                if (at !== run.endFrame) problems.push(`${where}: passes don't cover the run`);
                if (thenBars > 0 && run.passes[run.passes.length - 1].lengthFrames === 1) trailing++;
              }
            }
          }
        }
      }
    }
    if (process.env.SAS_SWEEP) console.info(`SWEEP runs ${runs} capped ${capped} trailing ${trailing} problems ${problems.length}`);
    expect(problems.slice(0, 5)).toEqual([]);
    expect(runs).toBe(281 * 2 * 5 * 8 * 3 * 2);
    expect(capped).toBeGreaterThan(100); // teeth: both cases are common, not corners
    expect(trailing).toBeGreaterThan(100);
  }, 120_000);
});
