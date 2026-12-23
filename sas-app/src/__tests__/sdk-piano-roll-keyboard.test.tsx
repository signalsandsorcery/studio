/** The piano roll by keyboard alone: a cursor walks the grid, writes, moves, stretches and removes notes, and says where it is. */
import React, { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { PianoRollEditor, type PluginMidiNote } from '@signalsandsorcery/plugin-sdk';

let now: PluginMidiNote[] = [];
const heard = jest.fn();
function Roll({ start = [], disabled }: { start?: PluginMidiNote[]; disabled?: boolean }): React.ReactElement {
  const [notes, setNotes] = useState(start);
  now = notes;
  return <PianoRollEditor notes={notes} onChange={setNotes} bars={1} bpm={120} snap={1} onAuditionNote={heard} disabled={disabled} />;
}
const note = (pitch: number, startBeat: number, durationBeats = 1): PluginMidiNote => ({ pitch, startBeat, durationBeats, velocity: 90, channel: 0 });
const grid = (): HTMLElement => screen.getByRole('application', { name: 'Notes' });
const press = (key: string, more = {}): boolean => fireEvent.keyDown(grid(), { key, ...more });
const said = (): string => screen.getByTestId('sdk-pr-cursor-text').textContent ?? '';
const short = (): [number, number, number][] => now.map((n) => [n.pitch, n.startBeat, n.durationBeats]);

beforeEach(() => heard.mockClear());

it('writes a first note where the cursor stands, and Enter there removes it again', () => {
  render(<Roll />);
  fireEvent.focus(grid());
  expect(said()).toBe('C4, bar 1, beat 1, empty');
  press('ArrowRight');
  press('ArrowUp');
  press('Enter');
  expect(short()).toEqual([[61, 1, 1]]);
  expect(said()).toBe('Added. C#4, bar 1, beat 2, note 1 beat long');
  expect(heard).toHaveBeenCalledTimes(1);
  press('Enter', { repeat: true });
  expect(short()).toHaveLength(1);
  press('Enter');
  expect(short()).toEqual([]);
  expect(said()).toBe('Removed. C#4, bar 1, beat 2, empty');
  press('ArrowLeft');
  expect(said()).toBe('C#4, bar 1, beat 1, empty');
});

it('begins on the first note, and moves it, stretches it and shortens it within the clip', () => {
  render(<Roll start={[note(70, 2), note(50, 1)]} />);
  fireEvent.focus(grid());
  press('ArrowRight', { altKey: true });
  press('ArrowUp', { altKey: true });
  expect(short()).toEqual([[70, 2, 1], [51, 2, 1]]);
  expect(said()).toBe('Moved. D#3, bar 1, beat 3, note 1 beat long');
  for (let i = 0; i < 4; i += 1) press('ArrowRight', { shiftKey: true });
  expect(short()[1]).toEqual([51, 2, 2]);
  expect(said()).toBe('D#3, bar 1, beat 3, note 2 beats long');
  for (let i = 0; i < 4; i += 1) press('ArrowLeft', { shiftKey: true });
  expect(short()[1]).toEqual([51, 2, 1]);
});

it('stays in the grid, jumps an octave with Shift, and leaves other keys to the page', () => {
  render(<Roll />);
  fireEvent.focus(grid());
  for (let i = 0; i < 9; i += 1) press('ArrowRight');
  expect(said()).toBe('C4, bar 1, beat 4, empty');
  for (let i = 0; i < 9; i += 1) press('ArrowUp', { shiftKey: true });
  expect(said()).toBe('C6, bar 1, beat 4, empty');
  expect([press(' '), press('z', { metaKey: true }), press('Tab')]).toEqual([true, true, true]);
  expect(press('ArrowLeft')).toBe(false);
});

it('shows no cursor to a pointer, and does nothing while it is disabled', () => {
  const { unmount } = render(<Roll />);
  fireEvent.pointerDown(grid(), { clientX: 5, clientY: 5 });
  fireEvent.focus(grid());
  expect(screen.queryByTestId('sdk-pr-cursor')).toBeNull();
  unmount();
  render(<Roll disabled />);
  fireEvent.focus(grid());
  press('Enter');
  expect(now).toEqual([]);
});
