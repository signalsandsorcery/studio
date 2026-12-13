/**
 * @jest-environment node
 *
 * A (legacy) scene gain follows its scene through the arrangement remap (arrangement-remap.ts, run by the v1 -> core
 * convert). S-591C: the "Match scene levels" runner cases ran on the legacy arrangement runtime and are gone with it;
 * the .sas archive block validation went with arrangement-archive.ts.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { asSceneId, type ArrangementDoc } from '@signalsandsorcery/arranger-contract';

import { remapArrangementDoc } from '../arrangement-remap';
import { ArrangementWorkspace } from '../arrangement-workspace';
import { seedArrangerProject, type SeededArrangerProject } from './arranger-stem-fixtures';

let p: SeededArrangerProject;
let ws: ArrangementWorkspace;
let dir: string;

beforeEach(async () => {
  p = await seedArrangerProject('kick-runner');
  ws = new ArrangementWorkspace({ db: p.db });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-kick-runner-'));
});
afterEach(() => {
  p.destroy();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the arrangement remap carries scene gains into the new project', () => {
  it('re-keyed to the new scene ids', () => {
    const id = ws.createArrangement(p.projectId, { seed: true }).arrangementId;
    ws.apply(p.projectId, id, [{ op: 'set_scene_gain', sceneId: asSceneId(p.sceneA), gain: { gainDb: 1.5, source: 'manual' } }], 'edit', 'legacy');
    const doc = ws.load(p.projectId, id) as ArrangementDoc;
    const remapped = remapArrangementDoc(doc, {
      arrangementId: 'arr-new',
      projectId: 'proj-new',
      sceneIds: new Map([[p.sceneA, 'scene-new-a']]),
      trackIds: new Map(),
    });
    expect(remapped.sceneGains).toEqual({ 'scene-new-a': { gainDb: 1.5, source: 'manual' } });
  });
});
