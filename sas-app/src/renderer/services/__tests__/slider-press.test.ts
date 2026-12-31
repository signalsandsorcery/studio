/**
 * @jest-environment jsdom
 *
 * The page's side of "one press of a slider is one Undo step": which values carry the step a press named.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { isPageUndoStep } from '../../../shared/utils/page-undo-step';
import { RendererPluginHost } from '../renderer-plugin-host';
import { editStep, hostSliderStep, sliderStep, watchSliderPresses } from '../slider-press';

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

describe('the step of an edit written later and through several methods', () => {
  it('is the press\'s for all its values, and a new one after it or without a press', () => {
    press('a');
    const step = editStep('synth');
    expect(isPageUndoStep(step)).toBe(true);
    expect(editStep('synth')).toBe(step);
    press('b');
    expect(editStep('synth')).not.toBe(step);
    press('button');
    const free = editStep('synth');
    expect(isPageUndoStep(free)).toBe(true);
    expect(editStep('synth')).not.toBe(free);
  });

  it('is not the press another write already took', () => {
    press('a');
    const taken = volume('t1');
    expect(editStep('synth')).not.toBe(taken);
    expect(volume('t1')).toBe(taken);
  });

  it('goes with every call through the host\'s view, also after the next press, and with no other call', async () => {
    const invoke = jest.fn(async (..._call: unknown[]) => undefined);
    (window as unknown as { electronAPI: unknown }).electronAPI = { pluginHost: { invoke } };
    const host = new RendererPluginHost('synth');
    host._setActiveSceneId('s1');
    press('a');
    const edit = host.asOneUndoStep();
    const step = editStep('synth');
    press('b');
    host._setActiveSceneId('s2');
    await edit.setTrackVolumeAutomation!('t1', []);
    await edit.setSceneData('s1', 'track:t1:fade', {});
    await edit.setTrackVolume('t1', 0.5);
    await host.setSceneData('s1', 'k', 1);
    expect(invoke.mock.calls).toEqual([
      ['synth', 'setTrackVolumeAutomation', ['t1', []], 's2', step],
      ['synth', 'setSceneData', ['s1', 'track:t1:fade', {}], 's2', step],
      ['synth', 'setTrackVolume', ['t1', 0.5], 's2', step],
      ['synth', 'setSceneData', ['s1', 'k', 1], 's2'],
    ]);
  });

  it('a view kept in a scene stays there when the musician goes to another one; the host itself goes along', async () => {
    const invoke = jest.fn(async (..._call: unknown[]) => undefined);
    (window as unknown as { electronAPI: unknown }).electronAPI = { pluginHost: { invoke } };
    const host = new RendererPluginHost('synth');
    host._setActiveSceneId('s1');
    const kept = host.inThisScene();
    host._setActiveSceneId('s2');
    await kept.setTrackRole!('t1', 'bass');
    await host.setTrackRole!('t2', 'lead');
    expect(invoke.mock.calls.map((call) => call[3])).toEqual(['s1', 's2']);
    expect([kept.getActiveSceneId(), host.getActiveSceneId()]).toEqual(['s1', 's2']);
  });
});
