/**
 * Buffer for the most recent `orchestrator:expand-section` request.
 *
 * The orchestrator fires expand-section as a window CustomEvent. That works
 * when the target panel is already mounted, but during app boot or a
 * project switch the event can fire BEFORE the panel's listener exists —
 * the request is silently lost and the user never sees the section the
 * agent wanted to surface (the "alias race").
 *
 * Fix: `UIOrchestrator.expandSection` records the request here before
 * dispatching the window event. Panels peek on mount and consume the
 * request if (a) it is fresh and (b) they are the component that handles
 * that section. Peek/consume are separated so the left-deck workstation
 * doesn't swallow a `'transitions'` request that belongs to the right-deck
 * performance stack.
 */

export interface BufferedExpandSection {
  section: string;
  ts: number;
}

/**
 * How long a buffered request stays consumable. Long enough to cover a
 * mount after project switch; short enough that a stale request from
 * minutes ago doesn't pop a section out of nowhere.
 */
export const EXPAND_SECTION_BUFFER_TTL_MS = 5000;

let buffered: BufferedExpandSection | null = null;

/** Record an expand-section request (called by UIOrchestrator). */
export function recordExpandSection(section: string, now: number = Date.now()): void {
  buffered = { section, ts: now };
}

/** Peek the buffered request without consuming. Expired requests read as null. */
export function peekExpandSection(now: number = Date.now()): BufferedExpandSection | null {
  if (!buffered) return null;
  if (now - buffered.ts > EXPAND_SECTION_BUFFER_TTL_MS) {
    buffered = null;
    return null;
  }
  return buffered;
}

/**
 * Consume the buffered request IF the handler recognizes its section.
 * Returns the section when consumed, null otherwise. The predicate keeps
 * consumption scoped: each panel only claims sections it can actually show.
 */
export function consumeExpandSection(
  canHandle: (section: string) => boolean,
  now: number = Date.now(),
): string | null {
  const current = peekExpandSection(now);
  if (!current) return null;
  if (!canHandle(current.section)) return null;
  buffered = null;
  return current.section;
}

/** Test seam. */
export function _clearExpandSectionBufferForTests(): void {
  buffered = null;
}
