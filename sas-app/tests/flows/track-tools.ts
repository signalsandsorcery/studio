import { expect, type Page } from '@playwright/test';
import { rows, tracks } from './studio-page';

/** How one host creates, mutes, solos and deletes a track of the active scene. */
export interface TrackHost {
  create(name: string): Promise<string>;
  mute(id: string, on: boolean): Promise<void>;
  solo(id: string, on: boolean): Promise<void>;
  remove(id: string): Promise<void>;
  /** Bring the page up to date with the edits: nothing on Desktop, a reload on Web. */
  shows(): Promise<void>;
}

/** Start from a new project with one empty scene. Every edit must reach the document and the rows on screen. */
export async function exerciseTrackTools(page: Page, host: TrackHost) {
  expect(await tracks(page)).toEqual([]);
  const one = { id: await host.create('Lead one'), name: 'Lead one' };
  const two = { id: await host.create('Lead two'), name: 'Lead two' };
  expect(one.id).not.toBe(two.id);
  await host.shows();
  const plain = { muted: false, soloed: false };
  await expect.poll(() => rows(page), 'both new tracks are rows, in the order they were made')
    .toEqual([{ ...one, ...plain }, { ...two, ...plain }]);
  expect(await tracks(page)).toEqual([one, two]);

  await host.mute(one.id, true);
  await host.solo(two.id, true);
  await host.shows();
  await expect.poll(() => rows(page), 'Mute lands on the first row and Solo on the second')
    .toEqual([{ ...one, muted: true, soloed: false }, { ...two, muted: false, soloed: true }]);

  await host.mute(one.id, false);
  await host.solo(two.id, false);
  await host.shows();
  await expect.poll(() => rows(page), 'both are switched off again').toEqual([{ ...one, ...plain }, { ...two, ...plain }]);

  await host.mute(two.id, true);
  await host.remove(one.id);
  await host.shows();
  await expect.poll(() => rows(page), 'the deleted track is gone and the other keeps its mute')
    .toEqual([{ ...two, muted: true, soloed: false }]);
  expect(await tracks(page)).toEqual([two]);
}
