/** @jest-environment node */
import * as fs from 'fs';
import { syntheticSmokeAdmission, type SyntheticDocumentIdentity } from '../packaged-smoke-admission';
import { smokeFixture } from '../../__tests__/smoke-contract-fixture';
let f: ReturnType<typeof smokeFixture>;
beforeEach(() => { f = smokeFixture(); }); afterEach(() => { f.dispose(); });
function context(): { admission: ReturnType<typeof syntheticSmokeAdmission>; project: string; setCurrent(): void } {
  let current: SyntheticDocumentIdentity | null = null;
  const admission = syntheticSmokeAdmission(f.contract, () => current);
  const project = `${f.contract.paths.projects}/Release-${f.contract.nonce.slice(0, 12)}.sasproject`;
  return { admission, project, setCurrent: () => { current = { path: project, sceneIds: ['scene-owned'] }; } };
}
test('admits the bounded owned create/context/notes/read/close sequence', () => {
  const { admission: a, project, setCurrent } = context();
  const name = `Release-${f.contract.nonce.slice(0, 12)}`;
  a.assertToolRequest({ action: 'create_project', params: { name } });
  a.assertRpc('project.new', { name, path: project });
  fs.mkdirSync(project, { mode: 0o700 }); setCurrent();
  a.assertToolRequest({ action: 'scene_create', params: { name: 'Synthetic Verse', barLength: 4 } });
  a.assertToolRequest({ action: 'scene_activate', params: { sceneId: 'scene-owned' } });
  a.assertToolRequest({ action: 'set_musical_context', params: { bpm: 96, key: 'A minor', chords: 'Am - F - C - G', genre: 'house' } });
  a.assertRpc('intent.submit', { command: 'project.setTempo', params: { bpm: 96 }, actor: 'app' });
  a.assertRpc('journal.put', { body: `${name}: persisted synthetic app proof`, actor: 'app' });
  a.assertToolRequest({ action: 'project_close' });
  a.assertToolRequest({ action: 'project_open', params: { path: project } });
  a.assertToolRequest({ action: 'project_switch', params: { projectId: `core:${project}` } });
});
test.each(['plugin.scan', 'plugin.load', 'audio.startRecording', 'render.start', 'project.saveAs', 'shell.exec'])('denies RPC %s even on an owned project', method => {
  const { admission: a, project, setCurrent } = context();
  a.assertRpc('project.new', { name: `Release-${f.contract.nonce.slice(0, 12)}`, path: project });
  fs.mkdirSync(project, { mode: 0o700 }); setCurrent();
  expect(() => a.assertRpc(method, {})).toThrow('ADMISSION_REFUSED');
});
test('refuses unowned scene, package escape, symbolic package and unsupported nested intent', () => {
  const { admission: a, project, setCurrent } = context();
  expect(() => a.assertRpc('project.new', { name: 'Release', path: '/private/tmp/foreign.sasproject' })).toThrow();
  a.assertRpc('project.new', { name: `Release-${f.contract.nonce.slice(0, 12)}`, path: project });
  fs.mkdirSync(project, { mode: 0o700 }); setCurrent();
  expect(() => a.assertToolRequest({ action: 'scene_activate', params: { sceneId: 'foreign' } })).toThrow();
  expect(() => a.assertRpc('intent.submit', { command: 'intent.batch', params: { intents: [{ command: 'plugin.load', params: {} }] } })).toThrow();
  fs.rmdirSync(project); fs.symlinkSync(f.contract.paths.tmp, project);
  expect(() => a.assertToolRequest({ action: 'project_open', params: { path: project } })).toThrow();
});
test('jobs become admissible only from successful authenticated tool results', () => {
  const { admission: a } = context();
  const request = { action: 'wait_for_job', params: { jobId: 'job-owned', timeoutSeconds: 10 } };
  expect(() => a.assertToolRequest(request)).toThrow();
  a.observeToolResult('create_project', { success: false, changes: { jobId: 'job-owned' } });
  expect(() => a.assertToolRequest(request)).toThrow();
  a.observeToolResult('create_project', { success: true, changes: { jobId: 'job-owned' } });
  expect(() => a.assertToolRequest(request)).not.toThrow();
});
