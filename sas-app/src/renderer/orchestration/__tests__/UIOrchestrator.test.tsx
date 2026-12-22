/**
 * Integration tests for UIOrchestrator. Mounts the provider with a stubbed
 * DeckProvider + window.electronAPI and asserts that synthetic domain
 * events trigger the expected context calls and window CustomEvents.
 */

import React from 'react';
import { act, render, renderHook } from '@testing-library/react';
import { UIOrchestratorProvider, useUIOrchestrator } from '../UIOrchestrator';
import type { DomainEvent } from '../../../shared/types/domain-events';
import type { Handler } from '../types';
import { commandTargets } from '../../commands/registry';

// Stub the DeckContext used by the orchestrator. We mock the *module* so
// `useDeck()` returns a controllable double without spinning up the real
// engine bindings.
const followDeckSceneMock = jest.fn();
/** A reaction only shows a scene: it must never use the call that tells the engine. */
const setDeckSceneMock = jest.fn();
const leftDeckState = { selectedSceneId: null as string | null };
jest.mock('../../contexts/DeckContext', () => ({
  useDeck: () => ({
    leftDeck: leftDeckState,
    followDeckScene: followDeckSceneMock,
    setDeckScene: setDeckSceneMock,
  }),
}));

// Stub global toast API so handlers can call it without a real ToastProvider.
const toastApi = {
  success: jest.fn(),
  error: jest.fn(),
  warning: jest.fn(),
  info: jest.fn(),
};

beforeEach(() => {
  followDeckSceneMock.mockReset();
  setDeckSceneMock.mockReset();
  leftDeckState.selectedSceneId = null;
  toastApi.success.mockReset();
  toastApi.error.mockReset();
  toastApi.warning.mockReset();
  toastApi.info.mockReset();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (window as any).toast = toastApi;
});

afterEach(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  delete (window as any).toast;
});

const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <UIOrchestratorProvider coalesceWindowMs={1} disableIpcSubscription={true}>
    {children}
  </UIOrchestratorProvider>
);

function flushCoalescer(): Promise<void> {
  // Coalescer is configured with a 1ms window in tests; wait two ticks.
  return new Promise<void>((resolve) => setTimeout(resolve, 5));
}

