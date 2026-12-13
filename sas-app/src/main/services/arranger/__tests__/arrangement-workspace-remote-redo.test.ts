/**
 * S-196 (web arranger parity P0) — B5: a batch from the web ('remote') cleared the desktop's WHOLE
 * redo stack, so an undo followed by any web edit anywhere lost the redo. Now a remote batch drops
 * only the redo steps it overlaps (the same fields, contract `fieldKeysOverlap`); the user's own
 * new edit still ends the redo branch as before.
 */
import { orderedInstances, type ArrangementDoc, type Op } from '@signalsandsorcery/arranger-contract';

import { ArrangementWorkspace } from '../arrangement-workspace';
import { seedArrangerProject, type SeededArrangerProject } from './arranger-stem-fixtures';

let p: SeededArrangerProject;
let ws: ArrangementWorkspace;
let arrangementId: string;

beforeEach(async () => {
  p = await seedArrangerProject('remote-redo');
  ws = new ArrangementWorkspace({ db: p.db });
  arrangementId = ws.createArrangement(p.projectId, { name: 'Song', seed: true }).arrangementId;
});
afterEach(() => p.destroy());

const doc = (): ArrangementDoc => ws.load(p.projectId, arrangementId) as ArrangementDoc;
const instance = (n: number): string => String(orderedInstances(doc())[n].id);
const variantOf = (sceneId: string): string => Object.values(doc().variants).find((v) => String(v.sceneId) === sceneId)?.id as string;
const label = (n: number, text: string): Op => ({ op: 'set_instance_label', instanceId: instance(n) as never, label: text });
const gain = (db: number): Op => ({ op: 'set_layer_gain', variantId: variantOf(p.sceneA) as never, trackId: p.tracks.a1 as never, gainDb: db });
const canRedo = (): boolean => ws.undoState(p.projectId, arrangementId).canRedo;
const undoneLabelEdit = (): void => {
  ws.apply(p.projectId, arrangementId, [label(0, 'Mine')], 'edit', 'Label');
  ws.undo(p.projectId, arrangementId);
  expect(canRedo()).toBe(true);
};

describe('S-196 B5: a web edit keeps redo unless it touches the same field', () => {
  it('a remote edit to ANOTHER field keeps the redo step — and redo still works', () => {
    undoneLabelEdit();
    ws.apply(p.projectId, arrangementId, [gain(-6)], 'remote', '1 change from the web');
    expect(canRedo()).toBe(true);
    ws.redo(p.projectId, arrangementId);
    expect(orderedInstances(doc())[0].label).toBe('Mine');
  });

  it('a remote edit to the SAME field drops that redo step (redo would overwrite it)', () => {
    undoneLabelEdit();
    ws.apply(p.projectId, arrangementId, [label(0, 'Theirs')], 'remote', '1 change from the web');
    expect(canRedo()).toBe(false);
  });

  it('only the overlapping step goes: two undone steps, the web touches one', () => {
    ws.apply(p.projectId, arrangementId, [label(0, 'A')], 'edit', 'Label A');
    ws.apply(p.projectId, arrangementId, [gain(-3)], 'edit', 'Gain');
    ws.undo(p.projectId, arrangementId); // redo: Gain
    ws.undo(p.projectId, arrangementId); // redo: Gain, Label A (top)
    ws.apply(p.projectId, arrangementId, [gain(-9)], 'remote', 'web');
    expect(ws.undoState(p.projectId, arrangementId)).toMatchObject({ canRedo: true, redoLabel: 'Label A' });
    ws.redo(p.projectId, arrangementId);
    expect(ws.undoState(p.projectId, arrangementId).canRedo).toBe(false); // the Gain step was dropped
  });

  it('the user\'s own new edit still ends the whole redo branch (unchanged)', () => {
    undoneLabelEdit();
    ws.apply(p.projectId, arrangementId, [gain(-1)], 'edit', 'Gain');
    expect(canRedo()).toBe(false);
  });
});
