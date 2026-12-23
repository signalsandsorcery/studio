/**
 * S-390 per-call tagging: a UIOrchestrator reaction's trigger rides the deck's debounced backend write, and a
 * same-scene follow-up inside the debounce (the deck-follows-active-scene hook catching up) keeps it; a different
 * scene is a new write and carries none.
 */
import React from 'react';
import { render, renderHook, act, fireEvent } from '@testing-library/react';
import { VerticalSceneNavigator } from '../../components/VerticalSceneNavigator';
import { ToastProvider } from '../ToastContext';
import { ToastContainer } from '../../components/ToastContainer';
import { useDeckFollowsActiveScene } from '../../hooks/useDeckFollowsActiveScene';
import { LoopProjectService } from '../../../music-engine/services/loop-project-service';
import { createLoopProject } from '../../../music-engine/models/LoopProject';
import { DeckProvider, useDeck } from '../DeckContext';
import type { IntentTrigger } from '../../../shared/ui-commands/protocol';

const setActiveScene = jest.fn().mockResolvedValue({ success: true });
const api = {
  deck: {
    setActiveScene,
    list: jest.fn().mockResolvedValue({ success: true, data: { decks: [], globalBPM: 120 } }),
    onPhaseUpdate: jest.fn().mockReturnValue(jest.fn()),
    onLoopBoundary: jest.fn().mockReturnValue(jest.fn()),
  },
  transition: { findWithTracks: jest.fn().mockResolvedValue({ success: false }) },
  projectBinding: { saveTargetScene: jest.fn().mockResolvedValue({ success: true }) },
};

const TRIGGER: IntentTrigger = { intentId: 'int_agent', actor: { participantId: 'local:cli-door', kind: 'agent', surface: 'http', verified: true } };

beforeAll(() => {
  (window as unknown as { electronAPI: typeof api }).electronAPI = api;
});
beforeEach(() => {
  jest.useFakeTimers();
  setActiveScene.mockClear();
});
afterEach(() => {
  jest.useRealTimers();
});

const wrapper = ({ children }: { children: React.ReactNode }): React.ReactElement => <DeckProvider>{children}</DeckProvider>;

