/**
 * `ui_find` (S-390): locate on-screen elements by their `data-testid` (the app's ids and the SDK's `sdk-*`
 * markers) or visible text, scoped to a track row when asked, and report their window bounds. Read-only DOM.
 */
import type { UiFindMatch, UiFindQuery, UiFindResult } from '../../shared/ui-commands/protocol';
import { attrValue, findTrackRow, TRACK_DB_ID_ATTR } from './dom-actions';

export const FIND_DEFAULT_LIMIT = 25;
export const FIND_MAX_LIMIT = 200;
/** Text-only queries look at elements an agent can act on or name. */
const TEXT_CANDIDATES = '[data-testid], button, a, input, select, textarea, [role="button"], [aria-label]';

function textOf(el: Element): string {
  const input = el as HTMLInputElement;
  if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') return input.value || input.placeholder || '';
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim();
}

function isDisabled(el: Element): boolean {
  return (el as HTMLButtonElement).disabled === true || el.getAttribute('aria-disabled') === 'true';
}

export function findElements(doc: Document, query: UiFindQuery, viewport: { width: number; height: number }): UiFindResult {
  const limit = Math.min(Math.max(1, Math.floor(query.limit ?? FIND_DEFAULT_LIMIT)), FIND_MAX_LIMIT);
  let scope: ParentNode = doc;
  if (query.trackId) {
    const row = findTrackRow(doc, query.trackId);
    if (!row) return { matches: [], truncated: false, viewport };
    scope = row;
  }
  let candidates: Element[];
  if (query.testId) {
    const prefix = query.testId.endsWith('*');
    const id = prefix ? query.testId.slice(0, -1) : query.testId;
    candidates = Array.from(scope.querySelectorAll(prefix ? `[data-testid^=${attrValue(id)}]` : `[data-testid=${attrValue(id)}]`));
  } else {
    candidates = Array.from(scope.querySelectorAll(TEXT_CANDIDATES));
  }
  if (query.text) {
    const needle = query.text.toLowerCase();
    candidates = candidates.filter((el: Element): boolean => {
      const label = `${textOf(el)} ${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('title') ?? ''}`.toLowerCase();
      return label.includes(needle);
    });
  }
  const matches: UiFindMatch[] = candidates.slice(0, limit).map((el: Element): UiFindMatch => {
    const r = el.getBoundingClientRect();
    const visible = r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < viewport.height && r.left < viewport.width;
    return {
      testId: el.getAttribute('data-testid'),
      trackDbId: el.closest(`[${TRACK_DB_ID_ATTR}]`)?.getAttribute(TRACK_DB_ID_ATTR) ?? null,
      text: textOf(el).slice(0, 120),
      bounds: { x: r.left, y: r.top, width: r.width, height: r.height },
      visible,
      disabled: isDisabled(el),
    };
  });
  return { matches, truncated: candidates.length > limit, viewport };
}
