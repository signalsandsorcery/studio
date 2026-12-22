import { expect, type Page } from '@playwright/test';
import { project } from './studio-page';

/** How one host adds a scene, makes one active and sets the tempo from outside the page's own controls. */
export interface SceneHost {
  createScene(name: string): Promise<string>;
  activate(id: string): Promise<void>;
  setTempo(bpm: number): Promise<void>;
  /** Bring the page up to date with the edit: nothing on Desktop, a reload on Web. */
  shows(): Promise<void>;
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

  // The musician's own Add Scene is listed and never announced.
  const announced = await toast(page, 'Scene created').count();
  const header = page.getByTestId('accordion-header-scenes').first();
  if (await header.getAttribute('aria-expanded') === 'false') await header.click();
  await page.getByRole('button', { name: 'Add Scene' }).first().click();
  await expect(scenes(page), 'Add Scene adds one scene').toHaveCount(3);
  await expect.poll(async () => (await project(page)).scenes.length, 'the document has it too').toBe(3);
  expect(await toast(page, 'Scene created').count(), 'the musician\u2019s own scene is not announced').toBe(announced);
}
