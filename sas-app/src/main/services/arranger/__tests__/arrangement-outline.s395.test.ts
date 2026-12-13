/**
 * @jest-environment node
 *
 * S-395 (SDK 3.23.0): getArrangementOutline's song order, from a real migrated DB (seedArrangerProject: Verse 4 bars
 * 4/4, Hook 2 bars 6/8). Order, startBar, bars, occurrence, the RAW label only (never the summary's "Verse (2)"), no
 * role; pickupBars when > 0 (S-385); null with no arrangement, `{ sections: [] }` for an empty one; an instance whose
 * variant is gone is skipped. (S-591C: the arrangement_get parity case drove the legacy runtime; it is gone with it.)
 */



import { asInstanceId, asVariantId, keyBetween, orderedInstances, type ArrangementDoc, type InstanceId } from '@signalsandsorcery/arranger-contract';
import { loadArrangementOutline, outlineFromSummary } from '../arrangement-outline';
import { summarizeArrangement } from '../arrangement-editing';
import { buildSceneCatalog } from '../arrangement-catalog';
import { ArrangementWorkspace } from '../arrangement-workspace';
import { seedArrangerProject, type SeededArrangerProject } from './arranger-stem-fixtures';


let p: SeededArrangerProject;
let ws: ArrangementWorkspace;
let arrangementId: string;
let n = 0;

function doc(): ArrangementDoc {
  const d = ws.load(p.projectId, arrangementId);
  if (!d) throw new Error('no arrangement');
  return d;
}

/** Song: Verse · Hook · Verse (a linked copy, labelled "Last verse") · Hook (labelled "  " = no label). */
function buildSong(): { verse2: InstanceId; hook2: InstanceId } {
  const ordered = orderedInstances(doc());
  const [verse, hook] = ordered;
  const lastKey = ordered[ordered.length - 1].orderKey;
  const verse2 = asInstanceId(`inst-v2-${++n}`);
  const hook2 = asInstanceId(`inst-h2-${++n}`);
  const k1 = keyBetween(lastKey, null);
  const k2 = keyBetween(k1, null);
  ws.apply(
    p.projectId,
    arrangementId,
    [
      { op: 'duplicate_instance', sourceInstanceId: verse.id, newInstanceId: verse2, orderKey: k1, linked: true },
      { op: 'duplicate_instance', sourceInstanceId: hook.id, newInstanceId: hook2, orderKey: k2, linked: true },
      { op: 'set_instance_label', instanceId: verse2, label: 'Last verse' },
      { op: 'set_instance_label', instanceId: hook2, label: '  ' },
    ],
    'edit',
    'test song'
  );
  return { verse2, hook2 };
}

beforeEach(async () => {
  jest.clearAllMocks();
  p = await seedArrangerProject('outline');
  ws = new ArrangementWorkspace({ db: p.db });
  arrangementId = ws.getOrCreateProjectArrangement(p.projectId); // #0 Verse (4 bars), #1 Hook (2 bars)
});
afterEach(() => {
  p.destroy();
});

describe('getArrangementOutline (S-395)', () => {
  it('a seeded arrangement: the sections in play order, 1-based song bars, occurrence 1, no label, no role', () => {
    const outline = loadArrangementOutline(p.db, p.projectId);
    expect(outline).toEqual({
      sections: [
        { instanceId: expect.any(String), sceneId: p.sceneA, sceneName: 'Verse', startBar: 1, bars: 4, occurrence: 1 },
        { instanceId: expect.any(String), sceneId: p.sceneB, sceneName: 'Hook', startBar: 5, bars: 2, occurrence: 1 },
      ],
    });
    for (const s of outline?.sections ?? []) {
      expect('role' in s).toBe(false);
      expect('label' in s).toBe(false);
    }
  });

  it('repeats count occurrences; only a RAW, non-blank label is passed through', () => {
    const { verse2, hook2 } = buildSong();
    const outline = loadArrangementOutline(p.db, p.projectId);
    expect(outline?.sections.map((s) => [s.sceneName, s.startBar, s.bars, s.occurrence, s.label])).toEqual([
      ['Verse', 1, 4, 1, undefined],
      ['Hook', 5, 2, 1, undefined],
      ['Verse', 7, 4, 2, 'Last verse'],
      ['Hook', 11, 2, 2, undefined],
    ]);
    expect(outline?.sections[2].instanceId).toBe(verse2);
    expect(outline?.sections[3].instanceId).toBe(hook2);
    // The summary's label is the editor's default ("Verse (1)") — never leaked into the outline.
    const summary = summarizeArrangement(doc(), buildSceneCatalog(p.db, p.projectId));
    expect(summary.instances[0].label).toBe('Verse (1)');
  });

  it('pickup bars are reported when > 0; startBar still counts from the first section\'s downbeat', () => {
    ws.apply(p.projectId, arrangementId, [{ op: 'set_pickup_bars', pickupBars: 2 }], 'edit', 'Pickup');
    const outline = loadArrangementOutline(p.db, p.projectId);
    expect(outline?.pickupBars).toBe(2);
    expect(outline?.sections.map((s) => s.startBar)).toEqual([1, 5]);
  });

  it('no arrangement → null (the other project has scenes but no arrangement); empty → { sections: [] }', () => {
    expect(loadArrangementOutline(p.db, p.otherProjectId)).toBeNull();
    expect(loadArrangementOutline(p.db, 'no-such-project')).toBeNull();
    for (const inst of orderedInstances(doc())) {
      ws.apply(p.projectId, arrangementId, [{ op: 'delete_instance', instanceId: inst.id }], 'edit', 'delete');
    }
    expect(loadArrangementOutline(p.db, p.projectId)).toEqual({ sections: [] });
  });

  it('an instance whose variant is gone is skipped (pure mapping)', () => {
    const d = doc();
    const [verse] = orderedInstances(d);
    const broken: ArrangementDoc = {
      ...d,
      instances: { ...d.instances, [verse.id]: { ...verse, variantId: asVariantId('missing-variant') } },
    };
    const outline = outlineFromSummary(broken, summarizeArrangement(broken, buildSceneCatalog(p.db, p.projectId)));
    expect(outline.sections.map((s) => s.sceneName)).toEqual(['Hook']);
  });
});
