/**
 * S-199 (web parity P2, D-081 "own-only undo"): changes synced in from another device are not undo
 * steps; undoing your own edit never takes back a field another device wrote LATER (it is kept, and
 * counted: keptRemote); "Undo these N" reverts a remote batch as a new edit of this desktop
 * (itself undoable), once. The B5 redo rule (S-196) stays.
 */
import { orderedInstances, type ArrangementDoc, type Op } from '@signalsandsorcery/arranger-contract';

import { ArrangementWorkspace } from '../arrangement-workspace';
import { seedArrangerProject, type SeededArrangerProject } from './arranger-stem-fixtures';

let p: SeededArrangerProject;
let ws: ArrangementWorkspace;
let arrangementId: string;

beforeEach(async () => {
  p = await seedArrangerProject('own-undo');
  ws = new ArrangementWorkspace({ db: p.db });
  arrangementId = ws.createArrangement(p.projectId, { name: 'Song', seed: true }).arrangementId;
});
afterEach(() => p.destroy());

const doc = (): ArrangementDoc => ws.load(p.projectId, arrangementId) as ArrangementDoc;
const variantOf = (sceneId: string): string => Object.values(doc().variants).find((v) => String(v.sceneId) === sceneId)?.id as string;
const gain = (track: string, db: number): Op => ({ op: 'set_layer_gain', variantId: variantOf(p.sceneA) as never, trackId: track as never, gainDb: db });
const gainOf = (track: string): number | undefined => (doc().variants as Record<string, { layers: Record<string, { gainDb?: number }> }>)[variantOf(p.sceneA)].layers[track]?.gainDb;
const label = (text: string): Op => ({ op: 'set_instance_label', instanceId: String(orderedInstances(doc())[0].id) as never, label: text });
const edit = (ops: Op[], name: string): void => {
  ws.apply(p.projectId, arrangementId, ops, 'edit', name);
};
const remote = (ops: Op[], name = '1 change from your iPhone'): number => ws.apply(p.projectId, arrangementId, ops, 'remote', name).seq as number;

describe('S-199: own-only undo', () => {
  it('a batch from another device is not an undo step', () => {
    remote([label('Phone')]);
    expect(ws.undoState(p.projectId, arrangementId)).toMatchObject({ canUndo: false });
  });

  it('undoing my edit keeps a field the phone wrote later (keptRemote), and says how many', () => {
    edit([gain(p.tracks.a1, -3)], 'Gain');
    remote([gain(p.tracks.a1, -9)]);
    const r = ws.undo(p.projectId, arrangementId);
    expect(r?.keptRemote).toBe(1);
    expect(gainOf(p.tracks.a1)).toBe(-9); // the phone's change kept
  });

  it('undoing my edit after the phone changed ANOTHER field: my edit fully undone, the phone\'s kept', () => {
    edit([gain(p.tracks.a1, -3)], 'Gain');
    remote([label('Phone')]);
    const r = ws.undo(p.projectId, arrangementId);
    expect(r?.keptRemote).toBeUndefined();
    expect(gainOf(p.tracks.a1)).toBeUndefined();
    expect(orderedInstances(doc())[0].label).toBe('Phone');
  });
});

describe('S-199: "Undo these N" (undoRemoteBatch)', () => {
  it('reverts the phone\'s batch as a new edit of mine — itself undoable — and only once', () => {
    const seq = remote([label('Phone'), gain(p.tracks.a2, -5)], '2 changes from your iPhone');
    const r = ws.undoRemoteBatch(p.projectId, arrangementId, seq);
    expect(r?.applied.length).toBeGreaterThan(0);
    expect(orderedInstances(doc())[0].label ?? null).toBeNull();
    expect(gainOf(p.tracks.a2)).toBeUndefined();
    expect(ws.undoState(p.projectId, arrangementId)).toMatchObject({ canUndo: true, undoLabel: 'Undo 2 changes from your iPhone' });
    expect(ws.undoRemoteBatch(p.projectId, arrangementId, seq)).toBeNull(); // already reverted
    ws.undo(p.projectId, arrangementId); // undoing the revert brings the phone's changes back
    expect(orderedInstances(doc())[0].label).toBe('Phone');
  });

  it('keeps a field changed since (by anyone) — those are not reverted', () => {
    const seq = remote([label('Phone'), gain(p.tracks.a2, -5)], '2 changes from your iPhone');
    edit([gain(p.tracks.a2, -1)], 'Gain'); // I changed that lane's gain after the phone
    const r = ws.undoRemoteBatch(p.projectId, arrangementId, seq);
    expect(r?.keptRemote).toBe(1);
    expect(gainOf(p.tracks.a2)).toBe(-1);
    expect(orderedInstances(doc())[0].label ?? null).toBeNull();
  });

  it('the latest remote batch without a seq; nothing from another device → null', () => {
    expect(ws.undoRemoteBatch(p.projectId, arrangementId)).toBeNull();
    remote([label('First')]);
    remote([gain(p.tracks.a1, -2)], '1 change from your iPad');
    ws.undoRemoteBatch(p.projectId, arrangementId);
    expect(gainOf(p.tracks.a1)).toBeUndefined();
    expect(orderedInstances(doc())[0].label).toBe('First');
  });
});