describe('bound desktop scene continuation', () => {
  it.each(['accepted', 'refused', 'stopped', 'superseded', 'replaced'])('mounted scene click: %s', async mode => {
    const service = new LoopProjectService();
    const project = createLoopProject('Isolated');
    const save = jest.fn();
    Object.assign(service, { currentProject: project, scheduleAutoSave: save });
    const first = project.scenes[0];
    const next = await service.createScene('B');
    const last = await service.createScene('C');
    save.mockClear();
    const pending: Array<(ok: boolean) => void> = [];
    const send = jest.fn(() => new Promise<boolean>(resolve => pending.push(resolve)));
    const stop = jest.fn().mockResolvedValue({ success: true });
    const play = jest.fn().mockResolvedValue({ success: true });
    const w = window as unknown as { electronAPI: typeof api };
    const observer = window.IntersectionObserver;
    const errors = jest.fn();
    window.IntersectionObserver = jest.fn().mockImplementation(() => ({
      observe: jest.fn(), unobserve: jest.fn(), disconnect: jest.fn(),
    }));
    w.electronAPI = { ...api,
      deck: Object.assign({}, api.deck, { play, stop }),
      projectBinding: Object.assign({}, api.projectBinding, { switchActiveScene: send }),
    };
    let deck!: ReturnType<typeof useDeck>;
    const ids = project.scenes.map(s => s.id);
    const Probe = () => {
      deck = useDeck();
      const selectedSceneId = deck.leftDeck.selectedSceneId;
      const follow = useDeckFollowsActiveScene({ deckId: 'left', selectedSceneId,
        activeSceneId: project.activeSceneId, sceneIds: ids, followDeckScene: deck.followDeckScene });
      const choose = async (id: string | null) => {
        if (!id) return;
        const token = {};
        follow.beginUserSwitch(id, token);
        try {
          await deck.selectBoundScene('left', id, owner => service.switchActiveScene(id, owner), () => true);
        } catch (error) { errors(error); }
        finally { follow.endUserSwitch(id, token); }
      };
      return <VerticalSceneNavigator scenes={project.scenes} activeSceneId={selectedSceneId}
        onSceneSwitch={choose} onSceneCreate={jest.fn()} />;
    };
    try {
      const view = render(<ToastProvider><ToastContainer /><DeckProvider playbackOwner={91}><Probe /></DeckProvider></ToastProvider>);
      const row = (id: string) => view.container.querySelector('[data-scene-id="' + id + '"]')!;
      await act(async () => { jest.advanceTimersByTime(200); deck.setDeckPlaying('left', true); });
      setActiveScene.mockClear();
      expect(row(first.id).getAttribute('aria-selected')).toBe('true');
      fireEvent.click(row(next.id));
      if (mode === 'superseded') fireEvent.click(row(last.id));
      if (mode === 'stopped') await act(async () => deck.stopDeck('left'));
      await act(async () => { jest.advanceTimersByTime(300); });
      expect(row(first.id).getAttribute('aria-selected')).toBe('true');
      expect(play).not.toHaveBeenCalled();
      expect(send).toHaveBeenNthCalledWith(1, next.id, 91);
      if (mode === 'superseded') await act(async () => { pending[1](true); });
      if (mode === 'replaced') Object.assign(service, { currentProject: { ...project } });
      await act(async () => { pending[0](mode !== 'refused' && mode !== 'replaced'); });
      await act(async () => { jest.advanceTimersByTime(500); });
      const expected = mode === 'refused' || mode === 'replaced' ? first : mode === 'superseded' ? last : next;
      expect(row(expected.id).getAttribute('aria-selected')).toBe('true');
      expect(project.activeSceneId).toBe(expected.id);
      expect(save).toHaveBeenCalledTimes(expected === first ? 0 : 1);
      expect(view.queryAllByRole('alert')).toHaveLength(mode === 'refused' ? 1 : 0);
      if (mode === 'refused') expect(view.getByRole('alert').textContent).toContain('Scene change failed');
      expect(errors).toHaveBeenCalledTimes(mode === 'refused' ? 1 : 0);
      expect(setActiveScene).not.toHaveBeenCalled();
      expect(play).not.toHaveBeenCalled();
      view.unmount();
    } finally {
      w.electronAPI = api;
      window.IntersectionObserver = observer;
    }
  });

  it('binds the activation to the open playback session', async () => {
    const bound = ({ children }: { children: React.ReactNode }) =>
      <DeckProvider playbackOwner={91}>{children}</DeckProvider>;
    const { result } = renderHook(() => useDeck(), { wrapper: bound });
    const activate = jest.fn(async () => {});
    await act(async () => {
      expect(await result.current.selectBoundScene('left', 'b', activate, () => true)).toBe(true);
    });
    expect(activate).toHaveBeenCalledWith(91);
  });

  it.each(['ok', 'failure', 'reopen'])('drops an obsolete %s while waiting for activation', async mode => {
    const { result } = renderHook(() => useDeck(), { wrapper });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const first = result.current.selectBoundScene('left', 'b', async () => {
      await pending;
      if (mode === 'failure') throw new Error('obsolete');
    }, () => true);
    await act(async () => {
      if (mode === 'reopen') window.dispatchEvent(new CustomEvent('sas:project-switched'));
      else expect(await result.current.selectBoundScene('left', 'c', async () => {}, () => true)).toBe(true);
      release();
      expect(await first).toBe(false);
      jest.advanceTimersByTime(200);
    });
    expect(result.current.leftDeck.selectedSceneId).toBe(mode === 'reopen' ? null : 'c');
    expect(setActiveScene).not.toHaveBeenCalled();
  });

  it.each(['accepted', 'refused', 'stop', 'late-stop', 'reopen', 'new-selection', 'unmount', 'view', 'playing'])(
    'keeps the latest transport intent after %s', async mode => {
      const play = jest.fn().mockResolvedValue({ success: true });
      const stop = jest.fn().mockResolvedValue({ success: true });
      const w = window as unknown as { electronAPI: typeof api };
      w.electronAPI = { ...api, deck: Object.assign({}, api.deck, { play, stop }) };
      try {
        const { result, unmount } = renderHook(() => useDeck(), { wrapper });
        await act(async () => { result.current.setDeckPlaying('left', true); });
        let finish!: () => void;
        const activation = new Promise<void>(resolve => { finish = resolve; });
        const activate = jest.fn(async () => {
          await activation;
          if (mode === 'refused') throw new Error('refused');
        });
        let owned = true;
        const change = result.current.selectBoundScene('left', 'b', activate, () => owned);
        if (mode === 'stop') await act(async () => result.current.stopDeck('left'));
        else if (mode !== 'playing') act(() => result.current.setDeckPlaying('left', false));
        await act(async () => { jest.advanceTimersByTime(250); });
        expect(play).not.toHaveBeenCalled();
        await act(async () => {
          finish();
          if (mode === 'refused') await expect(change).rejects.toThrow('refused');
          else expect(await change).toBe(true);
        });
        expect(result.current.leftDeck.selectedSceneId).toBe(mode === 'refused' ? null : 'b');
        if (mode === 'late-stop') await act(async () => result.current.stopDeck('left'));
        if (mode === 'reopen') act(() => { window.dispatchEvent(new CustomEvent('projectSwitched')); });
        if (mode === 'unmount') unmount();
        if (mode === 'view') owned = false;
        if (mode === 'new-selection') act(() => result.current.setDeckScene('left', null));
        await act(async () => { jest.advanceTimersByTime(500); });
        expect(activate).toHaveBeenCalledTimes(1);
        expect(setActiveScene).not.toHaveBeenCalled();
        expect(play).toHaveBeenCalledTimes(mode === 'accepted' ? 1 : 0);
        if (mode === 'accepted') expect(play).toHaveBeenCalledWith('loop-a', 'b', 'scene', true);
      } finally { w.electronAPI = api; }
    },
  );
});

