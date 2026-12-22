import { expect, type Page } from '@playwright/test';
import { loadedOnce, project } from './studio-page';

/** The seams of a contract description: the one step that needs an account, and the store's answer to its prompt. */
export interface ContractHost {
  /**
   * Put a generator that answers `reply` in place of the contract generator, at the host's own seam. Returns a
   * reader of the scene ids it has been asked about since.
   */
  stubContractGenerator(reply: object): Promise<() => Promise<unknown[]>>;
  /** From now on the store refuses to save a contract's prompt, with this message. */
  refuseContractPrompt(error: string): Promise<void>;
}

/** How one host adds a scene, makes one active and sets the tempo from outside the page's own controls. */
export interface SceneHost extends ContractHost {
  createScene(name: string): Promise<string>;
  activate(id: string): Promise<void>;
  setTempo(bpm: number): Promise<void>;
  /** Desktop announces an agent's edit with a toast and opens the Scenes section. Web's page API has no announcer. */
  announces: boolean;
}

const scenes = (page: Page) => page.locator('[data-testid$="-scene"][data-scene-id]');
const scene = (page: Page, id: string) => page.locator(`[data-testid$="-scene"][data-scene-id="${id}"]`).first();
const activeOnScreen = (page: Page) => page.locator('[data-testid$="-scene"][data-active="true"]').first().getAttribute('data-scene-id');
/** A toast is a heading with its message in the paragraph after it. */
const toast = (page: Page, title: string) => page.locator('h4', { hasText: new RegExp(`^${title}$`, 'i') });

/** Every scene's contract in the document: what one description writes. */
const contracts = async (page: Page) => Object.fromEntries((await project(page)).scenes.map(scene => [scene.id, {
  key: scene.chord_progression?.key ?? null,
  chords: scene.chord_progression?.chords ?? [],
  genre: scene.genre ?? null,
  prompt: scene.contract_prompt ?? null,
}]));

/** What the stubbed generator answers for 'dark slow techno' at this tempo. */
const techno = (bpm: number) => ({
  success: true,
  parameters: { bpm, key: { tonic: 'D', mode: 'minor' }, style: 'techno', genre: 'techno' },
  chords: ['D:min', 'A#:maj', 'F:maj', 'C:maj'].flatMap(chord => [chord, chord, chord, chord]),
  genre: 'techno',
  effectiveBars: 4,
  effectiveTimeSignature: '4/4',
});

/** The musician's own Add Scene with the deck stopped. Returns the new scene's id once its Contract input has the focus. */
async function addSceneStopped(page: Page): Promise<string> {
  const before = (await project(page)).scenes.map(({ id }) => id);
  const header = page.getByTestId('accordion-header-scenes').first();
  if (await header.getAttribute('aria-expanded') === 'false') await header.click();
  await page.getByRole('button', { name: 'Add Scene' }).first().click();
  await expect(scenes(page), 'Add Scene adds one scene').toHaveCount(before.length + 1);
  await expect.poll(async () => (await project(page)).scenes.length, 'the document has it too').toBe(before.length + 1);
  const added = (await project(page)).scenes.map(({ id }) => id).find(id => !before.includes(id))!;
  await expect.poll(() => activeOnScreen(page), 'Add Scene, stopped: the new scene is the active one on the page').toBe(added);
  await expect.poll(async () => (await project(page)).active_scene_id, 'and in the document').toBe(added);
  await expect(page.getByTestId('accordion-header-chords').first(), 'the Contract section is open').toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByTestId('contract-description-input').first(), 'and its input has the focus').toBeFocused();
  return added;
}

/** Start from a new project with one scene. */
export async function exerciseOrchestration(page: Page, host: SceneHost) {
  const shownWithoutReload = await loadedOnce(page);
  const first = (await project(page)).active_scene_id;
  await expect(scenes(page)).toHaveCount(1);
  expect(await activeOnScreen(page)).toBe(first);

  // A scene made from outside is listed.
  const verse = await host.createScene('Verse');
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
  // The rule for both hosts (Mac A, 2026-12-22): creating a scene does not change the active scene; the caller activates.
  expect((await project(page)).active_scene_id, 'a created scene does not become the active scene by itself').toBe(first);
  expect(await activeOnScreen(page), 'the page still shows the first scene active').toBe(first);

  // Making a scene active moves the document and the page together: to the new scene, back, and to it again.
  for (const [id, name] of [[verse, 'the new scene'], [first, 'the first scene'], [verse, 'the new scene again']]) {
    await host.activate(id);
    await expect.poll(() => activeOnScreen(page), `the page follows to ${name}`).toBe(id);
    expect((await project(page)).active_scene_id, `the document follows to ${name}`).toBe(id);
  }

  // A tempo set from outside is announced once, with the value.
  await host.setTempo(128);
  await expect(page.getByTestId('bpm-display').first()).toHaveAttribute('data-bpm', '128');
  if (host.announces) await expect(toast(page, 'Tempo').locator('xpath=following-sibling::p')).toHaveText('128 BPM');

  // The musician's own Add Scene with the deck stopped: the scene is listed, never announced, and it becomes the
  // active one, with the Contract section open on it (its input describes the active scene).
  const announced = await toast(page, 'Scene created').count();
  const added = await addSceneStopped(page);
  expect(await toast(page, 'Scene created').count(), 'the musician\u2019s own scene is not announced').toBe(announced);

  // The contract belongs to the new scene, and it is written whole: a description typed into the focused input,
  // straight after the switch, is asked for that scene and no other, and its key, chords, genre and prompt all
  // arrive on that scene, while no other scene's contract changes.
  const untouched = await contracts(page);
  const asked = await host.stubContractGenerator(techno(128));
  await page.keyboard.type('dark slow techno');
  await page.keyboard.press('Enter');
  await expect.poll(async () => {
    const { key, genre, prompt } = (await contracts(page))[added];
    return { key, genre, prompt };
  }, 'the description is written to the new scene, whole').toEqual({ key: { tonic: 'D', mode: 'minor' }, genre: 'techno', prompt: 'dark slow techno' });
  expect(await asked(), 'the generator was asked about the new scene, once').toEqual([added]);
  const after = await contracts(page);
  expect({ ...after, [added]: untouched[added] }, 'no other scene\u2019s contract changed').toEqual(untouched);
  await expect(toast(page, 'Contract Not Saved')).toHaveCount(0);
  await shownWithoutReload();
}

/**
 * A contract is written whole or not at all. Start from a new project with one scene, the deck stopped. The store
 * refuses the description's prompt after it has taken the key, chords and genre: the scene is left as it was, with
 * no part of the contract, and the artist is told once.
 */
export async function exerciseRefusedContract(page: Page, host: ContractHost) {
  const added = await addSceneStopped(page);
  const before = await contracts(page);
  const asked = await host.stubContractGenerator(techno((await project(page)).tempo));
  await host.refuseContractPrompt('The store refused the description.');
  await page.keyboard.type('dark slow techno');
  await page.keyboard.press('Enter');
  await expect(toast(page, 'Contract Not Saved'), 'the artist is told').toBeVisible();
  await expect(toast(page, 'Contract Not Saved').locator('xpath=following-sibling::p')).toContainText('the scene is as it was');
  expect(await asked(), 'the generator was asked about the new scene').toEqual([added]);
  expect(await contracts(page), 'no scene holds any part of the refused contract').toEqual(before);
  await expect(toast(page, 'Contract Not Saved'), 'told once').toHaveCount(1);
  await expect(toast(page, 'Contract Generated')).toHaveCount(0);
}
