/**
 * The `ui:command` IPC protocol between main's CommandGateway and the renderer's command bus (S-390).
 *
 * main → renderer `ui:command` (a {@link UiRequest} with a correlation id); renderer → main `ui:commandResult`
 * (a {@link UiReply} carrying the same id). The renderer posts its catalogue on boot over `ui:catalogue`.
 * Plain JSON both ways (structured-clone safe).
 */
import type { UiPerformance } from './catalogue';
import type { Actor } from '../types/actor';

/**
 * The intent whose domain event a UI REACTION answers (S-390 per-call tagging, mgmt ruling on the S-393 replay): a
 * UIOrchestrator reaction (e.g. the deck following an agent's `scene_activate`) forwards the triggering event's
 * intent + actor on the IPC call it makes, so main attributes that write to the triggering intent — not to the local
 * owner. Plain JSON (it rides the IPC payload).
 */
export interface IntentTrigger {
  intentId: string;
  actor: Actor;
}

/** Who asked for a performed command: shown on the cursor; never a gate. */
export interface UiRequestActor {
  participantId: string;
  kind: 'human' | 'agent' | 'system';
}

export interface UiPerformRequest {
  correlationId: string;
  kind: 'perform';
  commandId: string;
  args: Record<string, unknown>;
  performance: UiPerformance;
  actor?: UiRequestActor;
  intentId?: string;
}

export interface UiViewStateRequest {
  correlationId: string;
  kind: 'view-state';
}

export interface UiFindQuery {
  /** Exact `data-testid` (a trailing `*` matches a prefix, e.g. `sdk-generate-*`). */
  testId?: string;
  /** Case-insensitive substring of the element's visible text or aria-label. */
  text?: string;
  /** Restrict to the row of this track (DB id or engine id). */
  trackId?: string;
  /** Max matches (default 25). */
  limit?: number;
}

export interface UiFindRequest {
  correlationId: string;
  kind: 'find';
  query: UiFindQuery;
}

export type UiRequest = UiPerformRequest | UiViewStateRequest | UiFindRequest;

/** Why the renderer could not do it. */
export type UiErrorCode = 'unknown_command' | 'invalid_args' | 'target_unavailable' | 'not_found' | 'failed';

export type UiReply =
  | { correlationId: string; ok: true; data: unknown }
  | { correlationId: string; ok: false; code: UiErrorCode; error: string };

export interface UiPerformResult {
  commandId: string;
  performance: UiPerformance;
  /** The narrated steps, in order (also recorded for instant runs). */
  steps: string[];
  /** False when the wanted state already held (e.g. muting a muted track): nothing was clicked. */
  changed: boolean;
  durationMs: number;
  detail?: Record<string, unknown>;
}

/** One entry of the catalogue the renderer posts on boot: what it can perform. */
export interface UiCatalogueEntry {
  id: string;
  agent: boolean;
}

export interface UiCataloguePost {
  /** Bumped when the renderer's command set changes shape. */
  version: number;
  commands: UiCatalogueEntry[];
}

export interface UiRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface UiFindMatch {
  testId: string | null;
  /** The row's track (DB id) when the element sits in a track row. */
  trackDbId: string | null;
  text: string;
  /** Bounds in window (CSS px) coordinates. */
  bounds: UiRect;
  /** On screen (non-zero size and inside the viewport). */
  visible: boolean;
  disabled: boolean;
}

export interface UiFindResult {
  matches: UiFindMatch[];
  truncated: boolean;
  viewport: { width: number; height: number };
}

/** A track row as it stands on screen (presence: what the user sees, never the document). */
export interface UiViewRow {
  trackDbId: string | null;
  trackId: string | null;
  role: string | null;
  panelId: string | null;
  generating: boolean;
  prompt: string | null;
  focused: boolean;
  drawerOpen: boolean;
}

/** S-419: the workstation row Space plays/stops — the one the user last clicked or focused (presence). */
export type UiTransportContext = 'arrangement' | 'scene';

/**
 * The app's view state: PRESENCE (design D invariant 6) — what is on screen, never project document state and
 * never logged to the intent log.
 */
export interface UiViewState {
  page: 'workstation' | 'other';
  decks: Array<{ deckId: 'loop-a' | 'loop-b'; selectedSceneId: string | null; playing: boolean }>;
  /** The scene Compose shows. */
  composeSceneId: string | null;
  expandedSections: string[];
  focusedTrackId: string | null;
  drawers: string[];
  rows: UiViewRow[];
  arrangerSelection: unknown;
  modals: string[];
  /** The command the bus is performing right now, if any. */
  performing: { commandId: string; source: string } | null;
  /** S-419: the active row — what Space (and `ui_transport_toggle` with context auto) plays/stops. */
  transportContext: UiTransportContext;
}
