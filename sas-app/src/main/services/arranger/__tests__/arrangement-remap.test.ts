/**
 * @jest-environment node
 *
 * S-230 (D-097) / S-550 A2: the arrangement remap (arrangement-remap.ts), which the v1 -> core convert (plan-builder)
 * runs on every project's arrangement: the document re-keyed losslessly — every lane field, mute / solo, a library
 * variant, keys from newer contract versions, a lane of a track no longer in the composition — into a new arrangement
 * id, scenes and tracks through their maps, unmapped ids kept, arrangement-scoped ids kept; and the arrangement-scoped
 * plugin_data entries (the compose-mute-split marker) following it.
 * S-591C: the .sas archive's export / import / block validation (arrangement-archive.ts) and the ruler-loop view
 * state went with them (no production caller); the remap cases stay, on the live module.
 * Real fixture SQLite and the real contract package.
 */
import {
  asTrackId,
  orderedInstances,
  type ArrangementDoc,
  type LayerLane,
  type VariantId,
} from '@signalsandsorcery/arranger-contract';
import { loadArrangement, writeArrangement } from '../arrangement-store';
import { ArrangementWorkspace } from '../arrangement-workspace';
import { MUTE_SPLIT_KEY, MUTE_SPLIT_PLUGIN_ID } from '../compose-mute-split-marker';
import { remapArrangementDoc, remapArrangementScopedEntry } from '../arrangement-remap';
import { seedArrangerProject, type SeededArrangerProject } from './arranger-stem-fixtures';

let p: SeededArrangerProject;
let ws: ArrangementWorkspace;
let n: number;

beforeEach(async () => {
  p = await seedArrangerProject('archive');
  n = 0;
  ws = new ArrangementWorkspace({ db: p.db, newId: () => `id-${++n}` });
});
afterEach(() => p.destroy());

const DELETED_TRACK = 'track-deleted-from-the-composition';

/** A seeded arrangement enriched with every field a lane / variant / instance / doc can carry. */
function richArrangement(): { id: string; doc: ArrangementDoc; v1: VariantId; v2: VariantId } {
  const res = ws.createArrangement(p.projectId, { name: 'Album cut', seed: true });
  if (!res.doc) throw new Error('no doc');
  const seeded = res.doc;
  const [first, second] = orderedInstances(seeded);
  const v1 = first.variantId;
  const v2 = second.variantId;
  const next = structuredClone(seeded);
  next.instances[first.id] = { ...next.instances[first.id], label: 'Intro', color: '#ff3366' };
  const lane = (l: Record<string, unknown>): LayerLane => l as LayerLane;
  const variant1 = next.variants[v1];
  variant1.name = 'Verse (long)';
  variant1.layers[asTrackId(p.tracks.a1)] = lane({
    play: { mask: '0011' },
    fadeInBeats: 2,
    fadeInCurve: 'sCurve',
    gainDb: -3,
    gainEnvelope: [
      { beat: 0, db: -6 },
      { beat: 8, db: 0 },
    ],
    splits: [8],
    treatments: [{ id: 't1', type: 'stutter', bar: 2, params: { rate: 16 } }],
  });
  variant1.layers[asTrackId(p.tracks.a2)] = lane({
    phase: 'run',
    phaseOffsetBeats: 1,
    phaseSegments: [{ fromBar: 3, offsetBeats: 2 }],
    fadeOutBeats: 4,
    fadeOutCurve: 'linear',
    treatments: [{ id: 't2', type: 'asset_hit', bar: 1, params: { hit_beats: 4, gain_db: -2 } }],
    laneFromTheFuture: { kept: true },
  });
  variant1.layers[asTrackId(DELETED_TRACK)] = lane({ play: 'off', gainDb: -1 });
  Object.assign(variant1, { variantFromTheFuture: 'kept' });
  const variant2 = next.variants[v2];
  Object.assign(variant2, { inLibrary: true, name: 'Library chorus' });
  next.trackStates = { [asTrackId(p.tracks.a1)]: { muted: true }, [asTrackId(p.tracks.b1)]: { soloed: true } };
  Object.assign(next.instances[second.id], { instanceFromTheFuture: 7 });
  Object.assign(next, { docFromTheFuture: { nested: [1, 'two'] } });
  writeArrangement(p.db, p.projectId, seeded, next);
  const doc = loadArrangement(p.db, p.projectId, res.arrangementId);
  if (!doc) throw new Error('not loadable');
  return { id: res.arrangementId, doc, v1, v2 };
}

