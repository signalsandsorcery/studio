/** A song made on a phone, with a finger: real touches on a page that is a phone's, not a narrow window under a mouse. */
import { devices, type Locator, type Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { project, SYNTH } from '../flows/studio-page';
import { model, signedIn } from './helpers/described-scene';
import { cloudProjects, makeTransition, songSent } from './helpers/pretended-services';
import { listenAtSpeakers, loudest } from './helpers/speakers';
import { assertMobileBounds, launchStudio } from './helpers/studio-harness';

const PIXEL = devices['Pixel 7'];
type Lab = { electronAPI: { pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[]): Promise<T> } } };

/** Nothing is wider than the screen. A message that goes slides out over the edge, so this waits for what moves. */
const fits = (page: Page): Promise<void> => expect(() => assertMobileBounds(page, { maxWidth: page.viewportSize()!.width })).toPass({ timeout: 5000 });
const stage = async (page: Page, name: 'scenes' | 'chords' | 'drums' | 'synths'): Promise<void> => {
  const tab = page.getByTestId(`mobile-stage-tab-${name}`);
  await tab.tap();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  await fits(page);
};
const describeScene = async (page: Page): Promise<void> => {
  await stage(page, 'chords');
  await page.getByTestId('contract-description-input').fill('a dark bossa in B flat minor');
  await page.getByTestId('contract-description-submit').tap();
  await expect(page.getByTestId('musical-context')).toContainText('Bb minor', { timeout: 20_000 });
};
/** Adds a part with the big button of an empty panel, and opens the card it is folded into once it is made. */
const addPart = async (page: Page, panel: 'drums' | 'synths', words: string): Promise<Locator> => {
  await stage(page, panel);
  await page.getByTestId(`mobile-empty-add-${panel.slice(0, -1)}-button`).tap();
  const track = page.getByTestId(`accordion-section-${panel}`).getByTestId('sdk-track-row-wrapper').last();
  await track.getByTestId('sdk-prompt-input').fill(words);
  await track.getByTestId('sdk-generate-button').tap();
  await expect(track.getByTestId('sdk-track-row')).toHaveAttribute('data-mobile-card', 'compact', { timeout: 20_000 });
  await track.getByTestId('sdk-mobile-expand-track').tap();
  await expect(track.getByTestId('sdk-track-row')).toHaveAttribute('data-mobile-card', 'focused');
  await fits(page);
  return track;
};
const pitches = (page: Page): Promise<number[]> => page.evaluate(async (plugin) => {
  const { pluginHost } = (window as unknown as Lab).electronAPI;
  const [first] = await pluginHost.invoke<{ id: string }[]>(plugin, 'getPluginTracks', []);
  type Notes = { notes?: { pitch: number }[] };
  const read = await pluginHost.invoke<Notes & { clips?: Notes[] }>(plugin, 'readMidiNotes', [first!.id]);
  return (read.notes ?? read.clips?.[0]?.notes ?? []).map(({ pitch }) => pitch);
}, SYNTH);

