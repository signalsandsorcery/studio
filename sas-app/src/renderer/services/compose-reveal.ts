/**
 * S-216 (D-091): selecting a track in the arranger brings it into focus in Compose — its scene
 * switched to if needed, its panel opened, a collapsed group opened (by the panel, through the
 * reveal bus), the row scrolled into view and focused (S-236: track-focus.ts marks it — persistently,
 * with one pulse on arrival). Never in the way:
 *  - asynchronous and coalesced: rapid selections keep only the last; the work runs at idle
 *    (requestIdleCallback), in small steps, never blocking input, the playhead or audio;
 *  - when Compose is folded away nothing is forced open: the request waits and runs when Compose
 *    is shown again (its adapter attaches / reports visible);
 *  - it looks for the row for a few seconds (the scene's panels may still be loading), then gives
 *    up quietly.
 * The same request works for any source that selects a track (tool = button).
 */
import type { PluginRevealRequest } from '../../shared/types/plugin-sdk.types';
import { emitReveal } from './reveal-bus';
import { trackFocus } from './track-focus';

export interface ComposeRevealTarget {
  /** The track's DB id (tracks.id). */
  trackDbId: string;
  /** Its home scene (null: leave the scene as it is). */
  sceneId: string | null;
  /** The panel (plugin id) owning it, when known. */
  panelId?: string | null;
}

/** What Compose (LoopWorkstation) lends the reveal while it is mounted. */
export interface ComposeAdapter {
  /** The scene Compose shows. */
  currentSceneId(): string | null;
  /** Switch Compose to this scene, the way a click on it does. */
  selectScene(sceneId: string): void;
  /** Open this panel's section (its id = the plugin id; never closes others). True when it was closed. */
  openPanel(panelId: string): boolean;
}

export interface ComposeRevealDeps {
  emitReveal(request: PluginRevealRequest): void;
  /** The track's row in Compose (the SDK TrackRow's `data-track-db-id`), or null. */
  findRow(trackDbId: string): HTMLElement | null;
  /** Run `cb` when the renderer is idle; returns a cancel. */
  scheduleIdle(cb: () => void): () => void;
  now(): number;
  /** S-236: mark the arrived-at track as Compose's focused track (one pulse, then it persists). */
  focusTrack(trackDbId: string): void;
}

/** How long a reveal looks for its row (the scene's panels may still be adopting tracks). */
export const REVEAL_TIMEOUT_MS = 4000;
/** Between two reveal requests to the panels while the row is still missing. */
export const REVEAL_REEMIT_MS = 250;
/** A section the reveal had to open animates open; the scroll waits this long for its layout. */
export const REVEAL_SETTLE_MS = 350;
/** The accordion body that holds a panel's rows: `accordion-content-<panel id>`. */
const SECTION_CONTENT_PREFIX = 'accordion-content-';

export class ComposeReveal {
  private adapter: ComposeAdapter | null = null;
  /** Compose is on screen (not folded away) — WorkstationPage says. */
  private visible = true;
  private pending: ComposeRevealTarget | null = null;
  private generation = 0;
  private cancelScheduled: (() => void) | null = null;

  constructor(private readonly deps: ComposeRevealDeps) {}

  /** Compose mounted: it lends the reveal its adapter (a waiting request runs). Returns the detach. */
  attach(adapter: ComposeAdapter): () => void {
    this.adapter = adapter;
    this.kick();
    return (): void => {
      if (this.adapter === adapter) this.adapter = null;
    };
  }

  /** Compose folded away (false) or shown again (true): a waiting request runs when shown. Never unfolds it. */
  setVisible(visible: boolean): void {
    this.visible = visible;
    if (visible) this.kick();
  }

  /**
   * Focus this track (the latest call wins); null drops a request still waiting. S-236: the focus
   * mark itself stays on a deselect — Steve scrolls up to that row seconds later.
   */
  request(target: ComposeRevealTarget | null): void {
    this.generation += 1;
    this.cancelScheduled?.();
    this.cancelScheduled = null;
    if (!target) {
      this.pending = null;
      return;
    }
    this.pending = target;
    this.kick();
  }

