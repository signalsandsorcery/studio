/**
 * Instance labels (S-108): a scene that appears ONCE shows its bare name —
 * default names already end in a number ("Scene 1"), so "Scene 1 1" read
 * badly — and only a repeated scene is numbered, clearly: "Chorus (2)".
 * A label the user set is shown as set. The handles (A1, B2) are unchanged.
 */
import { describe, expect, it } from 'vitest';

import { asArrangementId, seedDoc, timelineSlots, type SceneCatalog, type SceneId } from '@signalsandsorcery/arranger-contract';

import { buildTimelineModel } from '../editor/model';
import { applyAll, CATALOG, I, seeded } from './fixtures';

const labels = (doc: ReturnType<typeof seeded>, catalog: SceneCatalog = CATALOG) => buildTimelineModel(doc, catalog).instances.map((i) => [i.handle, i.label]);

describe('instance labels', () => {
  it('a scene once: its bare name; repeated: every instance numbered "(n)"', () => {
    expect(labels(seeded(['sc_a', 'sc_b', 'sc_a', 'sc_c', 'sc_a']))).toEqual([
      ['A1', 'verse (1)'],
      ['B1', 'chorus'],
      ['A2', 'verse (2)'],
      ['C1', 'bridge'],
      ['A3', 'verse (3)'],
    ]);
  });

  it('default scene names that end in a number stay readable', () => {
    const catalog: SceneCatalog = { scenes: [{ id: 's1' as SceneId, name: 'Scene 1', loopBars: 4, meter: '4/4' }, { id: 's2' as SceneId, name: 'Scene 2', loopBars: 4, meter: '4/4' }], tracks: [] };
    const d = seedDoc(catalog, ['s1', 's2', 's2'] as SceneId[], { arrangementId: asArrangementId('arr'), projectId: 'p' });
    expect(labels(d, catalog).map(([, label]) => label)).toEqual(['Scene 1', 'Scene 2 (1)', 'Scene 2 (2)']);
  });

  it('a label the user set wins; the clipboard/tool slots say the same', () => {
    const doc = applyAll(seeded(['sc_a', 'sc_a']), [{ op: 'set_instance_label', instanceId: I('arr:i2'), label: 'Drop' }]);
    expect(labels(doc).map(([, label]) => label)).toEqual(['verse (1)', 'Drop']);
    expect(timelineSlots(doc, CATALOG).map((s) => s.label)).toEqual(['verse (1)', 'Drop']);
    expect(timelineSlots(seeded(), CATALOG).map((s) => s.label)).toEqual(['verse', 'chorus', 'bridge']);
  });
});
