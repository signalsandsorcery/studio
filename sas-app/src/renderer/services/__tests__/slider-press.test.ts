/**
 * @jest-environment jsdom
 *
 * The page's side of "one press of a slider is one Undo step": which values carry the step a press named.
 */
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { isPageUndoStep } from '../../../shared/utils/page-undo-step';
import { hostSliderStep, sliderStep, watchSliderPresses } from '../slider-press';

let stop: () => void;
const at = (id: string): Element => document.getElementById(id)!;
const press = (id: string, clicks = 1): void => {
  at(id).dispatchEvent(new Event('pointerdown', { bubbles: true }));
  at(id).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, detail: clicks }));
};
const volume = (track: string): string | undefined => hostSliderStep('synth', 'setTrackVolume', [track, 0.5]);

beforeEach(() => {
  if (typeof crypto.randomUUID !== 'function') {
    let n = 0;
    Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}` });
  }
  document.body.innerHTML = '<div id="quiet"><input id="a" type="range"><input id="b" type="range"></div><input id="off" type="range" disabled><button id="button"></button>';
  // A panel that keeps the pointer to itself, as the scene card does.
  at('quiet').addEventListener('pointerdown', (e) => e.stopPropagation());
  stop = watchSliderPresses();
});
afterEach(() => stop());

describe('the step of a slider press', () => {
  it('is the same for every value until the next press, the one sent after the release too', () => {
    expect(volume('t1')).toBeUndefined();
    press('a');
    const step = volume('t1');
    expect(isPageUndoStep(step)).toBe(true);
    at('a').dispatchEvent(new Event('pointerup', { bubbles: true }));
    expect(volume('t1')).toBe(step);
    press('a');
    expect(isPageUndoStep(volume('t1'))).toBe(true);
    expect(volume('t1')).not.toBe(step);
  });

  it('belongs to the first door the press writes through', () => {
    press('a');
    const step = volume('t1');
    expect(volume('t2')).toBeUndefined();
    expect(hostSliderStep('synth', 'setTrackPan', ['t1', 0])).toBeUndefined();
    expect(sliderStep('scene-level')).toBeUndefined();
    expect(volume('t1')).toBe(step);
  });

  it('is only for slider methods, and the others do not take the press', () => {
    press('a');
    expect(hostSliderStep('synth', 'setTrackMute', ['t1', true])).toBeUndefined();
    expect(isPageUndoStep(volume('t1'))).toBe(true);
  });

  it('ends at a press of anything else and at a key', () => {
    for (const end of [() => press('button'), () => press('off'), () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }))]) {
      press('a');
      expect(volume('t1')).toBeDefined();
      end();
      expect(volume('t1')).toBeUndefined();
    }
  });

  it('is one for both presses of a double-click on one slider', () => {
    press('a');
    const step = volume('t1');
    press('a', 2);
    expect(volume('t1')).toBe(step);
    press('b', 2);
    expect(volume('t1')).not.toBe(step);
  });
});
