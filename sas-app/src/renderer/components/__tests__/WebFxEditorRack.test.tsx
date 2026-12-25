/** The editor of a built-in effect: a choice by its names, and a frequency by doublings. */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { WebFxEditor } from '../WebFxEditor';
import { showFxEditor } from '../../services/browserFxEditor';
import { addPanelFx, setPanelFxParam, type PanelFx } from '../../services/browserPanelFx';

function open(first: PanelFx) {
  let fx = first;
  const sets: Array<[string, number]> = [];
  render(<WebFxEditor />);
  act(() => showFxEditor({
    read: () => fx,
    set: async (key, value) => {
      sets.push([key, value]);
      fx = (setPanelFxParam([fx], 0, key, value) ?? [fx])[0];
      return true;
    },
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
  open(one('web-delay'));
  expect(row('Time')).toContain('375 ms');
  expect(row('Feedback')).toContain('35%');
  expect([slider('Time').min, slider('Time').max, slider('Time').step]).toEqual(['1', '3000', '1']);
  expect(row('Ping-pong')).toContain('Off');
});
