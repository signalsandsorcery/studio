import { describe, expect, it } from '@jest/globals';
import { browserBpmLockStatus, refusedTempo } from '../browserBpmLock';
import { tempoHeldByScenes } from '../../utils/tempo-held';

type Scenes = Parameters<typeof browserBpmLockStatus>[0]['scenes'];
const song = (...ids: string[]): { scenes: Scenes } => ({
  scenes: Object.fromEntries(ids.map((id) => [id, { id, ...(id.startsWith('t') ? { transitionFromSceneId: 'a' } : {}) }])) as unknown as Scenes,
});

describe('the tempo of a song', () => {
  it.each<[string, string[], boolean, number]>([
    ['no scene', [], false, 0],
    ['one scene', ['a'], false, 0],
    ['two scenes', ['a', 'b'], true, 0],
    ['a transition between them', ['a', 'b', 't1'], true, 1],
    ['only a transition left', ['t1'], true, 1],
  ])('with %s', (_what, ids, isLocked, transitionCount) => {
    const status = browserBpmLockStatus(song(...ids), 90);
    expect(status).toEqual({ isLocked, currentBpm: 90, sceneCount: ids.length, transitionCount });
    const refused = refusedTempo(status);
    if (isLocked) expect(refused).toMatchObject({ success: false, bpmLocked: true, lockStatus: status, error: expect.stringMatching(/^BPM is locked/) });
    else expect(refused).toBeNull();
  });

  it('says to the musician why it is held, and only from the second scene on', () => {
    expect(tempoHeldByScenes(undefined)).toBeNull();
    expect(tempoHeldByScenes([{}])).toBeNull();
    expect(tempoHeldByScenes([{}, {}])).toBe('BPM is locked with 2 scenes, because all scenes share one tempo. Delete the others to change it.');
  });
});
