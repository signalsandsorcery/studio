/**
 * @jest-environment node
 *
 * S-385 (contract 0.14.0): the song's pickup bars ride with the arrangement through the remap (arrangement-remap.ts,
 * which the v1 -> core convert runs). They are a plain count with no ids inside, so the remap keeps them unchanged,
 * but its input is outside input, so a count that isn't the contract's (a whole number 1 … MAX_PICKUP_BARS) is
 * dropped (the arrangement then has none, as before 0.14.0), never written for the contract to refuse later.
 * S-591C: the .sas archive export/import round trip went with arrangement-archive.ts (no production caller).
 */
import { MAX_PICKUP_BARS, type ArrangementDoc } from '@signalsandsorcery/arranger-contract';

import { ArrangementWorkspace } from '../arrangement-workspace';
import { remapArrangementDoc } from '../arrangement-remap';
import { seedArrangerProject, type SeededArrangerProject } from './arranger-stem-fixtures';

let p: SeededArrangerProject;
let ws: ArrangementWorkspace;
let n: number;

beforeEach(async () => {
  p = await seedArrangerProject('archive-pickup');
  n = 0;
  ws = new ArrangementWorkspace({ db: p.db, newId: () => `id-${++n}` });
});
afterEach(() => p.destroy());

const maps = (): Parameters<typeof remapArrangementDoc>[1] => ({
  arrangementId: 'restored-arr',
  projectId: p.otherProjectId,
  sceneIds: new Map([
    [p.sceneA, 'new-scene-a'],
    [p.sceneB, 'new-scene-b'],
  ]),
  trackIds: new Map(),
});

describe('pickup bars through the arrangement remap (S-385)', () => {
  it('a well-formed count is kept: the 3 pickup bars come through the remap', () => {
    const { arrangementId } = ws.createArrangement(p.projectId, { name: 'Song', seed: true });
    ws.apply(p.projectId, arrangementId, [{ op: 'set_pickup_bars', pickupBars: 3 }], 'edit', 'Pickup');
    expect(remapArrangementDoc(ws.load(p.projectId, arrangementId) as ArrangementDoc, maps()).pickupBars).toBe(3);
  });

  it('a document without them remaps without them (an arrangement from before 0.14.0)', () => {
    const { arrangementId } = ws.createArrangement(p.projectId, { name: 'Song', seed: true });
    expect('pickupBars' in remapArrangementDoc(ws.load(p.projectId, arrangementId) as ArrangementDoc, maps())).toBe(false);
  });

  it.each([[0], [-2], [1.5], [MAX_PICKUP_BARS + 1], ['4'], [null]])('a malformed count (%p) is dropped by the remap', (bad) => {
    const { arrangementId } = ws.createArrangement(p.projectId, { name: 'Song', seed: true });
    const doc = { ...(ws.load(p.projectId, arrangementId) as ArrangementDoc), pickupBars: bad } as unknown as ArrangementDoc;
    expect('pickupBars' in remapArrangementDoc(doc, maps())).toBe(false);
  });

  it('every well-formed count is kept: 1 and the maximum', () => {
    const { arrangementId } = ws.createArrangement(p.projectId, { name: 'Song', seed: true });
    const base = ws.load(p.projectId, arrangementId) as ArrangementDoc;
    for (const good of [1, MAX_PICKUP_BARS]) expect(remapArrangementDoc({ ...base, pickupBars: good }, maps()).pickupBars).toBe(good);
  });
});
