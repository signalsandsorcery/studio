/**
 * S-236 (D-099): which track is in focus in Compose, at a glance.
 *
 * Steve selects a track in the arranger (S-216 brings its panel into focus in Compose), then scrolls
 * up SECONDS later to adjust its volume — and must find the row. S-216's mark sat on TrackRow's
 * wrapper as an inset ring, painted under the inner row's opaque background: invisible. Now:
 *  - the focused row gets a 3px accent edge on its left and a subtle accent tint behind its contents
 *    (the arranger's own accent, #6AF2C5 = sas-accent, so both views read as the same track);
 *  - on arrival from the arranger it pulses once (~600 ms), then rests at the subtle tint;
 *  - it PERSISTS — a fade could be gone by the time he scrolls up — until another track gets focus:
 *    a new arranger selection (pulse), or touching another Compose row (it moves there, no pulse).
 *    Touching the focused row keeps it; an arranger deselect keeps it; a project switch clears it.
 *
 * How: ONE host <style> rule keyed on the row's existing `data-track-db-id` (the SDK TrackRow's
 * wrapper) and aimed at its inner row (`[data-testid="sdk-track-row"]`, a direct child). Plugin DOM is
 * never mutated, so the mark survives re-renders and remounts; no SDK change, every panel (third-party
 * included) is covered; no polling and no renders — zero cost to playback (D-091). The id is escaped
 * with CSS.escape and quoted, so no id can break or inject into the rule. A guard test renders the
 * real SDK TrackRow so a markup change fails `npm test` instead of silently dropping the mark.
 */

export const TRACK_FOCUS_STYLE_ID = 'sas-track-focus';
/** The arrival pulse. */
export const TRACK_FOCUS_PULSE_MS = 600;
/** The SDK TrackRow's inner row — the element the mark paints (a direct child of the wrapper). */
export const TRACK_ROW_SELECTOR = '[data-testid="sdk-track-row"]';
/** The SDK TrackRow's wrapper attribute (the track's DB id). */
export const TRACK_DB_ID_ATTR = 'data-track-db-id';

const ACCENT = '#E0A958'; // sas-accent — the arranger theme's accent too (Alchemical Brass)
const TINT = 'rgba(224, 169, 88, 0.11)';
const TINT_PULSE = 'rgba(224, 169, 88, 0.34)';

/** CSS.escape, or (where it is missing, e.g. jsdom) a hex escape of every non-identifier character. */
export function escapeCssValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
  return value.replace(/[^a-zA-Z0-9_-]/g, (c: string): string => `\\${(c.codePointAt(0) ?? 0).toString(16)} `);
}

/** The stylesheet for a focused track ('' when none). `pulse`: the arrival animation runs once. */
export function trackFocusCss(trackDbId: string | null, pulse: boolean, escape: (value: string) => string = escapeCssValue): string {
  if (!trackDbId) return '';
  const row = `[${TRACK_DB_ID_ATTR}="${escape(trackDbId)}"] > ${TRACK_ROW_SELECTOR}`;
  return [
    // Its own stacking context: the tint paints above the row's background, under its contents.
    `${row} { isolation: isolate; }`,
    `${row}::before { content: ''; position: absolute; left: 0; top: 0; bottom: 0; width: 3px; background: ${ACCENT}; pointer-events: none; z-index: 2; }`,
    `${row}::after { content: ''; position: absolute; inset: 0; background: ${TINT}; pointer-events: none; z-index: -1;${
      pulse ? ` animation: sas-track-focus-pulse ${TRACK_FOCUS_PULSE_MS}ms ease-out 1;` : ''
    } }`,
    ...(pulse ? [`@keyframes sas-track-focus-pulse { from { background: ${TINT_PULSE}; } to { background: ${TINT}; } }`] : []),
  ].join('\n');
}

export interface TrackFocusDeps {
  doc: Document | null;
  setTimer(cb: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

export class TrackFocus {
  private focused: string | null = null;
  private pulseTimer: unknown = null;

  constructor(private readonly deps: TrackFocusDeps) {}

  /** The focused track's DB id, or null. */
  current(): string | null {
    return this.focused;
  }

  /** Focus this track. `pulse` (an arrival from the arranger): one soft pulse, then the resting mark. */
  focus(trackDbId: string, opts: { pulse: boolean }): void {
    if (!trackDbId) return;
    if (this.focused === trackDbId && !opts.pulse) return;
    this.focused = trackDbId;
    this.stopPulseTimer();
    this.render(opts.pulse);
    if (opts.pulse) {
      // Rest without the animation afterwards, so a later remount of the row never pulses again.
      this.pulseTimer = this.deps.setTimer(() => {
        this.pulseTimer = null;
        this.render(false);
      }, TRACK_FOCUS_PULSE_MS + 100);
    }
  }

  /** No track in focus (a project switch). */
  clear(): void {
    this.focused = null;
    this.stopPulseTimer();
    this.render(false);
  }

  /**
   * Touching another Compose row moves the focus there (no pulse); touching the focused row keeps it.
   * One capture listener for pointer and keyboard focus. Returns the detach.
   */
  attachInteraction(): () => void {
    const doc = this.deps.doc;
    if (!doc) return (): void => undefined;
    const onInteract = (event: Event): void => {
      const target = event.target;
      if (!target || typeof (target as Element).closest !== 'function') return;
      const wrapper = (target as Element).closest(`[${TRACK_DB_ID_ATTR}]`);
      // Only an SDK TrackRow's wrapper counts (its inner row is a direct child).
      if (!wrapper || !Array.from(wrapper.children).some((child: Element): boolean => child.matches(TRACK_ROW_SELECTOR))) return;
      const id = wrapper.getAttribute(TRACK_DB_ID_ATTR);
      if (id && id !== this.focused) this.focus(id, { pulse: false });
    };
    doc.addEventListener('pointerdown', onInteract, true);
    doc.addEventListener('focusin', onInteract, true);
    return (): void => {
      doc.removeEventListener('pointerdown', onInteract, true);
      doc.removeEventListener('focusin', onInteract, true);
    };
  }

  private stopPulseTimer(): void {
    if (this.pulseTimer !== null) this.deps.clearTimer(this.pulseTimer);
    this.pulseTimer = null;
  }

  private render(pulse: boolean): void {
    const doc = this.deps.doc;
    if (!doc) return;
    let style = doc.getElementById(TRACK_FOCUS_STYLE_ID) as HTMLStyleElement | null;
    if (!style) {
      style = doc.createElement('style');
      style.id = TRACK_FOCUS_STYLE_ID;
      doc.head.appendChild(style);
    }
    style.textContent = trackFocusCss(this.focused, pulse);
  }
}

/** The renderer's one track focus (production deps). */
let shared: TrackFocus | null = null;
export function trackFocus(): TrackFocus {
  if (!shared) {
    shared = new TrackFocus({
      doc: typeof document === 'undefined' ? null : document,
      setTimer: (cb: () => void, ms: number): unknown => setTimeout(cb, ms),
      clearTimer: (handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>),
    });
  }
  return shared;
}
