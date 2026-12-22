/**
 * S-254 (S-256 §2) — the deck's selected scene follows the project's active scene, but a USER switch
 * in flight is never pulled back to the still-old activeSceneId: that pull flipped every panel
 * A→B→A→B (3 adopts per switch per plugin). When the switch settles (the caller's finally) the deck
 * follows whatever activeSceneId really is.
 */
import { renderHook, act } from '@testing-library/react';
import { useDeckFollowsActiveScene, type DeckFollowArgs } from '../useDeckFollowsActiveScene';
import type { UIDeckId } from '../../../shared/types/deck.types';

const SCENES = ['A', 'B', 'C'];

/** The deck + project as LoopWorkstation feeds the hook; `seen` is every scene the deck selected. */
function harness(deckId: UIDeckId, selected: string, active: string) {
  const state = { selected, active, seen: [selected] as string[] };
  const setDeckScene = jest.fn((_deck: UIDeckId, sceneId: string | null): void => {
    if (sceneId === null || sceneId === state.selected) return;
    state.selected = sceneId;
    state.seen.push(sceneId);
  });
  const props = (): DeckFollowArgs => ({ deckId, selectedSceneId: state.selected, activeSceneId: state.active, sceneIds: SCENES, followDeckScene: setDeckScene });
  const hook = renderHook((p: DeckFollowArgs) => useDeckFollowsActiveScene(p), { initialProps: props() });
  /** Re-render with the current state (React re-runs the effect on what changed). */
  const sync = (): void => {
    for (let i = 0; i < 4; i++) hook.rerender(props()); // let a follow's own selection change settle
  };
  /** The user clicks a scene tab: guard, then select at once (handleSceneSwitch). */
  const userSelects = (sceneId: string): void => {
    act(() => {
      hook.result.current.beginUserSwitch(sceneId);
      setDeckScene(deckId, sceneId);
    });
    sync();
  };
  const projectActive = (sceneId: string): void => {
    state.active = sceneId;
    sync();
  };
  const settle = (sceneId: string): void => {
    act(() => hook.result.current.endUserSwitch(sceneId));
    sync();
  };
  return { state, setDeckScene, userSelects, projectActive, settle, sync };
}

describe('the left deck during a user switch', () => {
  it('(i) A→B: the deck shows exactly [A, B] — never back to A while the project catches up', () => {
    const h = harness('left', 'A', 'A');
    h.userSelects('B'); // the project's activeSceneId is still A here
    expect(h.state.selected).toBe('B');
    h.projectActive('B'); // switchActiveScene finished
    h.settle('B');
    expect(h.state.seen).toEqual(['A', 'B']);
  });

  it('control: the same click WITHOUT the guard is pulled back to A, then forward — the old A→B→A→B', () => {
    const h = harness('left', 'A', 'A');
    act(() => h.setDeckScene('left', 'B'));
    h.sync();
    h.projectActive('B');
    expect(h.state.seen).toEqual(['A', 'B', 'A', 'B']);
  });

  it('(ii) the switch fails: when it settles the deck follows the still-active A', () => {
    const h = harness('left', 'A', 'A');
    h.userSelects('B');
    h.settle('B'); // switchActiveScene threw: activeSceneId never moved
    expect(h.state.selected).toBe('A');
    expect(h.state.seen).toEqual(['A', 'B', 'A']);
  });

  it('(iii) an external activation to C lands during the user\'s B: when it settles, the deck ends on C', () => {
    const h = harness('left', 'A', 'A');
    h.userSelects('B');
    h.projectActive('C'); // compose_scene / CLI / MCP while B is in flight
    expect(h.state.selected).toBe('B'); // not pulled while in flight
    h.settle('B');
    expect(h.state.selected).toBe('C');
  });

  it('(iv) no user switch in flight: an external activation is followed at once', () => {
    const h = harness('left', 'A', 'A');
    h.projectActive('C');
    expect(h.state.selected).toBe('C');
    expect(h.state.seen).toEqual(['A', 'C']);
  });

  it('a newer user switch keeps the guard: settling the older one does not release it', () => {
    const h = harness('left', 'A', 'A');
    h.userSelects('B');
    h.userSelects('C');
    h.settle('B'); // the B switch settles after the C click
    expect(h.state.selected).toBe('C');
    h.projectActive('C');
    h.settle('C');
    expect(h.state.seen).toEqual(['A', 'B', 'C']);
  });
});

describe('the right deck (unchanged)', () => {
  it('keeps a valid selection of its own; restores only when nothing valid is selected', () => {
    const h = harness('right', 'B', 'A');
    h.projectActive('C');
    expect(h.state.selected).toBe('B');
    const empty = harness('right', 'gone', 'A');
    empty.sync();
    expect(empty.state.selected).toBe('A');
  });
});