describe('UIOrchestrator', () => {
  // A reaction shows a scene; it never tells the engine (a projection is not an edit).
  afterEach(() => { expect(setDeckSceneMock).not.toHaveBeenCalled(); });

  it('D-674: the decks target lists loop-a only and a right-deck follow sets nothing', () => {
    leftDeckState.selectedSceneId = 's9';
    renderHook(() => useUIOrchestrator(), { wrapper });
    const targets = commandTargets();
    expect(targets.get('decks')?.decks()).toEqual([{ deckId: 'loop-a', selectedSceneId: 's9', playing: false }]);
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    targets.get('orchestrator')?.followScene('right', 's2');
    logSpy.mockRestore();
    expect(followDeckSceneMock).not.toHaveBeenCalled();
    targets.get('orchestrator')?.followScene('left', 's2');
    expect(followDeckSceneMock).toHaveBeenCalledWith('left', 's2');
    expect(setDeckSceneMock).not.toHaveBeenCalled();
  });

  it('agent scene:created → deck navigates + scenes accordion expands + toast', async () => {
    const expandSpy = jest.fn();
    window.addEventListener('orchestrator:expand-section', expandSpy);

    const { result } = renderHook(() => useUIOrchestrator(), { wrapper });

    const event: DomainEvent = {
      type: 'scene:created',
      timestamp: 0,
      provenance: 'agent',
      payload: { sceneId: 's1', name: 'Verse' },
    };
    act(() => {
      result.current.dispatch(event);
    });
    await act(async () => {
      await flushCoalescer();
    });

    expect(followDeckSceneMock).toHaveBeenCalledWith('left', 's1');
    expect(expandSpy).toHaveBeenCalled();
    const detail = (expandSpy.mock.calls[0][0] as CustomEvent).detail;
    expect(detail).toEqual({ section: 'scenes' });
    expect(toastApi.success).toHaveBeenCalledWith('Scene created', 'Verse');

    window.removeEventListener('orchestrator:expand-section', expandSpy);
  });

  it('user provenance does NOT auto-navigate', async () => {
    const { result } = renderHook(() => useUIOrchestrator(), { wrapper });
    act(() => {
      result.current.dispatch({
        type: 'scene:created',
        timestamp: 0,
        provenance: 'user',
        payload: { sceneId: 's1', name: 'Verse' },
      });
    });
    await act(async () => {
      await flushCoalescer();
    });
    expect(followDeckSceneMock).not.toHaveBeenCalled();
    expect(toastApi.success).not.toHaveBeenCalled();
  });

  it('coalesces a burst into a single dispatch round', async () => {
    const expandSpy = jest.fn();
    window.addEventListener('orchestrator:expand-section', expandSpy);
    const { result } = renderHook(() => useUIOrchestrator(), { wrapper });

    act(() => {
      // Five rapid track:created events — same scene, different tracks.
      for (let i = 0; i < 5; i++) {
        result.current.dispatch({
          type: 'track:created',
          timestamp: 0,
          provenance: 'agent',
          payload: {
            sceneId: 's1',
            trackId: `t${i}`,
            displayName: `Track ${i}`,
            kind: 'synth',
          },
        });
      }
    });
    await act(async () => {
      await flushCoalescer();
    });

    // Each event individually expands 'synths' (5 events → 5 expands).
    // What coalescing buys us is a single timer/flush round, not a
    // single side-effect; per-event behaviors still run for each.
    expect(expandSpy).toHaveBeenCalledTimes(5);

    window.removeEventListener('orchestrator:expand-section', expandSpy);
  });

  it('registerHandler runs custom handler alongside built-in', async () => {
    const customSpy = jest.fn();
    const { result } = renderHook(() => useUIOrchestrator(), { wrapper });

    let unregister!: () => void;
    act(() => {
      const handler: Handler<'scene:created'> = (event) => {
        customSpy(event.payload.name);
      };
      unregister = result.current.registerHandler('scene:created', handler);
    });

    act(() => {
      result.current.dispatch({
        type: 'scene:created',
        timestamp: 0,
        provenance: 'agent',
        payload: { sceneId: 's1', name: 'Verse' },
      });
    });
    await act(async () => {
      await flushCoalescer();
    });

    expect(customSpy).toHaveBeenCalledWith('Verse');
    // built-in still ran
    expect(followDeckSceneMock).toHaveBeenCalled();

    // Unregister stops further calls
    customSpy.mockReset();
    followDeckSceneMock.mockReset();
    act(() => {
      unregister();
    });
    act(() => {
      result.current.dispatch({
        type: 'scene:created',
        timestamp: 0,
        provenance: 'agent',
        payload: { sceneId: 's2', name: 'Drop' },
      });
    });
    await act(async () => {
      await flushCoalescer();
    });
    expect(customSpy).not.toHaveBeenCalled();
    // built-in still ran (proves registry cleanup is scoped)
    expect(followDeckSceneMock).toHaveBeenCalledWith('left', 's2');
  });

  it('lastEvent reflects the most recent dispatched event', async () => {
    const { result } = renderHook(() => useUIOrchestrator(), { wrapper });
    act(() => {
      result.current.dispatch({
        type: 'bpm:changed',
        timestamp: 0,
        provenance: 'agent',
        payload: { bpm: 128 },
      });
    });
    await act(async () => {
      await flushCoalescer();
    });
    expect(result.current.lastEvent?.type).toBe('bpm:changed');
  });

  it('handler exception does not break subsequent events', async () => {
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { result } = renderHook(() => useUIOrchestrator(), { wrapper });
    act(() => {
      result.current.registerHandler('scene:created', () => {
        throw new Error('boom');
      });
    });
    act(() => {
      result.current.dispatch({
        type: 'scene:created',
        timestamp: 0,
        provenance: 'agent',
        payload: { sceneId: 's1', name: 'A' },
      });
    });
    await act(async () => {
      await flushCoalescer();
    });
    // Built-in handler still ran despite custom throwing.
    expect(followDeckSceneMock).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('rejects useUIOrchestrator outside provider', () => {
    expect(() => renderHook(() => useUIOrchestrator())).toThrow(
      /UIOrchestratorProvider/
    );
  });

  it('renders children', () => {
    const { container } = render(
      <UIOrchestratorProvider disableIpcSubscription={true}>
        <span data-testid="child">hello</span>
      </UIOrchestratorProvider>
    );
    expect(container.querySelector('[data-testid="child"]')).not.toBeNull();
  });
});
