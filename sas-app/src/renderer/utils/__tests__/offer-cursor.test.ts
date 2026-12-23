import { offerCursor } from '../offer-cursor';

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
