/**
 * Beat-resolution regions (S-373, contract 0.12.0): fixtures/literal/beats
 * and fixtures/literal/beats-6-8 are ordinary literal scenarios (SCENARIOS:
 * lower.test.ts pins ops / lowered / contract / geometry, geometry.test.ts
 * checks the render compiler's compiler.json read for read). Here: their
 * exact edges (exact.json; UPDATE_GOLDEN=1 rewrites it), that they really
 * pin insets, and J15 on the beat grid.
 */
import { describe, expect, it } from 'vitest';

import { jsRound } from '../../time';
import { planGeometry } from '../geometry';
import { lowerLiteral } from '../lower';
import type { ArrangementGeometry, GeometryRun } from '../types';
import { expectGolden } from './helpers';
import { beats, beats68 } from './scenarios';

const BEATS = [beats, beats68];

/** Only what an edge plan decides, per lane run (edges.test.ts's view). */
function edgeView(geometry: ArrangementGeometry) {
  const keys = [
    'blockId', 'startBeat', 'lengthBeats', 'sourceOffsetBeats', 'entry', 'entryLoopBeat', 'entryKey', 'coldEndBeat', 'exit',
    'exitLoopBeat', 'exitKey', 'tailKey', 'spanKey', 'continues', 'startFrame', 'endFrame', 'coldEndFrame', 'sourceOffsetFrames', 'segments',
  ] as const;
  const pick = (r: GeometryRun) => Object.fromEntries(keys.filter((k) => r[k] !== undefined).map((k) => [k, r[k]]));
  return {
    runs: geometry.layers.map((l) => ({ stemRef: l.stemRef, runs: l.runs.filter((r) => r.kind === 'lane').map(pick) })),
    edgeRenders: geometry.edgeRenders,
  };
}

describe('beat-resolution scenarios (fixtures/literal/beats, beats-6-8)', () => {
  it.each(BEATS.map((make) => [make().name, make] as const))('%s: exact edges, and the fixture pins insets', (_, make) => {
    const scenario = make();
    const lowered = lowerLiteral(scenario.doc, scenario.lowerCatalog);
    const tempo = { bpm: scenario.bpm, sampleRate: scenario.sampleRate };
    expectGolden(`literal/${scenario.name}/exact.json`, edgeView(planGeometry(lowered, scenario.lowerCatalog, tempo, { edges: 'exact' })));
    expect(lowered.blocks.some((b) => b.lanes.some((l) => l.enter_inset_beats || l.exit_inset_beats))).toBe(true);
  });

  it.each(BEATS.map((make) => [make().name, make] as const))('%s: J15 frames on the beat grid, every read inside its loop, no offset below 0', (_, make) => {
    const scenario = make();
    const lowered = lowerLiteral(scenario.doc, scenario.lowerCatalog);
    for (const edges of [undefined, 'exact'] as const) {
      const g = planGeometry(lowered, scenario.lowerCatalog, { bpm: scenario.bpm, sampleRate: scenario.sampleRate }, edges ? { edges } : {});
      const fpb = (g.sampleRate! * 60) / g.bpm;
      for (const layer of g.layers) {
        for (const run of layer.runs) {
          const n = jsRound(run.loopBeats * fpb);
          expect(run.startFrame).toBe(jsRound(run.startBeat * fpb));
          expect(run.sourceOffsetFrames).toBeGreaterThanOrEqual(0);
          expect(run.sourceOffsetFrames).toBeLessThan(n);
          let cursor = run.startFrame!;
          for (const pass of run.passes) {
            expect(pass.startFrame).toBe(cursor);
            cursor += pass.lengthFrames!;
          }
          expect(cursor).toBe(run.endFrame);
          for (const s of run.segments ?? []) expect(s.sourceOffsetFrames ?? 0).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });
});
