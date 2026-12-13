/** S-381: a clip's own fade or level from another device is named in the "didn't apply" list like any lane edit. */
import { describe, expect, it } from 'vitest';
import { asArrangementId, seedDoc, type SceneCatalog, type SceneId, type TrackId, type VariantId } from '@signalsandsorcery/arranger-contract';

import { changedTargets, describeOp } from '../remoteChanges';

const CATALOG: SceneCatalog = {
  scenes: [{ id: 'a' as SceneId, name: 'Verse', loopBars: 4, meter: '4/4' }],
  tracks: [{ id: 'kick' as TrackId, name: 'kick1', homeSceneId: 'a' as SceneId }],
};
const SEED = seedDoc(CATALOG, ['a'] as SceneId[], { arrangementId: asArrangementId('arr'), projectId: 'p' });

describe('set_clip_fade / set_clip_gain (S-381)', () => {
  it('"a clip\'s fade on kick1 in Verse", "a clip\'s level on kick1 in Verse"; each changes that lane where the section plays', () => {
    const fade = { op: 'set_clip_fade', variantId: 'arr:v1' as VariantId, trackId: 'kick' as TrackId, bar: 3, atBeats: 0, fadeOutBeats: 2 } as const;
    const gain = { op: 'set_clip_gain', variantId: 'arr:v1' as VariantId, trackId: 'kick' as TrackId, bar: 3, atBeats: 0, gainDb: -6 } as const;
    expect(describeOp(fade, SEED, CATALOG)).toBe("a clip's fade on kick1 in Verse");
    expect(describeOp(gain, SEED, CATALOG)).toBe("a clip's level on kick1 in Verse");
    expect(changedTargets([fade], SEED).trackIds).toContain('kick');
    expect(changedTargets([gain], SEED).trackIds).toContain('kick');
  });
});
