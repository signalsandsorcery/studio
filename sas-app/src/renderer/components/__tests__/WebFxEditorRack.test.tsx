/** The editor of a built-in effect: a choice by its names, and a frequency by doublings. */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { WebFxEditor } from '../WebFxEditor';
import { showFxEditor } from '../../services/browserFxEditor';
import { addPanelFx, renewPanelFx, setPanelFxParam, type PanelFx } from '../../services/browserPanelFx';

function open(first: PanelFx, tempo = { bpm: 120 }) {
  let fx = first;
  const sets: Array<[string, number]> = [];
  render(<WebFxEditor />);
  act(() => showFxEditor({
    read: () => ({ ...fx }),
    set: async (key, value) => {
      sets.push([key, value]);
      fx = (setPanelFxParam([fx], 0, key, value) ?? [fx])[0];
      return true;
    },
    renew: async () => {
      fx = (renewPanelFx([fx], 0) ?? [fx])[0];
      return true;
    },
    bpm: () => tempo.bpm,
  }));
  return { sets, now: () => fx };
}
const one = (pluginId: string): PanelFx => (addPanelFx([], pluginId) as PanelFx[])[0];
const slider = (name: string): HTMLInputElement => screen.getByRole('slider', { name }) as HTMLInputElement;
/** What the row of a knob shows beside it. */
const row = (name: string): string => slider(name).closest('label')?.textContent ?? '';
afterEach(() => act(() => showFxEditor(null)));

it('shows a choice by its names and sets it by its number', async () => {
  const { sets } = open(one('web-filter'));
  const type = slider('Type');
  expect([type.min, type.max, type.step, type.value]).toEqual(['0', '2', '1', '0']);
  expect(row('Type')).toContain('Low pass');
  await act(async () => { fireEvent.change(type, { target: { value: '2' } }); });
  expect(sets).toEqual([['type', 2]]);
  expect(row('Type')).toContain('High pass');
  expect(slider('Type').getAttribute('aria-valuetext')).toBe('High pass');
});

it('gives each doubling of a frequency the same room, and saves whole hertz', async () => {
  const { sets } = open(one('web-filter'));
  const cutoff = slider('Cutoff');
  // 1000 Hz is 9.97 octaves above 1 Hz; the ends are 20 Hz and 20,000 Hz.
  expect([cutoff.min, cutoff.max, cutoff.step, cutoff.value]).toEqual(['4.32', '14.29', '0.01', '9.97']);
  expect(row('Cutoff')).toContain('1000 Hz');
  await act(async () => { fireEvent.change(cutoff, { target: { value: '10.97' } }); });
  // One octave up from the slider's place, which is a hundredth of an octave fine: whole hertz.
  expect(sets).toEqual([['cutoffHz', 2006]]);
  await act(async () => { fireEvent.change(slider('Cutoff'), { target: { value: '14.29' } }); });
  // The slider's end is a little past the knob's: the knob's end is saved.
  expect(sets[1]).toEqual(['cutoffHz', 20000]);
  await act(async () => { fireEvent.change(slider('Cutoff'), { target: { value: '4.32' } }); });
  expect(sets[2]).toEqual(['cutoffHz', 20]);
  expect(row('Cutoff')).toContain('20 Hz');
});

it('leaves an amount and a value with a unit as they were shown before', () => {
  open({ ...one('web-delay'), params: { ...one('web-delay').params, length: 0 } });
  expect(row('Time')).toContain('375 ms');
  expect(row('Feedback')).toContain('35%');
  expect([slider('Time').min, slider('Time').max, slider('Time').step]).toEqual(['1', '3000', '1']);
  expect(row('Ping-pong')).toContain('Off');
});

describe('a delay that keeps to a note length', () => {
  const length = (): HTMLSelectElement => screen.getByRole('combobox', { name: 'Length' }) as HTMLSelectElement;
  const time = (): string => screen.getByTestId('web-fx-time').textContent ?? '';

  it('is a dotted eighth at first, says how long that is now, and has a time to set only when it is free', async () => {
    const tempo = { bpm: 120 };
    const { sets } = open(one('web-delay'), tempo);
    expect(length().selectedOptions[0].textContent).toBe('1/8 dotted');
    expect(time()).toBe('375 ms');
    expect(screen.queryByRole('slider', { name: 'Time' })).toBeNull();
    tempo.bpm = 90;
    act(() => { window.dispatchEvent(new CustomEvent('edit:undo-changed')); });
    expect(time()).toBe('500 ms');
    await act(async () => { fireEvent.change(length(), { target: { value: '5' } }); });
    expect(sets).toEqual([['length', 5]]);
    expect(time()).toBe('667 ms');
    await act(async () => { fireEvent.change(length(), { target: { value: '0' } }); });
    expect(time()).toBe('');
    expect(slider('Time').value).toBe('375');
  });

  it('says when the length is more than it can hold', () => {
    open({ ...one('web-delay'), params: { ...one('web-delay').params, length: 1 } }, { bpm: 60 });
    expect(time()).toBe('3000 ms (longest)');
  });
});

it('offers the new effect in the place of an older one, and then shows its knobs', async () => {
  const { now } = open({ pluginId: 'web-compressor', enabled: true, params: { thresholdDb: -30, ratio: 8, attackMs: 5, releaseMs: 200 } });
  expect(screen.queryByRole('slider', { name: 'Knee' })).toBeNull();
  await act(async () => { fireEvent.click(screen.getByTestId('web-fx-renew')); });
  expect(now()).toEqual({ pluginId: 'web-compressor-2', enabled: true, params: { thresholdDb: -30, ratio: 8, attackMs: 5, releaseMs: 200, kneeDb: 12, gainDb: 0 } });
  expect(slider('Knee').value).toBe('12');
  expect(screen.queryByTestId('web-fx-renew')).toBeNull();
});

it('shows an effect that was opened between the first drawing and the first listening', () => {
  const Opens: React.FC = () => {
    React.useLayoutEffect(() => showFxEditor({ read: () => FILTER, set: async () => true, renew: async () => false, bpm: () => 120 }), []);
    return null;
  };
  render(<><WebFxEditor /><Opens /></>);
  expect(screen.getByRole('dialog', { name: 'Filter' })).toBeTruthy();
});
const FILTER = one('web-filter');
