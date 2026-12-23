/**
 * UIOrchestrator — single module that translates `domain:event` payloads
 * (emitted by AI / CLI / plugin tools via ToolRegistry) into UI side
 * effects: navigation, accordion expansion, toasts, focus.
 *
 * The provider mounts inside DeckProvider so it can call deck-level APIs
 * directly. Handlers receive a narrow context (`OrchestratorHandlerContext`)
 * that abstracts the underlying providers — they never reach into React
 * internals or mutate engine state.
 *
 * See also:
 *   - `src/renderer/orchestration/types.ts` — type contracts
 *   - `src/renderer/orchestration/handlers/` — per-event handlers
 *   - `src/renderer/orchestration/coalesce.ts` — same-frame batching
 *   - `src/renderer/orchestration/policy.ts` — user-configurable policy
 */

import { announceDeckFollow } from '../hooks/useDeckFollowsActiveScene';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from 'react';
import type {
  DomainEvent,
  DomainEventType,
} from '../../shared/types/domain-events';
import { useDeck } from '../contexts/DeckContext';
import {
  type Handler,
  type OrchestratorHandlerContext,
  type UIOrchestratorAPI,
} from './types';
import { BUILTIN_HANDLERS } from './handlers';
import { EventCoalescer } from './coalesce';
import { recordExpandSection } from './expand-section-buffer';
import { commandBus } from '../commands';
import { useCommandTarget } from '../commands/registry';
import type { CommandBus } from '../commands/bus';
import type { SystemSectionId } from '../hooks/useAccordionState';
import type { IntentTrigger } from '../../shared/ui-commands/protocol';
import { isActor } from '../../shared/types/actor';

/** S-390: the intent + actor a reaction answers, when the event carries them (S-387 stamps both on registry events). */
function triggerOf(event: DomainEvent | null): IntentTrigger | null {
  if (!event || typeof event.intentId !== 'string' || !isActor(event.actor)) return null;
  return { intentId: event.intentId, actor: event.actor };
}

const UIOrchestratorContext = createContext<UIOrchestratorAPI | null>(null);

/**
 * Window globals used by handlers via `OrchestratorHandlerContext`. Defined
 * here so the dispatch surface is enumerated in one place.
 */
function dispatchOrchestratorEvent<TDetail>(
  name: string,
  detail: TDetail
): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(name, { detail }));
}

interface UIOrchestratorProviderProps {
  children: ReactNode;
  /** S-390: the command bus the reactions go through (tests pass their own). */
  bus?: CommandBus;
  /** Override the coalescing window. Defaults to 50ms. Used by tests. */
  coalesceWindowMs?: number;
  /**
   * Test seam: skip the `window.electronAPI.events.onDomainEvent` subscription.
   * Tests dispatch synthetic events via `dispatch()` directly.
   */
  disableIpcSubscription?: boolean;
}

