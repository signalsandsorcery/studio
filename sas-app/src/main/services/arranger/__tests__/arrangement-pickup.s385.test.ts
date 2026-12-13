/**
 * @jest-environment node
 *
 * S-385 (contract 0.14.0, D-179 / D-180): the song's PICKUP BARS in the desktop planner and the
 * agent-facing summary. N bars before bar 1 play the first section's loop BACKWARD from its downbeat
 * (the contract's lowering: every layer sounding at that downbeat carries back, in phase; a layer silent
 * there is silent in the pickup); the timeline's frame 0 is the pickup's start.
 *   - the contract's own pickup fixture plans from EXACTLY its golden geometry (the pickup laid out
 *     first), and the engine plan carries it: each pickup run is covered frame-exactly from frame 0, in
 *     phase; the instances start after it; the kick's fade-in starts at the song start;
 *   - Motion (`motionAnchors`): the pickup's host is the FIRST section's scene — a home layer carried
 *     back adds no anchor at the song start, a guest anchors there as any guest run does;
 *   - meters: the engine counts bars from frame 0 (meters[0] = bar 1) and checks every later meter's bar
 *     against the frames before it, so a meter change after a pickup names its bar on that grid;
 *   - N = 0 plans byte-identically to an arrangement that never had pickup bars; an empty arrangement
 *     with pickup bars plans nothing;
 *   - summarizeArrangement (arrangement_get): pickupBars / pickupQn; startQn and totalQn count from the
 *     song start (as the lowering's beats and the loop tools' beats do); startBar never moves;
 *   - planPickupBars reads the pickup back from a built plan (arrangement_status's song bar).
 *
 * S-591C: the planner cases (pickup fixture, meters, N = 0) went with the removed legacy planner.
 */
import * as fs from 'fs';
import * as path from 'path';
import { applyOps, lowerLiteral, type ArrangementDoc, type Op, type SceneCatalog } from '@signalsandsorcery/arranger-contract';

import { summarizeArrangement } from '../arrangement-editing';

const FIXTURES = path.resolve(__dirname, '../../../../../../sas-arranger/packages/contract/fixtures/literal');
const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(path.join(FIXTURES, file), 'utf8')) as T;
const CATALOG = readJson<SceneCatalog>('catalog.json');

function docOf(ops: Op[]): ArrangementDoc {
  const applied = applyOps(null, ops, { catalog: CATALOG });
  if (!applied.doc || applied.dropped.length > 0) throw new Error(`ops dropped: ${JSON.stringify(applied.dropped)}`);
  return applied.doc;
}

const FIXTURE_OPS = readJson<Op[]>('pickup/ops.json');
const WITHOUT_PICKUP = FIXTURE_OPS.filter((op) => op.op !== 'set_pickup_bars');

describe('summarizeArrangement: positions from the song start, song bars from the first downbeat (S-385)', () => {
  it('the fixture: pickupBars 3 (12 qn); the chorus starts at qn 12 on bar 1, the verse at qn 44 on bar 9; 60 qn in all', () => {
    const doc = docOf(FIXTURE_OPS);
    const summary = summarizeArrangement(doc, CATALOG);
    expect(summary).toMatchObject({ pickupBars: 3, pickupQn: 12, totalBars: 12, totalQn: 60 });
    expect(summary.instances.map((i) => [i.startBar, i.startQn])).toEqual([[1, 12], [9, 44]]);
    // The same beats the lowering (and so the engine's frames and the loop tools) count.
    const lowered = lowerLiteral(doc, CATALOG);
    expect(summary.instances.map((i) => i.startQn)).toEqual(lowered.markers.map((m) => m.startBeat));
    expect(summary.totalQn).toBe(lowered.totalBeats);
  });

  it('without pickup bars: pickupBars 0 and every position as before', () => {
    const summary = summarizeArrangement(docOf(WITHOUT_PICKUP), CATALOG);
    expect(summary).toMatchObject({ pickupBars: 0, pickupQn: 0, totalBars: 12, totalQn: 48 });
    expect(summary.instances.map((i) => [i.startBar, i.startQn])).toEqual([[1, 0], [9, 32]]);
  });

  it('the pickup takes the FIRST section\'s meter: 2 bars before a 3/4 section are 6 qn', () => {
    const doc = docOf([
      { op: 'create_arrangement', arrangementId: 'arr-w' as never, projectId: 'p', name: 'waltz' },
      { op: 'insert_instance', instanceId: 'arr-w:i1' as never, orderKey: 'a0', newVariant: { variantId: 'arr-w:v1' as never, sceneId: 'sc_c' as never, lengthBars: 4, newLayers: 'on' } },
      { op: 'set_pickup_bars', pickupBars: 2 },
    ]);
    const summary = summarizeArrangement(doc, CATALOG);
    expect(summary).toMatchObject({ pickupBars: 2, pickupQn: 6, totalQn: 18 });
    expect(summary.instances[0]).toMatchObject({ startBar: 1, startQn: 6 });
    expect(lowerLiteral(doc, CATALOG).pickup?.beats).toBe(6);
  });
});
