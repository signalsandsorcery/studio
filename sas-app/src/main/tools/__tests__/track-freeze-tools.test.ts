/**
 * The freeze tools off a core project. A track's kind and a scene's rows were the retired music DB's (D-672), so after
 * their gates the tools refuse there and touch nothing; scene_freeze keeps its async-job shape (the tool manifest's
 * asyncJob) and its job fails. On a core project they are core-routed (core-track-freeze.s578, core-scene-freeze.s638);
 * the remediations both routes answer with are pinned in freeze-failure.test.ts.
 */
const mockFreeze = jest.fn();
const mockSceneBatch = jest.fn();
jest.mock('../../services/track-freeze-service', () => {
  const actual = jest.requireActual('../../services/track-freeze-service');
  return {
    ...actual,
    freezeTrackByEngineId: (...a: unknown[]) => mockFreeze(...a),
    freezeSceneTracksByDbSceneId: (...a: unknown[]) => mockSceneBatch(...a),
  };
});
jest.mock('../lib/prerequisites', () => {
  const actual = jest.requireActual<typeof import('../lib/prerequisites')>('../lib/prerequisites');
  return {
    ...actual,
    requireProjectAsync: jest.fn(async () => ({ ok: true, project: { id: 'p1' } })),
    findTrackBySelector: jest.fn(async () => ({ ok: true, trackId: 'eng-1', trackName: 'Bass' })),
    findSceneBySelector: jest.fn(async () => ({ ok: true, sceneId: '1754', sceneName: 'Verse', dbSceneId: 'scene-1' })),
  };
});
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => ({ id: 'p1' }) },
}));
const jobs: Array<Promise<unknown>> = [];
jest.mock('../../services/async-job-helper', () => ({
  startAsyncJob: (_opts: unknown, workflow: (progress: () => void, deps: object) => Promise<unknown>) => {
    jobs.push(workflow(() => undefined, {}).then((v) => ({ resolved: v }), (e: unknown) => ({ rejected: e })));
    return { success: true, action: 'job', message: 'started', changes: { jobId: 'job-1' } };
  },
}));

import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';
import { track_freeze, track_unfreeze, scene_freeze } from '../track-freeze-tools';

beforeEach(() => {
  mockFreeze.mockReset();
  mockSceneBatch.mockReset();
  jobs.length = 0;
});

it.each([
  ['track_freeze', track_freeze],
  ['track_unfreeze', track_unfreeze],
])('%s refuses after its gates, before any job or freeze', async (name, tool) => {
  await expect(tool.handler({ track: 'Bass' })).rejects.toBeInstanceOf(LegacyDatabaseRetiredError);
  await expect(tool.handler({ track: 'Bass' })).rejects.toThrow(`${name}: kind of eng-1 (Bass)`);
  expect(jobs).toHaveLength(0);
  expect(mockFreeze).not.toHaveBeenCalled();
});

it('scene_freeze answers a job (the async-job shape) whose workflow refuses, freezing nothing', async () => {
  const queued = await scene_freeze.handler({ scene: 'Verse', unfreeze: true });
  expect(queued).toMatchObject({ success: true, changes: { jobId: 'job-1' } });
  expect(jobs).toHaveLength(1);
  const out = (await jobs[0]) as { rejected?: unknown };
  expect(out.rejected).toBeInstanceOf(LegacyDatabaseRetiredError);
  expect(String(out.rejected)).toMatch(/scene_freeze: scene-1 \(Verse, unfreeze=true\)/);
  expect(mockSceneBatch).not.toHaveBeenCalled();
});