describe('the deck write carries the reaction trigger (S-390)', () => {
  it('trigger then a same-scene follow-up within the debounce → ONE write, with the trigger', () => {
    const { result } = renderHook(() => useDeck(), { wrapper });
    act(() => {
      result.current.setDeckScene('left', 'scene-b', TRIGGER);
      result.current.setDeckScene('left', 'scene-b');
      jest.advanceTimersByTime(200);
    });
    expect(setActiveScene).toHaveBeenCalledTimes(1);
    expect(setActiveScene).toHaveBeenCalledWith('loop-a', 'scene-b', 'scene', TRIGGER);
  });

  it('a different scene replaces the write and carries no trigger', () => {
    const { result } = renderHook(() => useDeck(), { wrapper });
    act(() => {
      result.current.setDeckScene('left', 'scene-b', TRIGGER);
      result.current.setDeckScene('left', 'scene-c');
      jest.advanceTimersByTime(200);
    });
    expect(setActiveScene).toHaveBeenCalledTimes(1);
    expect(setActiveScene).toHaveBeenCalledWith('loop-a', 'scene-c', 'scene', undefined);
  });

  it.each(['clear', 'invalid', 'empty', 'unmount', 'switch', 'desktop'])('cancels pending scene IPC on %s', boundary => {
    const { result, unmount } = renderHook(() => useDeck(), { wrapper });
    act(() => { result.current.setDeckScene('left', 'old', TRIGGER); });
    act(() => { jest.advanceTimersByTime(149); });
    if (boundary === 'unmount') unmount();
    else act(() => {
      if (boundary === 'clear') result.current.setDeckScene('left', null);
      if (boundary === 'invalid') result.current.initializeDeckScenes([{ id: 'new' }]);
      if (boundary === 'empty') result.current.initializeDeckScenes([]);
      if (boundary === 'switch') window.dispatchEvent(new CustomEvent('sas:project-switched'));
      if (boundary === 'desktop') window.dispatchEvent(new CustomEvent('projectSwitched'));
    });
    act(() => { jest.advanceTimersByTime(1); });
    expect(setActiveScene).not.toHaveBeenCalled();
  });

  it.each(['loaded', 'reset'])('forgets the reaction trigger on a same-ID project %s', boundary => {
    let clear: (() => void) | undefined;
    const off = jest.fn();
    const subscribe = (fn: () => void) => { clear = fn; return off; };
    const engine = boundary === 'loaded' ? { onProjectLoaded: subscribe } : { onProjectReset: subscribe };
    const w = window as unknown as { electronAPI: typeof api & { engine?: typeof engine } };
    w.electronAPI = { ...api, engine };
    try {
      const { result, unmount } = renderHook(() => useDeck(), { wrapper });
      act(() => { result.current.setDeckScene('left', 'same', TRIGGER); });
      act(() => { clear?.(); });
      act(() => { result.current.setDeckScene('left', 'same'); jest.advanceTimersByTime(150); });
      expect(setActiveScene).toHaveBeenCalledTimes(1);
      expect(setActiveScene).toHaveBeenCalledWith('loop-a', 'same', 'scene', undefined);
      unmount();
      expect(off).toHaveBeenCalledTimes(1);
    } finally { w.electronAPI = api; }
  });

  it('cancels A across A-B-A binding changes without suppressing the new gesture', () => {
    let deck!: ReturnType<typeof useDeck>;
    const Probe = () => { deck = useDeck(); return null; };
    const tree = (id: string) => <DeckProvider documentOwner={id}><Probe /></DeckProvider>;
    const { rerender } = render(tree('A'));
    act(() => { deck.setDeckScene('left', 'same', TRIGGER); });
    rerender(tree('B'));
    rerender(tree('A'));
    act(() => { jest.advanceTimersByTime(200); });
    expect(setActiveScene).not.toHaveBeenCalled();
    act(() => { deck.setDeckScene('left', 'same'); jest.advanceTimersByTime(150); });
    expect(setActiveScene).toHaveBeenCalledWith('loop-a', 'same', 'scene', undefined);
  });

  it('carries the current binding through the timer after same-ID reopen', () => {
    let deck!: ReturnType<typeof useDeck>;
    const Probe = () => { deck = useDeck(); return null; };
    const tree = (id: number) => <DeckProvider documentOwner="same" playbackOwner={id}><Probe /></DeckProvider>;
    const { rerender } = render(tree(1));
    act(() => { deck.setDeckScene('left', 'same', TRIGGER); });
    rerender(tree(2));
    act(() => { jest.advanceTimersByTime(160); });
    expect(setActiveScene).not.toHaveBeenCalled();
    act(() => { deck.setDeckScene('left', 'same'); jest.advanceTimersByTime(150); });
    expect(setActiveScene).toHaveBeenCalledWith('loop-a', 'same', 'scene', undefined, 2);
  });

  it('a plain gesture carries none', () => {
    const { result } = renderHook(() => useDeck(), { wrapper });
    act(() => {
      result.current.setDeckScene('left', 'scene-d');
      jest.advanceTimersByTime(200);
    });
    expect(setActiveScene).toHaveBeenCalledWith('loop-a', 'scene-d', 'scene', undefined);
  });
});

