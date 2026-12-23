import { expect, type Page } from '@playwright/test';
import { loadedOnce, SYNTH, type Studio } from './studio-page';

/** One note as every host's door takes it. */
export interface Note { pitch: number; startBeat: number; durationBeats: number; velocity: number }

/** How one host makes a track and replaces its notes from outside the page's controls. */
export interface TrackNotesHost {
  /** Makes a track in the active scene and returns its id. */
  addTrack(name: string): Promise<string>;
  write(trackId: string, notes: Note[]): Promise<void>;
}

/** The track's notes as the document has them. Desktop groups them by clip; Web returns them directly. */
const stored = (page: Page, trackId: string) => page.evaluate(async ({ plugin, trackId }) => {
  const midi = await (window as unknown as Studio).electronAPI.pluginHost.invoke(plugin, 'readMidiNotes', [trackId]) as
    { clips?: { notes?: Note[] }[]; notes?: Note[] };
  const notes = midi.clips ? midi.clips.flatMap(clip => clip.notes ?? []) : midi.notes ?? [];
  return notes.map(({ pitch, startBeat, durationBeats, velocity }) => ({ pitch, startBeat, durationBeats, velocity }));
}, { plugin: SYNTH, trackId });

/** The notes the track's piano roll draws: pitch and start, in start order. */
const drawn = (page: Page) => page.getByTestId('sdk-pr-note').evaluateAll(notes => notes
  .map(note => ({ pitch: Number(note.getAttribute('data-pitch')), startBeat: Number(note.getAttribute('data-start-beat')) }))
  .sort((a, b) => a.startBeat - b.startBeat || a.pitch - b.pitch));

const placed = (notes: Note[]) => notes.map(({ pitch, startBeat }) => ({ pitch, startBeat }));

/**
 * Start from a project with one scene and no tracks, the deck stopped. Notes written onto a track from outside the
 * page's controls are the document's notes and the ones the track's piano roll draws when it is opened. A second
 * write, made while the piano roll is open, replaces them in the document and in the open piano roll, so the
 * musician never edits notes that are no longer the track's. Nothing is loaded again on the way.
 */
export async function exerciseTrackNotes(page: Page, host: TrackNotesHost) {
  const shownWithoutReload = await loadedOnce(page);
  const phrase: Note[] = [60, 64, 67, 72].map((pitch, beat) => ({ pitch, startBeat: beat, durationBeats: 1, velocity: 100 }));
  const answer: Note[] = [{ pitch: 55, startBeat: 0, durationBeats: 2, velocity: 90 }, { pitch: 62, startBeat: 2, durationBeats: 2, velocity: 90 }];

  const trackId = await host.addTrack('Lead');
  const row = page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${trackId}"]`);
  await expect(row, 'the track is a row').toBeAttached();
  expect(await stored(page, trackId), 'a new track has no notes').toEqual([]);

  await host.write(trackId, phrase);
  await expect.poll(() => stored(page, trackId), 'the document holds the notes written').toEqual(phrase);
  // The row's panel may be folded: a host that does not announce an outside edit does not open it either.
  const header = row.locator('xpath=ancestor::*[starts-with(@data-testid, "accordion-section-")][1]')
    .locator('[data-testid^="accordion-header-"]').first();
  if (await header.getAttribute('aria-expanded') !== 'true') await header.click();
  await row.getByTestId('sdk-plugin-button').click();
  await row.getByTestId('sdk-drawer-tab-edit').click();
  await expect(row.getByTestId('sdk-pr-note-count'), 'the piano roll counts them').toHaveText('4 notes');
  expect(await drawn(page), 'and draws each at its pitch and beat').toEqual(placed(phrase));

  // The piano roll stays open: the next write from outside must reach it.
  await host.write(trackId, answer);
  await expect.poll(() => stored(page, trackId), 'the second write replaces the notes in the document').toEqual(answer);
  await expect(row.getByTestId('sdk-pr-note-count'), 'the open piano roll shows the notes the track now has').toHaveText('2 notes');
  expect(await drawn(page), 'at their pitches and beats').toEqual(placed(answer));
  await shownWithoutReload();
}