  /** Tests / diagnostics: the request still waiting, if any. */
  waiting(): ComposeRevealTarget | null {
    return this.pending;
  }

  private kick(): void {
    if (!this.pending || this.cancelScheduled) return;
    const gen = this.generation;
    const target = this.pending;
    this.cancelScheduled = this.deps.scheduleIdle(() => {
      this.cancelScheduled = null;
      this.start(gen, target);
    });
  }

  private start(gen: number, target: ComposeRevealTarget): void {
    const adapter = this.adapter;
    if (gen !== this.generation) return;
    if (!adapter || !this.visible) return; // folded away / not mounted: waits for setVisible / attach
    if (target.sceneId && adapter.currentSceneId() !== target.sceneId) adapter.selectScene(target.sceneId);
    const startedAt = this.deps.now();
    let emittedAt = Number.NEGATIVE_INFINITY;
    let settleUntil = Number.NEGATIVE_INFINITY;
    const requestId = `reveal-${gen}`;
    const step = (): void => {
      this.cancelScheduled = null;
      if (gen !== this.generation) return; // superseded
      const current = this.adapter;
      if (!current || !this.visible) return; // folded meanwhile: the request waits
      if (target.panelId && current.openPanel(target.panelId)) settleUntil = this.deps.now() + REVEAL_SETTLE_MS;
      const row = this.deps.findRow(target.trackDbId);
      const t = this.deps.now();
      if (row) {
        // The section that holds it (a panel the catalog didn't name, or one closed meanwhile).
        const section = row.closest(`[id^="${SECTION_CONTENT_PREFIX}"]`)?.id.slice(SECTION_CONTENT_PREFIX.length);
        if (section && current.openPanel(section)) settleUntil = t + REVEAL_SETTLE_MS;
        if (t >= settleUntil) {
          this.focus(row, target.trackDbId);
          this.pending = null;
          return;
        }
        this.cancelScheduled = this.deps.scheduleIdle(step); // let the section open first
        return;
      }
      if (t - startedAt > REVEAL_TIMEOUT_MS) {
        this.pending = null; // not in Compose (or never rendered): give up quietly
        return;
      }
      if (t - emittedAt >= REVEAL_REEMIT_MS) {
        emittedAt = t;
        // Every panel hears it; the owner opens a collapsed group (panels that adopted the scene's
        // tracks after an earlier request hear the next one).
        this.deps.emitReveal({ trackDbId: target.trackDbId, requestId });
      }
      this.cancelScheduled = this.deps.scheduleIdle(step);
    };
    step();
  }

  private focus(row: HTMLElement, trackDbId: string): void {
    this.deps.focusTrack(trackDbId);
    if (typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
}

function cssEscape(value: string): string {
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(value) : value.replace(/["\\]/g, '\\$&');
}

/** The renderer's one reveal (production deps). */
let shared: ComposeReveal | null = null;
export function composeReveal(): ComposeReveal {
  if (!shared) {
    shared = new ComposeReveal({
      emitReveal,
      findRow: (trackDbId: string): HTMLElement | null =>
        typeof document === 'undefined' ? null : document.querySelector<HTMLElement>(`[data-track-db-id="${cssEscape(trackDbId)}"]`),
      // At least 50 ms apart, then when the renderer is idle (at most a second later).
      scheduleIdle: (cb: () => void): (() => void) => {
        let idle: number | null = null;
        const timer = setTimeout(() => {
          if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
            idle = window.requestIdleCallback(() => cb(), { timeout: 1000 });
          } else {
            cb();
          }
        }, 50);
        return (): void => {
          clearTimeout(timer);
          if (idle !== null) window.cancelIdleCallback(idle);
        };
      },
      now: (): number => Date.now(),
      focusTrack: (trackDbId: string): void => trackFocus().focus(trackDbId, { pulse: true }),
    });
  }
  return shared;
}
