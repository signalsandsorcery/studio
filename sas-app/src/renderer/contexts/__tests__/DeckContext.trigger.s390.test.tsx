/**
 * S-390 per-call tagging: a UIOrchestrator reaction's trigger rides the deck's debounced backend write, and a
 * same-scene follow-up inside the debounce (the deck-follows-active-scene hook catching up) keeps it; a different
 * scene is a new write and carries none.
 */
import React from 'react';
import { renderHook, act } from '@testing-library/react';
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

  it('a plain gesture carries none', () => {
    const { result } = renderHook(() => useDeck(), { wrapper });
    act(() => {
      result.current.setDeckScene('left', 'scene-d');
      jest.advanceTimersByTime(200);
    });
    expect(setActiveScene).toHaveBeenCalledWith('loop-a', 'scene-d', 'scene', undefined);
  });
});
