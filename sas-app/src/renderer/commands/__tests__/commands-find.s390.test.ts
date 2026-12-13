/**
 * @jest-environment jsdom
 *
 * S-390: ui_find — elements by data-testid (exact or prefix*) and/or text, optionally inside a track row, with
 * window bounds, visibility and disabled state.
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import { findElements, FIND_DEFAULT_LIMIT } from '../find';

const VIEWPORT = { width: 1200, height: 800 };

function el(tag: string, attrs: Record<string, string>, text: string, rect: { x: number; y: number; w: number; h: number }, parent: HTMLElement = document.body): HTMLElement {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.textContent = text;
  e.getBoundingClientRect = (): DOMRect =>
    ({ left: rect.x, top: rect.y, width: rect.w, height: rect.h, right: rect.x + rect.w, bottom: rect.y + rect.h, x: rect.x, y: rect.y, toJSON: () => ({}) }) as DOMRect;
  parent.appendChild(e);
  return e;
}

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('findElements', () => {
  it('by exact test id, with bounds and visibility', () => {
    el('button', { 'data-testid': 'deck-play-button' }, 'Play', { x: 10, y: 20, w: 32, h: 32 });
    el('button', { 'data-testid': 'deck-play-button-x' }, 'Other', { x: 10, y: 20, w: 32, h: 32 });
    const r = findElements(document, { testId: 'deck-play-button' }, VIEWPORT);
    expect(r.matches).toEqual([
      { testId: 'deck-play-button', trackDbId: null, text: 'Play', bounds: { x: 10, y: 20, width: 32, height: 32 }, visible: true, disabled: false },
    ]);
  });

  it('by test id prefix, inside one track row', () => {
    const rowA = el('div', { 'data-testid': 'sdk-track-row-wrapper', 'data-track-db-id': 'db-a' }, '', { x: 0, y: 0, w: 100, h: 40 });
    const rowB = el('div', { 'data-testid': 'sdk-track-row-wrapper', 'data-track-db-id': 'db-b' }, '', { x: 0, y: 50, w: 100, h: 40 });
    el('button', { 'data-testid': 'sdk-generate-button' }, 'Create', { x: 1, y: 1, w: 10, h: 10 }, rowA);
    const b = el('button', { 'data-testid': 'sdk-generate-button' }, 'Create', { x: 1, y: 51, w: 10, h: 10 }, rowB);
    (b as HTMLButtonElement).disabled = true;
    const r = findElements(document, { testId: 'sdk-gen*', trackId: 'db-b' }, VIEWPORT);
    expect(r.matches).toHaveLength(1);
    expect(r.matches[0]).toMatchObject({ testId: 'sdk-generate-button', trackDbId: 'db-b', disabled: true });
  });

  it('by text (case-insensitive, aria-label and title count); offscreen and zero-size are not visible', () => {
    el('button', { 'aria-label': 'Open Settings' }, '', { x: 2000, y: 10, w: 20, h: 20 });
    el('button', { title: 'settings gear' }, '', { x: 10, y: 10, w: 0, h: 0 });
    const r = findElements(document, { text: 'SETTINGS' }, VIEWPORT);
    expect(r.matches).toHaveLength(2);
    expect(r.matches.every((m) => m.visible === false)).toBe(true);
  });

  it('limits and reports truncation; an unknown row finds nothing', () => {
    for (let i = 0; i < FIND_DEFAULT_LIMIT + 5; i++) el('div', { 'data-testid': `item-${i}` }, `x${i}`, { x: 0, y: i, w: 5, h: 5 });
    const r = findElements(document, { testId: 'item-*' }, VIEWPORT);
    expect(r.matches).toHaveLength(FIND_DEFAULT_LIMIT);
    expect(r.truncated).toBe(true);
    expect(findElements(document, { testId: 'item-*', trackId: 'ghost' }, VIEWPORT).matches).toEqual([]);
    expect(findElements(document, { testId: 'item-*', limit: 3 }, VIEWPORT).matches).toHaveLength(3);
  });
});
