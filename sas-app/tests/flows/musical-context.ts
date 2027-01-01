import { expect, type Page } from '@playwright/test';
import { loadedOnce, project } from './studio-page';

/** A scene's musical context as an outside caller names it. */
export interface MusicalContext {
  bpm: number;
  key: { tonic: string; mode: 'major' | 'minor' };
  /** One chord per bar, as roots with a quality: 'A:min', 'F:maj'. */
  chords: string[];
  genre: string;
}

/** How one host sets the active scene's musical context, and gives it a track, from outside the page's controls. */
export interface MusicalContextHost {
  setContext(context: MusicalContext): Promise<void>;
  addTrack(name: string): Promise<void>;
}

const toast = (page: Page, title: string) => page.locator('h4', { hasText: new RegExp(`^${title}$`, 'i') });

/** The four beats of every bar on screen, top to bottom. */
const grid = (page: Page) => page.getByTestId('chord-display').locator('[data-testid^="chord-beat-"]')
  .evaluateAll(cells => cells.map(cell => cell.textContent ?? ''));

/** What the page shows of the context: the tempo, the key, the genre. */
const shown = async (page: Page) => {
  const context = page.getByTestId('musical-context').first();
  return {
    bpm: Number(await page.getByTestId('bpm-display').first().getAttribute('data-bpm')),
    key: { tonic: await context.getAttribute('data-key-tonic'), mode: await context.getAttribute('data-key-mode') },
    genre: await page.getByTestId('genre-input').first().inputValue(),
  };
};

/** What the document holds of it, for the active scene. */
const stored = async (page: Page) => {
  const { tempo, active_scene_id: active, scenes } = await project(page);
  const scene = scenes.find(({ id }) => id === active)!;
  return { bpm: tempo, key: scene.chord_progression?.key ?? null, genre: scene.genre || null };
};

/**
 * Start from a new project with one scene and no tracks, the deck stopped. A tempo, key, chord progression and genre
 * set from outside the page's controls are what the Contract section shows, at once and without a reload, and what
 * the document holds. Once the scene has a track its key and chords are locked: the page says so and changes
 * nothing.
 */
export async function exerciseMusicalContext(page: Page, host: MusicalContextHost) {
  const shownWithoutReload = await loadedOnce(page);
  const context: MusicalContext = {
    bpm: 96, key: { tonic: 'A', mode: 'minor' }, chords: ['A:min', 'F:maj', 'C:maj', 'G:maj'], genre: 'lo-fi',
  };
  expect(await stored(page), 'the new project has another tempo, so the change is seen').not.toMatchObject({ bpm: context.bpm });

  await host.setContext(context);
  const { chords, ...rest } = context;
  await expect.poll(() => shown(page), 'the page shows the tempo, the key and the genre').toEqual(rest);
  // One chord a bar fills that bar's four beats. A minor chord is written 'A:min' or 'Am' by the host that made it.
  const beats = await grid(page);
  expect(beats, 'four bars of four beats').toHaveLength(16);
  expect(beats.map(beat => beat.replace(/^([A-G][#b]?):?(maj|min|m)?$/, (_, root, quality) => `${root}:${quality === 'min' || quality === 'm' ? 'min' : 'maj'}`)),
    'the grid shows the progression, one chord a bar').toEqual(chords.flatMap(chord => [chord, chord, chord, chord]));
  expect(await stored(page), 'and the document holds it').toEqual(rest);

  // With a track in the scene the key and chords are locked: the shuffle says so and nothing changes.
  await host.addTrack('Lead');
  await expect(page.getByTestId('sdk-track-row-wrapper'), 'the track is a row').toHaveCount(1);
  const shuffle = page.getByTestId('key-shuffle-button').first();
  await expect(shuffle, 'the shuffle says the key is locked').toHaveAttribute('title', 'Remove all tracks to unlock');
  // A track made from outside opens its own panel, and only one is open at a time: the section is opened again.
  const section = page.getByTestId('accordion-header-chords').first();
  if (await section.getAttribute('aria-expanded') !== 'true') await section.click();
  await shuffle.click();
  await expect(toast(page, 'Key & Chords Locked'), 'and says why when pressed').toBeVisible();
  expect(await shown(page), 'nothing changed on the page').toEqual(rest);
  expect(await stored(page), 'nor in the document').toEqual(rest);
  expect(await grid(page), 'nor in the grid').toEqual(beats);
  await shownWithoutReload();
}