describe('a follow is not an edit: only a user\'s choice tells the engine', () => {
  it('follow: the deck shows the scene and no setActiveScene is sent', () => {
    const { result } = renderHook(() => useDeck(), { wrapper });
    act(() => {
      result.current.followDeckScene('left', 'scene-b');
      jest.advanceTimersByTime(1000);
    });
    expect(result.current.leftDeck.selectedSceneId).toBe('scene-b');
    expect(setActiveScene).not.toHaveBeenCalled();
  });

  it('click: the deck shows the scene and one setActiveScene is sent', () => {
    const { result } = renderHook(() => useDeck(), { wrapper });
    act(() => {
      result.current.setDeckScene('left', 'scene-b');
      jest.advanceTimersByTime(1000);
    });
    expect(result.current.leftDeck.selectedSceneId).toBe('scene-b');
    expect(setActiveScene).toHaveBeenCalledTimes(1);
    expect(setActiveScene).toHaveBeenCalledWith('loop-a', 'scene-b', 'scene', undefined);
  });

  it('the hook that follows the project\'s active scene sends nothing, on load and when an agent moves it', () => {
    let deck!: ReturnType<typeof useDeck>;
    const Probe = ({ active }: { active: string }) => {
      deck = useDeck();
      useDeckFollowsActiveScene({
        deckId: 'left', selectedSceneId: deck.leftDeck.selectedSceneId, activeSceneId: active,
        sceneIds: ['scene-a', 'scene-b'], followDeckScene: deck.followDeckScene,
      });
      return null;
    };
    const tree = (active: string) => <DeckProvider><Probe active={active} /></DeckProvider>;
    const { rerender } = render(tree('scene-a'));
    act(() => { jest.advanceTimersByTime(1000); });
    expect(deck.leftDeck.selectedSceneId).toBe('scene-a');
    rerender(tree('scene-b'));
    act(() => { jest.advanceTimersByTime(1000); });
    expect(deck.leftDeck.selectedSceneId).toBe('scene-b');
    expect(setActiveScene).not.toHaveBeenCalled();
  });

  it('a click, then a follow of the same scene inside the debounce: still one write, the user\'s', () => {
    const { result } = renderHook(() => useDeck(), { wrapper });
    act(() => {
      result.current.setDeckScene('left', 'scene-b');
      jest.advanceTimersByTime(100);
      result.current.followDeckScene('left', 'scene-b');
      jest.advanceTimersByTime(1000);
    });
    expect(setActiveScene).toHaveBeenCalledTimes(1);
    expect(setActiveScene).toHaveBeenCalledWith('loop-a', 'scene-b', 'scene', undefined);
  });

  it('a click, then a follow of another scene inside the debounce: the deck shows that scene and the stale write is dropped', () => {
    const { result } = renderHook(() => useDeck(), { wrapper });
    act(() => {
      result.current.setDeckScene('left', 'scene-b');
      jest.advanceTimersByTime(100);
      result.current.followDeckScene('left', 'scene-c');
      jest.advanceTimersByTime(1000);
    });
    expect(result.current.leftDeck.selectedSceneId).toBe('scene-c');
    expect(setActiveScene).not.toHaveBeenCalled();
  });
});