export const UIOrchestratorProvider: React.FC<UIOrchestratorProviderProps> = ({
  children,
  coalesceWindowMs,
  disableIpcSubscription = false,
  bus,
}) => {
  const deck = useDeck();
  // S-390: the orchestrator's own reactions, lent to the command layer: its handlers reach them through the bus.
  useCommandTarget('orchestrator', {
    followScene: (which: 'left' | 'right', sceneId: string): void => {
      // D-674: the right deck (Deck B) is retired: the renderer keeps no state for it, so there is nothing to follow.
      if (which !== 'left') {
        console.log(`[UIOrchestrator] ui.deck.follow ignored for the retired ${which} deck (D-674)`);
        return;
      }
      // A reaction to something an agent already did (an activation the engine has, a created scene, a moved track):
      // the deck shows the scene and sends nothing, so there is no deck write left for the trigger to mark (S-390).
      deck.followDeckScene(which, sceneId || null);
    },
    expandSection: (section: string): void => {
      // Record first so a panel that mounts AFTER this dispatch (app boot, project switch) can still pick the
      // request up — see expand-section-buffer.ts.
      recordExpandSection(section as SystemSectionId);
      dispatchOrchestratorEvent('orchestrator:expand-section', { section });
    },
  });
  useCommandTarget('decks', {
    decks: () => [
      // D-674: Deck B (loop-b) is retired: the view state lists the scene deck only.
      { deckId: 'loop-a' as const, selectedSceneId: deck.leftDeck.selectedSceneId, playing: deck.leftDeck.isPlaying === true },
    ],
  });
  const busRef = useRef<CommandBus | null>(bus ?? null);
  const reactions = useCallback((): CommandBus => {
    if (!busRef.current) busRef.current = commandBus();
    return busRef.current;
  }, []);
  const lastEventRef = useRef<DomainEvent | null>(null);
  // Custom handlers are stored as opaque functions; the per-event narrowing
  // happens at dispatch time. We never call them outside `dispatchOne`, which
  // applies the type-safe cast back to a Handler shape.
  const customHandlersRef = useRef<Map<DomainEventType, Set<unknown>>>(new Map());

  // Build the handler context once. `useMemo` is keyed on `deck` since
  // `setDeckScene` is a stable callback inside DeckContext, but we want
  // the latest reference if the provider ever re-renders.
  // S-390: every UI reaction is a command on the bus (source 'orchestrator', instant). Behaviour of the
  // selection / expand reactions is unchanged (the commands call the same code, lent above); focus-track,
  // focus-scene and pulse-fx had no listener before and now act (reveal the row, the scene card, the FX button).
  const ctx: OrchestratorHandlerContext = useMemo(() => ({
    // The handlers run synchronously inside dispatchOne, so lastEventRef is the event this reaction answers: its
    // intent + actor ride the deck's IPC write (per-call tagging), which main attributes to that intent.
    selectSceneOnLeftDeck: (sceneId: string) => {
      void reactions().dispatch('ui.deck.follow', { deck: 'left', sceneId: sceneId || '' }, { source: 'orchestrator', trigger: triggerOf(lastEventRef.current) });
    },
    // S-577: an agent's activation: arm the deck's S-254 guard first (synchronously, before the follow command runs),
    // so its follow hook does not pull the deck back to the project's still-old active scene (useDeckFollowsActiveScene)
    followActivatedSceneOnLeftDeck: (sceneId: string) => {
      if (sceneId) announceDeckFollow('left', sceneId);
      void reactions().dispatch('ui.deck.follow', { deck: 'left', sceneId: sceneId || '' }, { source: 'orchestrator', trigger: triggerOf(lastEventRef.current) });
    },
    getLeftDeckSceneId: () => deck.leftDeck.selectedSceneId,
    expandSection: (section) => {
      void reactions().dispatch('ui.panel.expand', { section }, { source: 'orchestrator' });
    },
    focusTrack: (trackId, opts) => {
      void reactions().dispatch('ui.track.reveal', { trackId, pulse: opts?.pulse === true }, { source: 'orchestrator' });
    },
    focusScene: (sceneId) => {
      void reactions().dispatch('ui.scene.reveal', { sceneId }, { source: 'orchestrator' });
    },
    pulseFx: (trackId, category) => {
      void reactions().dispatch('ui.track.fx.pulse', { trackId, category }, { source: 'orchestrator' });
    },
    toast: ({ type, title, message }) => {
      const toastApi = (window as unknown as {
        toast?: {
          success: (t: string, m?: string) => void;
          error: (t: string, m?: string) => void;
          warning: (t: string, m?: string) => void;
          info: (t: string, m?: string) => void;
        };
      }).toast;
      if (!toastApi) return;
      toastApi[type](title, message);
    },
  }), [deck, reactions]);

  // Stable ref to the latest ctx so the coalescer (created once) sees fresh state.
  const ctxRef = useRef<OrchestratorHandlerContext>(ctx);
  useEffect(() => {
    ctxRef.current = ctx;
  }, [ctx]);

  // Dispatch a single event through the matching handler(s).
  const dispatchOne = useCallback((event: DomainEvent): void => {
    lastEventRef.current = event;
    const builtin = BUILTIN_HANDLERS[event.type] as
      | ((e: DomainEvent, c: OrchestratorHandlerContext) => void)
      | undefined;
    if (builtin) {
      try {
        builtin(event, ctxRef.current);
      } catch (err) {
        console.error(`[UIOrchestrator] built-in handler for ${event.type} threw:`, err);
      }
    }
    const customs = customHandlersRef.current.get(event.type);
    if (customs) {
      for (const handler of customs) {
        try {
          (handler as unknown as (e: DomainEvent, c: OrchestratorHandlerContext) => void)(
            event,
            ctxRef.current
          );
        } catch (err) {
          console.error(`[UIOrchestrator] custom handler for ${event.type} threw:`, err);
        }
      }
    }
  }, []);

  // Coalescer: buffer same-frame events, flush as batch. The flush callback
  // dispatches each event individually to its handler so the per-type
  // registry stays simple. Workflow events arrive last in their batch
  // (composite tools emit `workflow:completed` after children) — handlers
  // can opt into batch context later if needed.
  const coalescerRef = useRef<EventCoalescer | null>(null);
  if (coalescerRef.current == null) {
    coalescerRef.current = new EventCoalescer(
      (batch) => {
        for (const event of batch) dispatchOne(event);
      },
      { windowMs: coalesceWindowMs }
    );
  }

  const dispatch = useCallback((event: DomainEvent): void => {
    coalescerRef.current?.push(event);
  }, []);

  const registerHandler = useCallback(
    <T extends DomainEventType>(type: T, handler: Handler<T>) => {
      let set = customHandlersRef.current.get(type);
      if (!set) {
        set = new Set();
        customHandlersRef.current.set(type, set);
      }
      set.add(handler);
      return () => {
        const current = customHandlersRef.current.get(type);
        if (!current) return;
        current.delete(handler);
        if (current.size === 0) customHandlersRef.current.delete(type);
      };
    },
    []
  );

  // Subscribe to the IPC `domain:event` channel. Each event funnels through
  // the coalescer → per-type handlers.
  useEffect(() => {
    if (disableIpcSubscription) return;
    const electronAPI = (window as unknown as {
      electronAPI?: {
        events?: {
          onDomainEvent?: (cb: (event: DomainEvent) => void) => () => void;
        };
      };
    }).electronAPI;
    const subscribe = electronAPI?.events?.onDomainEvent;
    if (typeof subscribe !== 'function') return;
    const unsubscribe = subscribe((event: DomainEvent) => {
      dispatch(event);
    });
    return () => {
      try {
        unsubscribe?.();
      } catch {
        // ignore
      }
    };
  }, [dispatch, disableIpcSubscription]);

  // Flush + clear on unmount so pending events don't leak.
  useEffect(() => {
    return () => {
      coalescerRef.current?.clear();
    };
  }, []);

  const api: UIOrchestratorAPI = useMemo(
    () => ({
      dispatch,
      registerHandler,
      get lastEvent() {
        return lastEventRef.current;
      },
    }),
    [dispatch, registerHandler]
  );

  return (
    <UIOrchestratorContext.Provider value={api}>
      {children}
    </UIOrchestratorContext.Provider>
  );
};

/**
 * Hook for consumers that want to dispatch synthetic events or register
 * custom handlers. Throws if used outside the provider.
 */
export function useUIOrchestrator(): UIOrchestratorAPI {
  const ctx = useContext(UIOrchestratorContext);
  if (!ctx) {
    throw new Error('useUIOrchestrator must be used inside <UIOrchestratorProvider>');
  }
  return ctx;
}

/**
 * Optional variant — returns null if no provider is mounted. For
 * components that want orchestration if available but don't require it.
 */
export function useUIOrchestratorOptional(): UIOrchestratorAPI | null {
  return useContext(UIOrchestratorContext);
}
