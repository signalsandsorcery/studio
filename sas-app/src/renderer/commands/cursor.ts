/**
 * The agent cursor's state (S-390): where the narrated pointer is, what it highlights and who drives it. A tiny
 * store the `AgentCursorOverlay` renders; the narrated performer writes it. Presence only — never persisted.
 */
import type { UiRect } from '../../shared/ui-commands/protocol';

export interface CursorState {
  visible: boolean;
  x: number;
  y: number;
  /** The CSS transition time of the current glide. */
  glideMs: number;
  /** The step being narrated. */
  label: string | null;
  /** The element the step highlights (window coordinates). */
  highlight: UiRect | null;
  /** Who drives the cursor (shown beside it). */
  actor: string | null;
  /** True while the cursor waits on an element (e.g. generating). */
  parked: boolean;
}

const HIDDEN: CursorState = {
  visible: false,
  x: 0,
  y: 0,
  glideMs: 0,
  label: null,
  highlight: null,
  actor: null,
  parked: false,
};

export class CursorStore {
  private state: CursorState = HIDDEN;
  private readonly listeners = new Set<(s: CursorState) => void>();

  get(): CursorState {
    return this.state;
  }

  set(patch: Partial<CursorState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of [...this.listeners]) l(this.state);
  }

  hide(): void {
    this.set({ visible: false, label: null, highlight: null, parked: false });
  }

  subscribe(listener: (s: CursorState) => void): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }
}

let shared: CursorStore | null = null;
export function agentCursor(): CursorStore {
  if (!shared) shared = new CursorStore();
  return shared;
}