const IDS = (): { scenes: Map<string, string>; tracks: Map<string, string> } => ({
  scenes: new Map([
    [p.sceneA, 'new-scene-a'],
    [p.sceneB, 'new-scene-b'],
  ]),
  tracks: new Map([
    [p.tracks.a1, 'new-a1'],
    [p.tracks.a2, 'new-a2'],
    [p.tracks.b1, 'new-b1'],
    [p.tracks.loop, 'new-loop'],
  ]),
});

describe('the document remap', () => {
  it('equal to the original, re-keyed: scenes and tracks through the maps, unmapped and arrangement-scoped ids kept, future keys kept', () => {
    const { doc, v1 } = richArrangement();
    const ids = IDS();
    const maps = { arrangementId: 'restored-arr', projectId: p.otherProjectId, sceneIds: ids.scenes, trackIds: ids.tracks };
    const before = structuredClone(doc);
    const back = remapArrangementDoc(doc, maps);
    expect(back.id).toBe('restored-arr');
    expect(back.projectId).toBe(p.otherProjectId);
    expect(new Set(Object.values(back.variants).map((v) => v.sceneId))).toEqual(new Set(['new-scene-a', 'new-scene-b']));
    const lanes = back.variants[v1].layers;
    expect(Object.keys(lanes)).toEqual(expect.arrayContaining(['new-a1', 'new-a2', DELETED_TRACK]));
    expect(lanes[asTrackId('new-a2')]).toMatchObject({ treatments: [{ id: 't2', type: 'asset_hit' }], laneFromTheFuture: { kept: true } });
    expect(back.trackStates).toEqual({ [asTrackId('new-a1')]: { muted: true }, [asTrackId('new-b1')]: { soloed: true } });
    expect(Object.keys(back.instances).sort()).toEqual(Object.keys(doc.instances).sort());
    expect(back).toMatchObject({ docFromTheFuture: { nested: [1, 'two'] } });
    // The input document is not changed.
    expect(doc).toEqual(before);
  });
});

describe('arrangement-scoped plugin data', () => {
  const arrangementIds = new Map([['old-arr', 'new-arr']]);
  const trackIds = new Map([['old-t1', 'new-t1']]);

  it('the compose-mute-split marker follows the arrangement, and its track list the track map', () => {
    const value = JSON.stringify({ at: '2026-10-03T00:00:00.000Z', why: 'switch-over', mutedTrackIds: ['old-t1', 'gone'] });
    const out = remapArrangementScopedEntry({ pluginId: MUTE_SPLIT_PLUGIN_ID, scopeId: 'old-arr', key: MUTE_SPLIT_KEY, value }, arrangementIds, trackIds);
    expect(out.scopeId).toBe('new-arr');
    expect(JSON.parse(out.value)).toEqual({ at: '2026-10-03T00:00:00.000Z', why: 'switch-over', mutedTrackIds: ['new-t1', 'gone'] });
  });

  it('another key: only the scope id; an arrangement the maps do not carry: left exactly as before', () => {
    expect(remapArrangementScopedEntry({ pluginId: 'x', scopeId: 'old-arr', key: 'k', value: '"v"' }, arrangementIds, trackIds)).toEqual({ scopeId: 'new-arr', value: '"v"' });
    expect(remapArrangementScopedEntry({ pluginId: MUTE_SPLIT_PLUGIN_ID, scopeId: 'elsewhere', key: MUTE_SPLIT_KEY, value: '{}' }, arrangementIds, trackIds)).toEqual({ scopeId: 'elsewhere', value: '{}' });
  });
});
