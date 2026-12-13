/** S-385: the song's pickup bars from another device are named in the "didn't apply" list and flash the section they lead in to. */
import { describe, expect, it } from 'vitest';
import { asArrangementId, seedDoc, type SceneCatalog, type SceneId, type TrackId } from '@signalsandsorcery/arranger-contract';

import { changedTargets, describeOp } from '../remoteChanges';

const CATALOG: SceneCatalog = {
  scenes: [
    { id: 'a' as SceneId, name: 'Verse', loopBars: 4, meter: '4/4' },
    { id: 'b' as SceneId, name: 'Chorus', loopBars: 8, meter: '4/4' },
  ],
  tracks: [{ id: 'kick' as TrackId, name: 'kick1', homeSceneId: 'a' as SceneId }],
};
const SEED = seedDoc(CATALOG, ['b', 'a'] as SceneId[], { arrangementId: asArrangementId('arr'), projectId: 'p' });

describe('set_pickup_bars (S-385)', () => {
  it('"the pickup bars"; it changes the first section', () => {
    const op = { op: 'set_pickup_bars', pickupBars: 2 } as const;
    expect(describeOp(op, SEED, CATALOG)).toBe('the pickup bars');
    expect(changedTargets([op], SEED).instanceIds).toEqual(['arr:i1']);
    expect(changedTargets([op], { ...SEED, instances: {} }).instanceIds).toEqual([]);
  });
});