test('phone-journey: on 412 by 915 a scene is described, its parts are made, mixed and heard, and are there after a reload @web @mobile', async ({ browser, webLabUrl }) => {
  test.setTimeout(240_000);
  const context = await browser.newContext({ ...PIXEL, serviceWorkers: 'block' });
  const page = await context.newPage();
  try {
    await listenAtSpeakers(page);
    await signedIn(page);
    await cloudProjects(page);
    await model(page);
    const errors = await launchStudio(page, { url: webLabUrl, viewport: PIXEL.viewport, e2eTestMode: true });
    await describeScene(page);
    for (const bars of [2, 16, 4]) {
      await page.getByTestId(`scene-bars-option-${bars}`).tap();
      await expect(page.getByTestId(/^chord-bar-\d+$/)).toHaveCount(bars, { timeout: 20_000 });
      await expect.poll(async () => (await project(page)).scenes[0]!.length_bars).toBe(bars);
    }
    for (const wanted of ['6/8', '4/4']) {
      await page.getByTestId('scene-timesig-select').selectOption(wanted);
      await expect.poll(async () => (await project(page)).scenes[0]!.time_signature ?? '4/4', { timeout: 20_000 }).toBe(wanted);
    }
    const beat = page.getByTestId('chord-beat-1-2');
    await expect(beat).toBeVisible({ timeout: 20_000 });
    const was = (await beat.innerText()).trim();
    await beat.tap();
    const options = page.getByTestId('chord-picker-1').locator('[data-testid^="chord-option-"]');
    const picked = (await options.allInnerTexts()).map((one) => one.trim()).find((one) => one[0] !== was[0])!;
    await fits(page);
    await page.getByTestId(`chord-option-${picked}`).tap();
    await expect(beat).toHaveText(picked);

    const synth = await addPart(page, 'synths', 'a low line');
    const written = await pitches(page);
    expect(written.length).toBeGreaterThan(0);
    await synth.getByTestId('sdk-octave-up-button').tap();
    await expect.poll(() => pitches(page), { message: 'an octave up' }).toEqual(written.map((pitch) => pitch + 12));
    await synth.getByTestId('sdk-octave-down-button').tap();
    await expect.poll(() => pitches(page), { message: 'and back' }).toEqual(written);

    await page.getByTestId('deck-play-button').tap();
    await expect.poll(async () => Math.max(...await loudest(page, 400)), { message: 'it is heard', timeout: 20_000 }).toBeGreaterThan(-40);
    const pan = synth.getByRole('slider', { name: /^Pan of/i });
    await pan.fill('-1');
    await expect.poll(async () => { const [left, right] = await loudest(page, 400); return left! - right!; }, { message: 'panned to the left', timeout: 10_000 }).toBeGreaterThan(20);
    await synth.getByTestId('sdk-mobile-pan-readout').tap();
    await expect.poll(async () => { const [left, right] = await loudest(page, 400); return Math.abs(left! - right!); }, { message: 'a tap on the number brings it back', timeout: 10_000 }).toBeLessThan(3);
    await synth.getByTestId('sdk-mute-button').tap();
    await expect.poll(async () => Math.max(...await loudest(page, 400)), { message: 'muted', timeout: 10_000 }).toBeLessThan(-60);
    await synth.getByTestId('sdk-mute-button').tap();
    await expect.poll(async () => Math.max(...await loudest(page, 400)), { message: 'and heard again', timeout: 10_000 }).toBeGreaterThan(-40);
    await page.getByTestId('deck-play-button').tap();

    // Another sound for it, which becomes a favourite.
    await synth.getByTestId('sdk-plugin-button').tap();
    await synth.getByTestId('sdk-drawer-tab-history').tap();
    await synth.getByTestId('sdk-drawer-similar-button').tap();
    await expect(synth.getByTestId('sdk-history-entry')).toHaveCount(2, { timeout: 10_000 });
    await synth.getByTestId('sdk-history-favorite').first().tap();
    await expect(synth.getByTestId('sdk-global-favorite-apply')).toHaveCount(1);
    // The drawer's tabs go on past the edge: the last ones are reached by pulling the row.
    const last = synth.locator('[data-testid^="sdk-drawer-tab-"]').last();
    await last.tap();
    await expect(last).toBeInViewport({ ratio: 0.95 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(PIXEL.viewport.width);

    const drums = await addPart(page, 'drums', 'a kick');
    await drums.getByTestId('sdk-solo-button').tap();
    await expect(drums.getByTestId('sdk-solo-button')).toHaveAttribute('aria-pressed', 'true');
    await drums.getByTestId('sdk-solo-button').tap();

    // An effect on the master.
    await page.getByTestId('master-fx-toggle').tap();
    await page.getByTestId(/^master-fx-pick-/).filter({ hasText: '3-Band EQ' }).tap();
    await expect(page.getByTestId('master-fx-chip-0')).toBeVisible();
    await fits(page);
    await page.getByTestId('master-fx-toggle').tap();

    await page.reload();
    await stage(page, 'chords');
    await expect(beat).toHaveText(picked, { timeout: 20_000 });
    await stage(page, 'synths');
    await expect(page.getByTestId('accordion-section-synths').getByTestId('sdk-track-row-wrapper')).toHaveCount(1);
    expect(await pitches(page)).toEqual(written);
    await page.getByTestId('master-fx-toggle').tap();
    await expect(page.getByTestId('master-fx-chip-0')).toContainText('3-Band EQ');
    await errors.assertClean();
  } finally {
    await context.close();
  }
});

test('phone-journey: on 360 by 800 the song gets a name and a second scene, all four kinds of transition, and goes to the music site and off it again @web @mobile', async ({ browser, webLabUrl }) => {
  test.setTimeout(300_000);
  const viewport = { width: 360, height: 800 };
  const context = await browser.newContext({ ...PIXEL, viewport, serviceWorkers: 'block' });
  const page = await context.newPage();
  const ID = 'abcdefghij012345';
  const kinds = ['drum-fill', 'riser', 'filter-sweep', 'breakdown'];
  const asked: string[] = [];
  const songs: string[] = [];
  let takenDown = 0;
  try {
    await signedIn(page);
    const cloud = await cloudProjects(page);
    await model(page);
    await page.route(/\/v1\/lyria\/transitions$/, async (route) => { asked.push((await makeTransition(route)).request.type); });
    await page.route(/\/v1\/songs/, async (route) => {
      if (route.request().method() === 'DELETE') { takenDown += 1; return route.fulfill({ status: 204 }); }
      if (route.request().method() === 'PATCH') {
        const { sceneGlyphs } = route.request().postDataJSON() as { sceneGlyphs: object[] };
        return route.fulfill({ json: { id: ID, scenes: sceneGlyphs.map((glyph) => ({ glyph })) } });
      }
      if (route.request().method() !== 'POST') return route.fulfill({ json: { id: ID } });
      songs.push((await songSent(route)).headers['x-song-title']!);
      return route.fulfill({ status: 201, json: { id: ID, state: 'checking' } });
    });
    await launchStudio(page, { url: webLabUrl, viewport, e2eTestMode: true });
    await describeScene(page);
    await addPart(page, 'synths', 'slow keys');

    await stage(page, 'scenes');
    const scenes = page.getByTestId('vertical-scene-nav-scene');
    await page.getByTestId('vertical-scene-nav-duplicate-btn').first().tap();
    await expect(scenes).toHaveCount(2);
    await page.getByTestId('vertical-scene-nav-add-btn').tap();
    await expect(page.getByTestId('mobile-stage-count-scenes')).toHaveText('3');
    await expect(page.getByTestId('contract-description-input'), 'a new scene asks for its description').toBeInViewport();
    await stage(page, 'scenes');
    await scenes.last().getByTestId(/delete-btn/).tap();
    await page.getByTestId('scene-delete-confirm-confirm').tap();
    await expect(scenes).toHaveCount(2);
    if ((await scenes.last().getAttribute('data-active')) !== 'true') {
      await scenes.last().locator('span', { hasText: /bars/ }).first().tap();
      await expect(scenes.last()).toHaveAttribute('data-active', 'true');
    }
    const name = scenes.last().getByPlaceholder('Scene Name');
    await name.tap();
    await name.fill('The Return');
    await name.press('Enter');
    await expect.poll(async () => JSON.stringify(await project(page))).toContain('The Return');
    await fits(page);

    await page.getByTitle('Project options', { exact: true }).tap();
    await page.getByTestId('project-menu-rename').tap();
    await page.getByTestId('rename-project-name-input').fill('Night Bus');
    await fits(page);
    await page.getByTestId('rename-project-submit-button').tap();
    await expect(page.getByTestId('rename-project-modal')).toHaveCount(0);

    await page.getByTestId('mobile-footer-transitions-btn').tap();
    const place = page.getByTestId('transition-pair').first();
    await expect(place).toBeVisible({ timeout: 20_000 });
    for (const [at, kind] of kinds.entries()) {
      await place.getByTestId('transition-kind').selectOption(kind);
      await place.getByTestId('transition-make').tap();
      await expect(place.getByTestId('transition-made'), kind).toHaveCount(at + 1, { timeout: 60_000 });
      await fits(page);
    }
    expect(asked).toEqual(kinds);
    await place.getByTestId('transition-made').last().getByTestId('transition-listen').tap();
    await expect.poll(() => page.locator('audio').evaluate((audio: HTMLAudioElement) => audio.currentTime), { message: 'the preview runs' }).toBeGreaterThan(0.2);

    await page.getByTestId('arrangement-publish').first().tap();
    await expect(page.getByRole('heading', { name: 'Publish “Night Bus”' })).toBeVisible();
    await fits(page);
    await page.getByTestId('publish-start').tap();
    await expect(page.getByTestId('publish-done')).toBeVisible({ timeout: 120_000 });
    expect(songs).toEqual(['Night Bus']);
    await page.getByTestId('publish-update-glyphs').tap();
    await expect(page.getByTestId('publish-glyphs-state')).toContainText('shows the Glyphs of this project now');
    await fits(page);
    await page.getByTestId('publish-take-down').tap();
    await page.getByTestId('publish-take-down-yes').tap();
    await expect.poll(() => takenDown).toBe(1);
    await fits(page);
    expect(cloud.refused).toEqual([]);
  } finally {
    await context.close();
  }
});

test('phone-journey: on 360 by 800 an effect, a deleted part, Undo, the Glyph, About and another song are all within a finger\'s reach @web @mobile', async ({ browser, webLabUrl }) => {
  test.setTimeout(240_000);
  const viewport = { width: 360, height: 800 };
  const context = await browser.newContext({ ...PIXEL, viewport, serviceWorkers: 'block' });
  const page = await context.newPage();
  try {
    await signedIn(page);
    await cloudProjects(page);
    await model(page);
    const errors = await launchStudio(page, { url: webLabUrl, viewport, e2eTestMode: true });
    const first = (await project(page)).id;
    await describeScene(page);
    await addPart(page, 'synths', 'a low line');
    const section = page.getByTestId('accordion-section-synths');
    const parts = section.getByTestId('sdk-track-row-wrapper');

    const bus = section.getByTestId('panel-master-strip');
    await parts.first().getByTestId('sdk-mobile-done-button').tap();
    await bus.getByTestId('bus-mobile-toggle').tap();
    await bus.getByTestId('bus-fx-add-button').tap();
    await bus.getByTestId('bus-fx-pick-web-delay').tap();
    await bus.getByTestId('bus-fx-edit-0').tap();
    const editor = page.getByTestId('web-fx-editor');
    await editor.getByRole('combobox', { name: 'Length' }).selectOption({ label: '1/8 triplet' });
    await expect(editor.getByTestId('web-fx-time')).toHaveText(`${Math.round(60_000 / 97 / 3)} ms`);
    await fits(page);
    await editor.getByRole('button', { name: 'Close' }).tap();
    await expect(editor).toHaveCount(0);

    await parts.first().getByTestId('sdk-mobile-expand-track').tap();
    await parts.first().getByTestId('sdk-delete-button').tap();
    await fits(page);
    await page.getByTestId('track-delete-confirm-confirm').tap();
    await expect(parts).toHaveCount(0, { timeout: 20_000 });
    await page.getByTitle(/^Undo/).first().tap();
    await expect(parts).toHaveCount(1, { timeout: 20_000 });
    await page.getByTitle(/^Redo/).first().tap();
    await expect(parts).toHaveCount(0, { timeout: 20_000 });
    await page.getByTitle(/^Undo/).first().tap();
    await expect(parts).toHaveCount(1, { timeout: 20_000 });

    await page.getByTestId(/-glyph-dock-btn$/).first().tap();
    await expect(page.getByTestId(/-glyph-inspector-canvas$/)).toBeInViewport({ ratio: 0.95 });
    await fits(page);
    await page.getByTestId(/-glyph-inspector-close$/).tap();
    await expect(page.getByTestId(/-glyph-inspector-canvas$/)).toHaveCount(0);

    await page.getByRole('button', { name: 'Settings' }).first().tap();
    await page.getByRole('button', { name: /^About/ }).first().tap();
    await page.getByTestId('open-source-notices-toggle').tap();
    await expect(page.locator('[data-testid^="oss-notice-"]')).toHaveCount(10);
    await fits(page);
    const settings = page.getByRole('dialog', { name: 'Settings' });
    await settings.getByTestId('settings-done').tap();
    await expect(settings).toHaveCount(0);

    const menu = page.getByTitle('Project options', { exact: true });
    await menu.tap();
    await page.getByTestId('project-menu-new').tap();
    await page.getByTestId('new-project-name-input').fill('Another Song');
    await fits(page);
    await page.getByTestId('new-project-submit-button').tap();
    await expect.poll(async () => (await project(page)).id, { timeout: 20_000 }).not.toBe(first);
    await stage(page, 'synths');
    await expect(parts).toHaveCount(0);
    await menu.tap();
    await page.getByTestId('project-menu-open').tap();
    await fits(page);
    await page.getByText('E2E Test Project', { exact: true }).filter({ visible: true }).first().tap();
    await expect.poll(async () => (await project(page)).id, { timeout: 20_000 }).toBe(first);
    await stage(page, 'synths');
    await expect(parts).toHaveCount(1, { timeout: 20_000 });
    await errors.assertClean();
  } finally {
    await context.close();
  }
});
