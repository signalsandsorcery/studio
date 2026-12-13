/**
 * deck-load-tools (Phase 4.5) — thin wrappers over the extracted
 * deck-load-service flows.
 */

const mockLoadSceneToDeck = jest.fn();
const mockDeleteDeckClone = jest.fn();
jest.mock('../../services/deck-load-service', () => ({
  loadSceneToDeck: (...args: unknown[]) => mockLoadSceneToDeck(...args),
  deleteDeckClone: (...args: unknown[]) => mockDeleteDeckClone(...args),
}));

const mockEngine = { deleteClonedScene: jest.fn() };
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => mockEngine),
}));

const mockRequireProjectAsync = jest.fn();
const mockRequireTransitionNotRendering = jest.fn();
const mockFindSceneBySelector = jest.fn();
jest.mock('../lib/prerequisites', () => ({
  requireProjectAsync: (...args: unknown[]) => mockRequireProjectAsync(...args),
  requireTransitionNotRendering: (...args: unknown[]) =>
    mockRequireTransitionNotRendering(...args),
  findSceneBySelector: (...args: unknown[]) => mockFindSceneBySelector(...args),
}));

import { deck_load_scene, deck_unload } from '../deck-load-tools';

beforeEach(() => {
  jest.clearAllMocks();
  mockRequireProjectAsync.mockResolvedValue({ ok: true, project: { id: 'p1' } });
  mockRequireTransitionNotRendering.mockResolvedValue({ ok: true });
  // The selector's sceneId is the ENGINE id; the loader takes the DB id (S-346).
  mockFindSceneBySelector.mockResolvedValue({
    ok: true,
    sceneId: '1035',
    sceneName: 'db-s1',
    displayName: 'Chorus',
    dbSceneId: 'db-s1',
  });
  mockLoadSceneToDeck.mockResolvedValue({ success: true, clonedSceneId: 'clone-1' });
  mockEngine.deleteClonedScene.mockResolvedValue({ ok: true });
  mockDeleteDeckClone.mockResolvedValue(true);
});

describe('deck_load_scene', () => {
  it('loads via the service with events suppressed and returns deck:scene-loaded itself', async () => {
    const result = await deck_load_scene.handler({ scene: 'Chorus', deck: 'loop-a' });
    expect(result.success).toBe(true);
    expect(mockLoadSceneToDeck).toHaveBeenCalledWith(
      { deckId: 'loop-a', sceneId: 'db-s1' },
      { emitEvents: false },
    );
    expect(result.events?.[0]).toMatchObject({
      type: 'deck:scene-loaded',
      payload: { deckId: 'loop-a', sceneId: 'db-s1', clonedSceneId: 'clone-1' },
    });
    expect(result.nextSteps?.[0].mcp?.tool).toBe('deck_play');
  });

  it('D-674: defaults to loop-a and honors the render lock', async () => {
    await deck_load_scene.handler({ scene: 'Chorus' });
    expect(mockLoadSceneToDeck).toHaveBeenCalledWith(
      { deckId: 'loop-a', sceneId: 'db-s1' },
      { emitEvents: false },
    );

    const errorResult = { success: false, action: 'deck_load_scene', message: 'locked' };
    mockRequireTransitionNotRendering.mockResolvedValue({ ok: false, errorResult });
    const blocked = await deck_load_scene.handler({ scene: 'Chorus' });
    expect(blocked).toBe(errorResult);
  });

  it('D-674: a loop-b load is refused with DECK_B_RETIRED before anything runs', async () => {
    const result = await deck_load_scene.handler({ scene: 'Chorus', deck: 'loop-b' });
    expect(result).toMatchObject({ success: false, action: 'deck_load_scene', error: 'DECK_B_RETIRED' });
    expect(result.message).toBe('Deck B (the performance deck) is retired (D-674); use loop-a / the scene transport.');
    expect(mockRequireProjectAsync).not.toHaveBeenCalled();
    expect(mockRequireTransitionNotRendering).not.toHaveBeenCalled();
    expect(mockFindSceneBySelector).not.toHaveBeenCalled();
    expect(mockLoadSceneToDeck).not.toHaveBeenCalled();
  });

  it('D-674: the schema allows loop-a only', () => {
    const props = deck_load_scene.inputSchema.properties as Record<string, { enum?: string[] }>;
    expect(props.deck.enum).toEqual(['loop-a']);
  });

  it('service failure maps to retryable engine_unreachable', async () => {
    mockLoadSceneToDeck.mockResolvedValue({ success: false, error: 'render died' });
    const result = await deck_load_scene.handler({ scene: 'Chorus' });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('engine_unreachable');
  });
});

describe('deck_unload', () => {

  it('D-674: a loop-b unload is refused with DECK_B_RETIRED and clears nothing', async () => {
    const result = await deck_unload.handler({ deck: 'loop-b' });
    expect(result).toMatchObject({ success: false, error: 'DECK_B_RETIRED' });
    expect(mockDeleteDeckClone).not.toHaveBeenCalled();
  });

});
