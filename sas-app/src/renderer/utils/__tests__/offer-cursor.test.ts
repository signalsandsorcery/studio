import { offerCursor, showField } from '../offer-cursor';

const at = (id: string): HTMLElement => document.getElementById(id)!;

beforeEach(() => {
  jest.useFakeTimers();
  document.body.innerHTML = '<button id="scene"></button><input id="other"><textarea id="field"></textarea>'
    + '<div data-own-shortcuts="arrangement"><div id="section" tabindex="0"></div></div>';
});
afterEach(() => jest.useRealTimers());

it.each([
  ['nothing has the cursor', '', '', 'field'],
  ['the pressed scene still has it', 'scene', '', 'field'],
  ['the musician went to the Arranger since', 'scene', 'section', 'section'],
  ['the musician was in the Arranger all along', 'section', '', 'section'],
  ['the musician writes in another field', 'other', '', 'other'],
])('%s', (_what, before, since, holds) => {
  if (before) at(before).focus();
  offerCursor(() => at('field'), 400);
  if (since) at(since).focus();
  jest.advanceTimersByTime(400);
  expect(document.activeElement?.id).toBe(holds);
});

it('on a phone the field is brought into sight, and the keyboard stays away until it is touched', () => {
  const before = window.matchMedia;
  window.matchMedia = ((query: string) => ({ matches: query === '(hover: none) and (pointer: coarse)' })) as unknown as typeof window.matchMedia;
  try {
    const into = at('field').scrollIntoView = jest.fn();
    offerCursor(() => at('field'), 400);
    jest.advanceTimersByTime(400);
    expect(into).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(document.body);
  } finally {
    window.matchMedia = before;
  }
});

describe('a field that another scroll carries off again', () => {
  /** The field moves for half a second. Returns how often it was brought into sight. */
  const shown = (since?: () => void): number => {
    const field = at('field'), began = Date.now();
    field.getBoundingClientRect = () => ({ top: Math.min(Date.now() - began, 500) }) as DOMRect;
    const into = field.scrollIntoView = jest.fn();
    showField(field);
    jest.advanceTimersByTime(300);
    expect(into).toHaveBeenCalledTimes(1);
    since?.();
    jest.advanceTimersByTime(5_000);
    return into.mock.calls.length;
  };

  it('is brought into sight once more when nothing moves any more', () => expect(shown()).toBe(2));
  it.each(['wheel', 'touchmove', 'pointerdown', 'keydown'])('not after somebody has touched the page: %s', (hand) => {
    expect(shown(() => window.dispatchEvent(new Event(hand)))).toBe(1);
  });
  it('not when the cursor is elsewhere by then', () => expect(shown(() => at('other').focus())).toBe(1));
});
