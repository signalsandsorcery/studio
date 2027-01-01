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
  genre: scene.genre || null,
  prompt: scene.contract_prompt || null,
}]));

/** The history, through the page API: one step back or forward, and whether there is one. */
type History = { electronAPI: { undo: Record<'undo' | 'redo', () => Promise<{ ok: boolean; label?: string }>> } };
/** One step through the host's Undo door: whether it moved, and what the host calls the step. */
const step = (page: Page, action: 'undo' | 'redo') => page.evaluate(async action => {
  const { ok, label } = await (window as unknown as History).electronAPI.undo[action]();
  return { ok, label };
}, action);

type Tempo = { electronAPI: { deck: { setGlobalBPM(bpm: number): Promise<unknown> } } };

/** Everything one description may write: the scenes' contracts with their length and meter, and the project's tempo. */
const written = async (page: Page) => {
  const { tempo, scenes } = await project(page);
  const contract = await contracts(page);
  return { tempo, scenes: Object.fromEntries(scenes.map(scene => [scene.id, {
    ...contract[scene.id], bars: scene.length_bars, meter: scene.time_signature ?? '4/4',
  }])) };
};

/** What the stubbed generator answers for 'dark slow techno' at this tempo. */
const techno = (bpm: number) => ({
  success: true,
  parameters: { bpm, key: { tonic: 'D', mode: 'minor' }, style: 'techno', genre: 'techno' },
  chords: ['D:min', 'A#:maj', 'F:maj', 'C:maj'].flatMap(chord => [chord, chord, chord, chord]),
  genre: 'techno',
  effectiveBars: 4,
  effectiveTimeSignature: '4/4',
});

/** What the stubbed generator answers for a description that also sets the length and the meter: eight bars of 3/4. */
const waltz = (bpm: number) => ({
  success: true,
  parameters: {
    bpm, key: { tonic: 'D', mode: 'minor' }, style: 'waltz', genre: 'waltz',
    extracted: { key: 'D minor', progression: null, bpm: String(bpm), genre: 'waltz' },
  },
  chords: ['D:min', 'A#:maj', 'F:maj', 'C:maj', 'D:min', 'A#:maj', 'F:maj', 'A:maj'].flatMap(chord => [chord, chord, chord]),
  genre: 'waltz',
  effectiveBars: 8,
  effectiveTimeSignature: '3/4',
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
  await expect(page.getByTestId('accordion-header-chords').first(), 'the Chords section is open').toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByTestId('contract-description-input').first(), 'and its input has the focus').toBeFocused();
  return added;
}

/** Start from a new project with one scene. */
export async function exerciseOrchestration(page: Page, host: SceneHost) {
  const shownWithoutReload = await loadedOnce(page);
  const first = (await project(page)).active_scene_id;
  await expect(scenes(page)).toHaveCount(1);
  expect(await activeOnScreen(page)).toBe(first);

  // A tempo set from outside is announced once, with the value. The song has one scene still: more hold its tempo.
  await host.setTempo(128);
  await expect(page.getByTestId('bpm-display').first()).toHaveAttribute('data-bpm', '128');
  if (host.announces) await expect(toast(page, 'Tempo').locator('xpath=following-sibling::p')).toHaveText('128 BPM');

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

  // The musician's own Add Scene with the deck stopped: the scene is listed, never announced, and it becomes the
  // active one, with the Chords section open on it (its input describes the active scene).
  const added = await addSceneStopped(page);
  // The notice of the agent's scene may still be there, or go in the meantime.
  const announced = await toast(page, 'Scene created').locator('xpath=following-sibling::p').allTextContents();
  expect(announced.filter(name => name !== 'Verse'), 'the musician\u2019s own scene is not announced').toEqual([]);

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
  await expect(toast(page, 'Chords Not Saved')).toHaveCount(0);
  await shownWithoutReload();
}

/**
 * A contract is written whole or not at all. Start from a new project with one scene, the deck stopped. The store
 * refuses the description's prompt after it has taken the key, chords and genre: the scene is left as it was, with
 * no part of the contract, and the artist is told once.
 */
export async function exerciseRefusedContract(page: Page, host: ContractHost, describes: 'chords' | 'length and meter too' = 'chords') {
  const added = await addSceneStopped(page);
  const before = await written(page);
  const { tempo } = before;
  // With 'length and meter too' the description also asks for eight bars of 3/4: two more saves before the refusal,
  // and they are taken back with the rest.
  const asked = await host.stubContractGenerator(describes === 'chords' ? techno(tempo) : waltz(tempo));
  await host.refuseContractPrompt('The store refused the description.');
  await page.keyboard.type('dark slow techno');
  await page.keyboard.press('Enter');
  await expect(toast(page, 'Chords Not Saved'), 'the artist is told').toBeVisible();
  await expect(toast(page, 'Chords Not Saved').locator('xpath=following-sibling::p')).toContainText('the scene is as it was');
  expect(await asked(), 'the generator was asked about the new scene').toEqual([added]);
  await expect.poll(() => written(page), 'no scene holds any part of the refused contract').toEqual(before);
  await expect(toast(page, 'Chords Not Saved'), 'told once').toHaveCount(1);
  await expect(toast(page, 'Chords Generated')).toHaveCount(0);
}

