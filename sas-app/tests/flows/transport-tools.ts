import { expect, type Page } from '@playwright/test';
import { project } from './studio-page';

/** How one host sets the tempo and starts and stops playback of the active scene. */
export interface TransportHost {
  /** A track in the active scene, so there is something to play. */
  addTrack(name: string): Promise<void>;
  setTempo(bpm: number): Promise<void>;
  play(): Promise<void>;
  stop(): Promise<void>;
  /** What the engine itself says, not the page. */
  playing(): Promise<boolean>;
  /** Bring the page up to date with an edit: nothing on Desktop, a reload on Web. */
  shows(): Promise<void>;
}

/** Start from a new project with one empty scene at 120 BPM. */
export async function exerciseTransportTools(page: Page, host: TransportHost) {
  const tempo = page.getByTestId('bpm-display').first();
  const playButton = page.getByTestId('deck-play-button').first();
  const activeScene = page.locator('[data-testid$="-scene"][data-active="true"]').first();
  await expect(tempo, 'a new project').toHaveAttribute('data-bpm', '120');

  for (const bpm of [123, 96]) {
    await host.setTempo(bpm);
    await host.shows();
    await expect(tempo, `the display follows the tempo to ${bpm}`).toHaveAttribute('data-bpm', String(bpm));
    expect((await project(page)).tempo, `the document's tempo is ${bpm}`).toBe(bpm);
  }

  await host.addTrack('Lead');
  await host.shows();
  await expect(playButton, 'stopped before Play').toHaveAttribute('title', 'Play');
  expect(await host.playing(), 'the engine is stopped before Play').toBe(false);
  await host.play();
  await expect.poll(() => host.playing(), 'the engine plays').toBe(true);
  await expect(playButton, 'the button offers Stop while it plays').toHaveAttribute('title', 'Stop');
  await expect(activeScene, 'the active scene is marked playing').toHaveAttribute('data-playing', 'true');
  expect((await project(page)).tempo, 'playing does not change the tempo').toBe(96);
  await host.stop();
  await expect.poll(() => host.playing(), 'the engine stops').toBe(false);
  await expect(playButton, 'the button offers Play again').toHaveAttribute('title', 'Play');
  await expect(activeScene, 'the active scene is no longer marked playing').toHaveAttribute('data-playing', 'false');
  // Stop is safe to repeat.
  await host.stop();
  await expect(playButton, 'still stopped').toHaveAttribute('title', 'Play');
}

/**
 * Add Scene while the deck plays: the scene is listed, and what is heard does not change (the playing scene stays the
 * active one and the Contract section stays as it was). Start from a new project with one empty scene.
 */
export async function exerciseAddSceneWhilePlaying(page: Page, host: TransportHost) {
  const scenes = page.locator('[data-testid$="-scene"][data-scene-id]');
  const activeScene = page.locator('[data-testid$="-scene"][data-active="true"]').first();
  const contract = page.getByTestId('accordion-header-chords').first();
  await host.addTrack('Lead');
  await host.shows();
  const first = (await project(page)).active_scene_id;
  const header = page.getByTestId('accordion-header-scenes').first();
  if (await header.getAttribute('aria-expanded') === 'false') await header.click();
  await host.play();
  await expect.poll(() => host.playing(), 'the engine plays').toBe(true);
  await expect(activeScene, 'the first scene plays').toHaveAttribute('data-playing', 'true');
  const contractOpen = await contract.getAttribute('aria-expanded');

  await page.getByRole('button', { name: 'Add Scene' }).first().click();
  await expect(scenes, 'the new scene is listed').toHaveCount(2);
  await expect.poll(async () => (await project(page)).scenes.length, 'the document has it too').toBe(2);
  // Nothing may follow the click, so there is nothing to wait for: watch the active mark for a moment instead.
  const moved = await page.waitForFunction(first => document
    .querySelector('[data-testid$="-scene"][data-active="true"]')?.getAttribute('data-scene-id') !== first, first, { timeout: 1500 })
    .then(() => true, () => false);
  expect(moved, 'Add Scene, playing: the active scene does not move').toBe(false);
  expect(await host.playing(), 'the engine still plays').toBe(true);
  await expect(activeScene, 'the first scene is still the one marked playing').toHaveAttribute('data-scene-id', first);
  await expect(activeScene).toHaveAttribute('data-playing', 'true');
  expect((await project(page)).active_scene_id, 'the document\u2019s active scene is the playing one').toBe(first);
  expect(await contract.getAttribute('aria-expanded'), 'the Contract section is as it was').toBe(contractOpen);
  await host.stop();
  await expect.poll(() => host.playing(), 'the engine stops').toBe(false);
}
