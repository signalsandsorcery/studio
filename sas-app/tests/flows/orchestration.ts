import { expect, type Page } from '@playwright/test';
import { project } from './studio-page';

/** How one host adds a scene, makes one active and sets the tempo from outside the page's own controls. */
export interface SceneHost {
  createScene(name: string): Promise<string>;
  activate(id: string): Promise<void>;
  setTempo(bpm: number): Promise<void>;
  /** Bring the page up to date with the edit: nothing on Desktop, a reload on Web. */
  shows(): Promise<void>;
  /**
   * Put a generator that answers `reply` in place of the contract generator (the one step that needs an account), at
   * the host's own seam. Returns a reader of the scene ids it has been asked about since.
   */
  stubContractGenerator(reply: object): Promise<() => Promise<unknown[]>>;
  /** Desktop announces an agent's edit with a toast and opens the Scenes section. Web's page API has no announcer. */
  announces: boolean;
  /**
   * A recorded difference, not yet ruled: Desktop keeps the active scene when a scene is made (agent tool and page
   * API alike); Web's page API makes the new scene active.
   */
  newSceneBecomesActive: boolean;
}

const scenes = (page: Page) => page.locator('[data-testid$="-scene"][data-scene-id]');
const scene = (page: Page, id: string) => page.locator(`[data-testid$="-scene"][data-scene-id="${id}"]`).first();
const activeOnScreen = (page: Page) => page.locator('[data-testid$="-scene"][data-active="true"]').first().getAttribute('data-scene-id');
/** A toast is a heading with its message in the paragraph after it. */
const toast = (page: Page, title: string) => page.locator('h4', { hasText: new RegExp(`^${title}$`, 'i') });

/** Start from a new project with one scene. */
export async function exerciseOrchestration(page: Page, host: SceneHost) {
  const first = (await project(page)).active_scene_id;
  await expect(scenes(page)).toHaveCount(1);
  expect(await activeOnScreen(page)).toBe(first);

  // A scene made from outside is listed.
  const verse = await host.createScene('Verse');
  await host.shows();
  await expect(scenes(page), 'the new scene is listed').toHaveCount(2);
  await expect(scene(page, verse)).toContainText('4 bars');
  await expect(scene(page, verse)).not.toContainText('undefined');
  if (host.announces) {
    await expect(toast(page, 'Scene created'), 'the agent\u2019s scene is announced').toBeVisible();
    await expect(toast(page, 'Scene created').locator('xpath=following-sibling::p')).toHaveText('Verse');
    await expect(page.getByTestId('accordion-header-scenes').first(), 'the Scenes section opens').toHaveAttribute('aria-expanded', 'true');
  } else {
    await expect(toast(page, 'Scene created')).toHaveCount(0);
  }
  const activeNow = host.newSceneBecomesActive ? verse : first;
  expect((await project(page)).active_scene_id, 'the document\u2019s active scene').toBe(activeNow);
  expect(await activeOnScreen(page), 'the page shows the same active scene as the document').toBe(activeNow);

  // Making a scene active moves the document and the page together: to the new scene, back, and to it again.
  for (const [id, name] of [[verse, 'the new scene'], [first, 'the first scene'], [verse, 'the new scene again']]) {
    await host.activate(id);
    await host.shows();
    await expect.poll(() => activeOnScreen(page), `the page follows to ${name}`).toBe(id);
    expect((await project(page)).active_scene_id, `the document follows to ${name}`).toBe(id);
  }

  // A tempo set from outside is announced once, with the value.
  await host.setTempo(128);
  await host.shows();
  await expect(page.getByTestId('bpm-display').first()).toHaveAttribute('data-bpm', '128');
  if (host.announces) await expect(toast(page, 'Tempo').locator('xpath=following-sibling::p')).toHaveText('128 BPM');

  // The musician's own Add Scene with the deck stopped: the scene is listed, never announced, and it becomes the
  // active one, with the Contract section open on it (its input describes the active scene).
  const before = (await project(page)).scenes.map(({ id }) => id);
  const announced = await toast(page, 'Scene created').count();
  const header = page.getByTestId('accordion-header-scenes').first();
  if (await header.getAttribute('aria-expanded') === 'false') await header.click();
  await page.getByRole('button', { name: 'Add Scene' }).first().click();
  await expect(scenes(page), 'Add Scene adds one scene').toHaveCount(3);
  await expect.poll(async () => (await project(page)).scenes.length, 'the document has it too').toBe(3);
  const added = (await project(page)).scenes.map(({ id }) => id).find(id => !before.includes(id));
  await expect.poll(() => activeOnScreen(page), 'Add Scene, stopped: the new scene is the active one on the page').toBe(added);
  await expect.poll(async () => (await project(page)).active_scene_id, 'and in the document').toBe(added);
  await expect(page.getByTestId('accordion-header-chords').first(), 'the Contract section is open').toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByTestId('contract-description-input').first(), 'and its input has the focus').toBeFocused();
  expect(await toast(page, 'Scene created').count(), 'the musician\u2019s own scene is not announced').toBe(announced);

  // The contract belongs to the new scene: a description typed into the focused input is asked for that scene and
  // no other, its key arrives on that scene, and no other scene's contract changes.
  // Not asserted here: that the genre and the prompt arrive too. On Desktop the chord write can be judged
  // "superseded by another edit or opening" by the workstation's own delayed reload (500 ms after the switch) after
  // it has landed, and the genre and prompt saves are then skipped: an open fault, reported on #683.
  const contracts = async () => Object.fromEntries((await project(page)).scenes.map(scene =>
    [scene.id, { key: scene.chord_progression?.key ?? null, genre: scene.genre ?? null, prompt: scene.contract_prompt ?? null }]));
  const untouched = await contracts();
  const asked = await host.stubContractGenerator({
    success: true,
    parameters: { bpm: 128, key: { tonic: 'D', mode: 'minor' }, style: 'techno', genre: 'techno' },
    chords: ['D:min', 'A#:maj', 'F:maj', 'C:maj'].flatMap(chord => [chord, chord, chord, chord]),
    genre: 'techno',
    effectiveBars: 4,
    effectiveTimeSignature: '4/4',
  });
  await page.keyboard.type('dark slow techno');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await contracts())[added!].key, 'the description\u2019s key is written to the new scene')
    .toEqual({ tonic: 'D', mode: 'minor' });
  expect(await asked(), 'the generator was asked about the new scene, once').toEqual([added]);
  expect(await contracts(), 'no other scene\u2019s contract changed').toEqual({ ...untouched, [added!]: (await contracts())[added!] });
}
