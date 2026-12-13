/**
 * S-270 — arrangement_set_scene_gain (validation; the hand-set level — D-167: the scene's one level). S-591C: the
 * arrangement_normalize_kick_levels cases ran its runner on the legacy arrangement runtime and are gone with it.
 */

const mockSet = jest.fn();
jest.mock('../../services/arranger/kick-levels-runner', () => ({
  setSceneGain: (...a: unknown[]) => mockSet(...a),
}));
jest.mock('../lib/prerequisites', () => {
  const actual = jest.requireActual<typeof import('../lib/prerequisites')>('../lib/prerequisites');
  return {
    ...actual,
    requireProjectAsync: jest.fn(async () => ({ ok: true, project: { id: 'p1' } })),
    findSceneBySelector: jest.fn(async (sel: string) =>
      sel === 'Ghost'
        ? { ok: false, errorResult: { success: false, action: 'x', message: 'no scene', error: 'scene_not_found' } }
        : { ok: true, sceneId: `id-${sel}`, sceneName: sel }
    ),
  };
});
jest.mock('../../services/domain-event-bus', () => ({ DomainEventBus: { getInstance: () => ({ emit: jest.fn() }) } }));

import { arrangement_set_scene_gain } from '../arrangement-kick-tools';

beforeEach(() => {
  mockSet.mockReset();
});

describe('arrangement_set_scene_gain', () => {
  it('sets the scene\'s level (the scene card\'s fader) on the resolved scene, as the agent', async () => {
    mockSet.mockResolvedValue({ ok: true, data: true });
    const r = await arrangement_set_scene_gain.handler({ scene: 'Chorus', gainDb: -1.56 });
    expect(mockSet).toHaveBeenCalledWith('p1', 'id-Chorus', -1.56, 'agent');
    expect(r).toMatchObject({ success: true, changes: { scene: 'Chorus', scene_id: 'id-Chorus', gain_db: -1.56 } });
  });

  it('null resets it to 0 dB; a non-number or a value outside −60…+6 is refused before anything runs', async () => {
    mockSet.mockResolvedValue({ ok: true, data: true });
    expect(await arrangement_set_scene_gain.handler({ scene: 'Chorus', gainDb: null })).toMatchObject({ success: true, changes: { gain_db: null } });
    expect(await arrangement_set_scene_gain.handler({ scene: 'Chorus', gainDb: 'loud' })).toMatchObject({ success: false, error: 'validation_failed' });
    expect(await arrangement_set_scene_gain.handler({ scene: 'Chorus', gainDb: 9 })).toMatchObject({ success: false, error: 'validation_failed' });
    expect(mockSet).toHaveBeenCalledTimes(1);
  });

  it('a refusal from the level service is the tool\'s failure', async () => {
    mockSet.mockResolvedValue({ ok: false, errorCode: 'SCENE_LEVEL_UNSUPPORTED', error: 'x', userMessage: 'This audio engine is older than scene levels.' });
    expect(await arrangement_set_scene_gain.handler({ scene: 'Chorus', gainDb: -2 })).toMatchObject({ success: false, error: 'SCENE_LEVEL_UNSUPPORTED' });
  });
});
