/**
 * UIOrchestrator — types
 *
 * The orchestrator is the single module responsible for translating
 * `domain:event` payloads (emitted by AI / CLI / plugin tools) into UI
 * side-effects: navigation, focus, scroll, accordion expansion, toasts.
 *
 * Built-in handlers reuse existing context APIs (`DeckContext`,
 * `PerformanceStackContext`, `ToastContext`). For state local to a component
 * (e.g. `LoopWorkstation`'s accordion), the orchestrator dispatches a small
 * set of `orchestrator:*` window CustomEvents which the relevant component
 * listens for. This keeps the orchestrator's contract narrow without forcing
 * every consumer to live inside a global context.
 */

import type { DomainEvent, DomainEventType } from '../../shared/types/domain-events';
import type { SystemSectionId } from '../hooks/useAccordionState';

// ── CustomEvent payload schemas ─────────────────────────────────────────────

export interface OrchestratorExpandSectionDetail {
  section: SystemSectionId;
}

export interface OrchestratorFocusTrackDetail {
  trackId: string;
  pulse?: boolean;
}

export interface OrchestratorFocusSceneDetail {
  sceneId: string;
}

export interface OrchestratorPulseFxDetail {
  trackId: string;
  category: string;
}

/**
 * The full set of orchestrator-emitted window events. Components that
 * react to one of these listen with a typed handler from `events.ts`.
 */
export type OrchestratorWindowEventName =
  | 'orchestrator:expand-section'
  | 'orchestrator:focus-track'
  | 'orchestrator:focus-scene'
  | 'orchestrator:pulse-fx';

// ── Handler context ─────────────────────────────────────────────────────────

/**
 * Subset of API surface a handler can call. Built by the provider and
 * passed to every handler invocation. Kept narrow so handlers stay
 * easy to unit-test against a mock.
 */
export interface OrchestratorHandlerContext {
  /** Navigate the left deck (composition cue) to a scene */
  selectSceneOnLeftDeck(sceneId: string): void;
  /**
   * S-577: navigate the left deck to a scene the project is ACTIVATING (an agent's scene:activated): the deck's follow
   * hook holds the selection until the project's active scene catches up (useDeckFollowsActiveScene). Optional: a
   * handler falls back to selectSceneOnLeftDeck when absent (mocks).
   */
  followActivatedSceneOnLeftDeck?(sceneId: string): void;
  /** Currently selected scene on the left deck (null if none) */
  getLeftDeckSceneId(): string | null;
  /** Expand an accordion section in the left workstation */
  expandSection(section: SystemSectionId): void;
  /** Scroll a track into view + brief highlight pulse */
  focusTrack(trackId: string, opts?: { pulse?: boolean }): void;
  /** Scroll a scene into view in the navigator */
  focusScene(sceneId: string): void;
  /** Pulse-highlight an FX toggle button */
  pulseFx(trackId: string, category: string): void;
  /** Show a toast notification */
  toast(args: { type: 'success' | 'error' | 'warning' | 'info'; title: string; message?: string }): void;
}

/**
 * Handler signature. Pure-ish: handlers may dispatch via the context but
 * MUST NOT mutate engine/DB state — the mutation has already happened
 * upstream via ToolRegistry. Handlers translate event → UI intent only.
 */
export type Handler<T extends DomainEventType = DomainEventType> = (
  event: Extract<DomainEvent, { type: T }>,
  ctx: OrchestratorHandlerContext
) => void;

// ── Policy ──────────────────────────────────────────────────────────────────

/**
 * User-configurable policy for the orchestrator. Defaults are all-on:
 * AI/CLI commands pull the UI along by default; users disable in Settings.
 */
export interface OrchestrationPolicy {
  autoNavigateToNewScene: boolean;
  autoFocusNewTrack: boolean;
  showAgentToasts: boolean;
}

export const DEFAULT_ORCHESTRATION_POLICY: OrchestrationPolicy = {
  autoNavigateToNewScene: true,
  autoFocusNewTrack: true,
  showAgentToasts: true,
};

// ── Public orchestrator API ─────────────────────────────────────────────────

export interface UIOrchestratorAPI {
  /**
   * Manually dispatch an event. Used by tests + by callers that want to
   * synthesize an orchestration without going through DomainEventBus.
   */
  dispatch(event: DomainEvent): void;

  /**
   * Register a custom handler for a specific event type. Returns an
   * unsubscribe function. Used by plugins to react to their own event
   * types without modifying the built-in registry.
   */
  registerHandler<T extends DomainEventType>(type: T, handler: Handler<T>): () => void;

  /**
   * Last event seen by the orchestrator. For tests + components that want
   * to derive state from "what happened most recently".
   */
  readonly lastEvent: DomainEvent | null;
}