/**
 * One action by the musician is one Undo (D-1013). Start from a new project with one scene and no tracks, the deck
 * stopped. One description sets the scene's length, its meter, the project's tempo, the key with its chords and
 * genre, and the prompt: several saves. One Undo takes all of it back and one Redo returns all of it.
 */
export async function exerciseContractOneUndo(page: Page, host: ContractHost) {
  const before = await written(page);
  const [id] = Object.keys(before.scenes);
  expect(Object.keys(before.scenes), 'one scene').toHaveLength(1);
  expect(before.scenes[id], 'of four bars in 4/4').toMatchObject({ bars: 4, meter: '4/4' });
  const tempo = before.tempo + 7;
  const asked = await host.stubContractGenerator(waltz(tempo));
  const description = page.getByTestId('contract-description-input');
  await expect(description).toBeEnabled();
  await description.fill('a slow dark waltz, eight bars');
  await description.press('Enter');
  await expect(toast(page, 'Chords Generated'), 'the description is written').toBeVisible();
  await expect(toast(page, 'Chords Generated').locator('xpath=following-sibling::p'), 'one notice says all that was set')
    .toContainText(`at ${tempo} BPM, 8 bars in 3/4`);
  for (const part of ['Tempo Updated', 'Bars Updated', 'Time Signature Updated']) await expect(toast(page, part), 'and no other one').toHaveCount(0);
  expect(await asked(), 'the generator was asked once, about this scene').toEqual([id]);
  const after = await written(page);
  expect(after.tempo, 'the tempo').toBe(tempo);
  expect(after.scenes[id], 'the scene\u2019s whole contract, with the length and meter of the description').toMatchObject({
    key: { tonic: 'D', mode: 'minor' }, genre: 'waltz', prompt: 'a slow dark waltz, eight bars', bars: 8, meter: '3/4',
  });
  expect(after.scenes[id].chords, 'and its chords').not.toEqual(before.scenes[id].chords);

  expect(await step(page, 'undo'), 'one Undo, called by what the musician did').toEqual({ ok: true, label: 'Describe scene' });
  await expect.poll(() => written(page), 'one Undo restores the key, chords, genre, prompt, length, meter and tempo').toEqual(before);
  expect(await step(page, 'redo'), 'one Redo, called the same').toEqual({ ok: true, label: 'Describe scene' });
  await expect.poll(() => written(page), 'one Redo returns all of it').toEqual(after);
  await expect(toast(page, 'Chords Not Saved')).toHaveCount(0);
}

/**
 * All scenes share one tempo: the second scene holds it, whatever its description asks for, and it is free again when
 * one scene is left. Start from a new project with one scene and no tracks, the deck stopped.
 */
export async function exerciseTempoLock(page: Page, host: ContractHost) {
  const tempo = page.getByTestId('bpm-display').first();
  const edit = tempo.getByTitle('Click to edit BPM');
  // On Web one section is open at a time.
  const unfold = async (section: string) => {
    const header = page.getByTestId(`accordion-header-${section}`).first();
    if (await header.getAttribute('aria-expanded') === 'false') await header.click();
  };
  const describe = async (words: string) => {
    const description = page.getByTestId('contract-description-input');
    await expect(description).toBeEnabled();
    await description.fill(words);
    await description.press('Enter');
    await expect.poll(async () => (await project(page)).scenes.map(scene => scene.contract_prompt), 'the description is written').toContain(words);
  };
  const is = async (bpm: number) => {
    await expect(tempo).toHaveAttribute('data-bpm', String(bpm));
    expect((await project(page)).tempo, 'the song\u2019s tempo').toBe(bpm);
  };
  await host.stubContractGenerator(techno(90));
  await describe('slow techno at 90');
  await is(90);
  await expect(edit, 'one scene leaves it free').toBeVisible();

  await addSceneStopped(page);
  await host.stubContractGenerator(techno(174));
  await describe('drum and bass at 174');
  await expect(toast(page, 'BPM Locked').locator('xpath=following-sibling::p').first(), 'the artist is told').toContainText('keeping 90 BPM');
  await is(90);
  await expect(edit).toHaveCount(0);
  await expect(tempo.getByRole('button')).toHaveAttribute('title', /^BPM is locked with 2 scenes/);
  const refused = await page.evaluate(() => (window as unknown as Tempo).electronAPI.deck.setGlobalBPM(174));
  expect(refused, 'nor does the page set it another way').toMatchObject({ success: false, bpmLocked: true });
  await is(90);

  await unfold('scenes');
  await page.locator('[data-testid$="-delete-btn"]:visible').first().click();
  await page.getByTestId('scene-delete-confirm-confirm').click();
  await expect(scenes(page)).toHaveCount(1);
  await unfold('chords');
  await edit.click();
  await tempo.getByLabel('Tempo in BPM').fill('108');
  await tempo.getByLabel('Tempo in BPM').press('Enter');
  await expect(tempo, 'one scene is left: the tempo is free again').toHaveAttribute('data-bpm', '108');
  await expect.poll(async () => (await project(page)).tempo).toBe(108);
}
