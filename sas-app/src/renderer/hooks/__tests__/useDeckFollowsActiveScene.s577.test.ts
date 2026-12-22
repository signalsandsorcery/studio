/**
 * S-577 (s577-r2/r5b): an agent's scene activation reaches the left deck through the orchestrator's follow
 * (`scene:activated` -> `ui.deck.follow`), which selects the new scene at once while the project's activeSceneId only
 * catches up on the next reload. The follow hook used to pull the deck back to the old scene (and the deck then sent
 * the old scene to the engine). The orchestrator now announces its follow (announceDeckFollow) and the hook holds the
 * follow like a user switch until the project catches up, or EXTERNAL_FOLLOW_GUARD_MS passes.
 */
import { renderHook, act } from '@testing-library/react';
import { EXTERNAL_FOLLOW_GUARD_MS, announceDeckFollow, useDeckFollowsActiveScene, type DeckFollowArgs } from '../useDeckFollowsActiveScene';
import type { UIDeckId } from '../../../shared/types/deck.types';

const SCENES = ['A', 'B', 'C'];

function harness(deckId: UIDeckId, selected: string, active: string) {
  const state = { selected, active, seen: [selected] as string[] };
  const setDeckScene = jest.fn((_deck: UIDeckId, sceneId: string | null): void => {
    if (sceneId === null || sceneId === state.selected) return;
    state.selected = sceneId;
    state.seen.push(sceneId);
  });
  const props = (): DeckFollowArgs => ({ deckId, selectedSceneId: state.selected, activeSceneId: state.active, sceneIds: SCENES, followDeckScene: setDeckScene });
  const hook = renderHook((p: DeckFollowArgs) => useDeckFollowsActiveScene(p), { initialProps: props() });
  const sync = (): void => {
    for (let i = 0; i < 4; i++) hook.rerender(props());
  };
  /** The orchestrator's followScene: announce, then select (UIOrchestrator.tsx). */
  const orchestratorFollows = (sceneId: string, announce = true): void => {
    act(() => {
      if (announce) announceDeckFollow(deckId, sceneId);
      setDeckScene(deckId, sceneId);
    });
    sync();
  };
  const projectActive = (sceneId: string): void => {
    state.active = sceneId;
    sync();
  };
  return { state, hook, sync, orchestratorFollows, projectActive };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('the left deck after an agent activation (the orchestrator follow)', () => {
  it('does not let the first timeout expire a later announcement for the same scene', () => {
    const h = harness('left', 'A', 'A');
    h.orchestratorFollows('B');
    act(() => { jest.advanceTimersByTime(1000); });
    h.orchestratorFollows('B');
    act(() => { jest.advanceTimersByTime(EXTERNAL_FOLLOW_GUARD_MS - 1000); });
    h.sync();
    expect(h.state.selected).toBe('B');
    act(() => { jest.advanceTimersByTime(1000); });
    h.sync();
    expect(h.state.selected).toBe('A');
  });

  it.each(['user', 'agent'])('settling an old %s request preserves a new click on the same target', prior => {
    const h = harness('left', 'A', 'A');
    const first = {};
    const latest = {};
    if (prior === 'agent') h.orchestratorFollows('B');
    else {
      act(() => { h.hook.result.current.beginUserSwitch('B', first); });
      h.orchestratorFollows('B', false);
    }
    act(() => { h.hook.result.current.beginUserSwitch('B', latest); });
    act(() => {
      if (prior === 'agent') jest.advanceTimersByTime(EXTERNAL_FOLLOW_GUARD_MS);
      else h.hook.result.current.endUserSwitch('B', first);
    });
    h.sync();
    expect(h.state.selected).toBe('B');
    act(() => { h.hook.result.current.endUserSwitch('B', latest); });
    h.sync();
    expect(h.state.seen).toEqual(['A', 'B', 'A']);
  });
  it('is not pulled back to the old scene while the project catches up: [A, B]', () => {
    const h = harness('left', 'A', 'A');
    h.orchestratorFollows('B');
    expect(h.state.selected).toBe('B');
    h.projectActive('B'); // the reload read the new active scene
    expect(h.state.seen).toEqual(['A', 'B']);
    // caught up: the deck follows the project again
    h.projectActive('C');
    expect(h.state.selected).toBe('C');
  });

  it('control: without the announcement the follow pulls it back to A (the s577-r2 revert)', () => {
    const h = harness('left', 'A', 'A');
    h.orchestratorFollows('B', false);
    expect(h.state.selected).toBe('A');
    expect(h.state.seen).toEqual(['A', 'B', 'A']);
  });

  it('an activation that never lands is released after the bound: the deck follows the project again', () => {
    const h = harness('left', 'A', 'A');
    h.orchestratorFollows('B');
    expect(h.state.selected).toBe('B');
    act(() => {
      jest.advanceTimersByTime(EXTERNAL_FOLLOW_GUARD_MS + 10);
    });
    h.sync();
    expect(h.state.selected).toBe('A');
  });

  it('the right deck ignores the announcement (its selection is independent by design)', () => {
    const h = harness('right', 'A', 'A');
    h.orchestratorFollows('B');
    expect(h.state.selected).toBe('B');
    h.projectActive('C');
    expect(h.state.selected).toBe('B');
  });
});
