/** S-373: a beat-resolution edit from another device is named in the "didn't apply" list like any lane edit. */
import { describe, expect, it } from 'vitest';
import { asArrangementId, seedDoc, type SceneCatalog, type SceneId, type TrackId, type VariantId } from '@signalsandsorcery/arranger-contract';

import { changedTargets, describeOp } from '../remoteChanges';

const CATALOG: SceneCatalog = {
  scenes: [{ id: 'a' as SceneId, name: 'Verse', loopBars: 4, meter: '4/4' }],
  tracks: [{ id: 'kick' as TrackId, name: 'kick1', homeSceneId: 'a' as SceneId }],
};
const SEED = seedDoc(CATALOG, ['a'] as SceneId[], { arrangementId: asArrangementId('arr'), projectId: 'p' });

describe('set_layer_sub_bar (S-373)', () => {
  it('"beats of kick1 in Verse"; it changes that lane where the section plays', () => {
    const op = { op: 'set_layer_sub_bar', variantId: 'arr:v1' as VariantId, trackId: 'kick' as TrackId, subBar: { play: { '2': '0011' } } } as const;
    expect(describeOp(op, SEED, CATALOG)).toBe('beats of kick1 in Verse');
    expect(changedTargets([op], SEED).trackIds).toContain('kick');
  });
});
