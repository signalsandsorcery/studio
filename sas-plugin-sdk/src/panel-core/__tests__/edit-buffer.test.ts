/**
 * The piano roll's buffer is read again after a reload of the tracks, except while it holds an edit of the
 * musician's own that the document does not have yet.
 */
import { EditBufferClock, editBuffersToRefresh, sameEditBuffer } from '../edit-buffer';
import type { PluginMidiNote } from '../../types/plugin-sdk.types';

const note = (pitch: number, startBeat = 0): PluginMidiNote => ({ pitch, startBeat, durationBeats: 1, velocity: 100 }) as PluginMidiNote;

describe('EditBufferClock', () => {
  it('a buffer nobody edited is not ahead, and every loaded track is read again', () => {
    const clock = new EditBufferClock();
    expect(clock.ahead('a')).toBe(false);
    expect(editBuffersToRefresh(new Set(['a', 'b']), clock)).toEqual(['a', 'b']);
  });

  it('an edit keeps its track out of the re-read until its save is answered', () => {
    const clock = new EditBufferClock();
    const edit = clock.edited('a');
    expect(editBuffersToRefresh(new Set(['a', 'b']), clock)).toEqual(['b']);
    clock.saved('a', edit);
    expect(editBuffersToRefresh(new Set(['a', 'b']), clock)).toEqual(['a', 'b']);
  });

  it('the answer to an older save does not release a newer edit', () => {
    const clock = new EditBufferClock();
    const first = clock.edited('a');
    const second = clock.edited('a');
    clock.saved('a', first);
    expect(clock.ahead('a')).toBe(true);
    clock.saved('a', second);
    expect(clock.ahead('a')).toBe(false);
  });

  it('a read that began before an edit is out of date', () => {
    const clock = new EditBufferClock();
    const began = clock.at('a');
    const edit = clock.edited('a');
    clock.saved('a', edit);
    expect(clock.at('a')).not.toBe(began);
    expect(clock.at('b')).toBe(0);
  });
});

describe('sameEditBuffer', () => {
  it('is true for the same notes in the same order only', () => {
    expect(sameEditBuffer([note(60), note(64, 1)], [note(60), note(64, 1)])).toBe(true);
    expect(sameEditBuffer([note(60), note(64, 1)], [note(64, 1), note(60)])).toBe(false);
    expect(sameEditBuffer([note(60)], [note(60), note(64, 1)])).toBe(false);
    expect(sameEditBuffer([note(60)], [{ ...note(60), velocity: 90 }])).toBe(false);
    expect(sameEditBuffer([], [])).toBe(true);
  });
});
