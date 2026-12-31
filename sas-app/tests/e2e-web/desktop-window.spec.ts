/** What a musician does in a desktop window with the page's own controls, and what the page then shows, plays and sends. COVERAGE-MATRIX.md has the rest. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { expectProjectTitle, projectCommand } from '../flows/project-menu';
import { openPanel, project } from '../flows/studio-page';
import { cloudProjects, makeTransition, songSent } from './helpers/pretended-services';
import { listenAtSpeakers, loudest } from './helpers/speakers';
import { NOTE_LENGTHS } from '../../src/shared/sasplay/panel-fx';
import { launchStudio } from './helpers/studio-harness';

const SIZES = [[1280, 800], [1440, 900]] as const;
const SYNTH = '@signalsandsorcery/synth-generator';
type Lab = { electronAPI: {
  pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[], scene?: string): Promise<T> };
  deck: { setGlobalBPM(bpm: number): Promise<unknown> };
  projectBinding: { getSceneFreezeStates(): Promise<{ states: Record<string, unknown> }> };
} };
const play = (page: Page) => page.getByTestId('deck-play-button').first();
const row = (page: Page, index: number) => page.getByTestId('vertical-scene-nav-scene').nth(index);
const choose = (page: Page, index: number): Promise<void> => row(page, index).click({ position: { x: 6, y: 15 } });

async function signedIn(page: Page): Promise<void> {
  await page.addInitScript(() => { Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async () => 'generated-session' }); });
  await page.route(/\/v1\/me$/, (route) => route.fulfill({ json: { id: 'tester', plan: 'free' } }));
}
/** The model: it describes a scene in B flat minor, as long and in the meter it was asked for, and gives any part the same notes. */
async function model(page: Page): Promise<void> {
  const chords = ['Bbm7', 'Ebm7', 'Gbmaj7', 'F7', 'Bbm7', 'Ebm7', 'Abm7', 'Db7'];
  let turn = -1;
  await page.route(/\/v1\/gemini\/chat\/completions$/, (route) => {
    const words = (route.request().postDataJSON() as { messages: { role: string; content: string }[] }).messages.filter(({ role }) => role === 'user').map(({ content }) => content).join(' ');
    turn += 1;
    const bars = Number(/(\d+)[ -]bars?\b/i.exec(words)?.[1] ?? 8);
    const timeSignature = /\b(\d{1,2}\/(?:4|8))\b/.exec(words)?.[1] ?? '4/4';
    const content = JSON.stringify({ genre: 'bossa', bpm: 97, bars, timeSignature, key: { tonic: 'Bb', mode: 'minor' }, chords: Array.from({ length: bars }, (_, bar) => chords[(bar + turn) % 8]),
      role: 'kick', notes: Array.from({ length: 32 }, (_, startBeat) => ({ pitch: 48, velocity: 115, startBeat, durationBeats: 0.9 })) });
    return route.fulfill({ json: { choices: [{ message: { content } }] } });
  });
}
async function describe(page: Page): Promise<void> {
  await page.getByTestId('contract-description-input').fill('a dark bossa in B flat minor');
  await page.getByTestId('contract-description-submit').click();
  await expect(page.getByTestId('accordion-section-chords')).toContainText('Bb minor', { timeout: 20_000 });
}
const addSynth = (page: Page, scene: string, pitch: number, bars: number): Promise<void> => page.evaluate(async ([plugin, scene, pitch, beats]) => {
  const { pluginHost } = (window as unknown as Lab).electronAPI;
  const { id } = await pluginHost.invoke<{ id: string }>(plugin, 'createTrack', [{ name: 'Low', meta: { presetId: 'bass-sub-sine' } }], scene);
  await pluginHost.invoke(plugin, 'writeMidiClip', [id, { notes: Array.from({ length: beats }, (_, startBeat) => ({ pitch, velocity: 115, startBeat, durationBeats: 0.9 })) }], scene);
}, [SYNTH, scene, pitch, bars * 4] as const);

/** The columns of a meter's bar that are lit: neither its dark ground nor the gaps between its lamps. */
async function litColumns(page: Page, side: 'left' | 'right'): Promise<number> {
  const picture = (await page.getByTestId(`master-meter-${side}`).screenshot()).toString('base64');
  return page.evaluate(async (png) => {
    const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
    const canvas = new OffscreenCanvas(image.width, image.height).getContext('2d')!;
    canvas.drawImage(image, 0, 0);
    const line = canvas.getImageData(0, image.height >> 1, image.width, 1).data;
    return Array.from({ length: image.width }, (_, x) => Math.max(line[4 * x]!, line[4 * x + 1]!)).filter((light) => light > 100).length;
  }, picture);
}

test('desktop-window: a description in flats, then the length and the meter by their buttons, are the scene\'s, also after a reload @web', async ({ page, webLabUrl }) => {
  test.setTimeout(120_000);
  await signedIn(page);
  await cloudProjects(page);
  await model(page);
  const errors = await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  for (const [width, height] of SIZES) {
    await page.setViewportSize({ width, height });
    await expect.poll(async () => { const box = (await play(page).boundingBox())!; return Math.abs(box.x + box.width / 2 - width / 2); }, { message: `Play is in the middle of ${width}` }).toBeLessThanOrEqual(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `nothing is wider than ${width}`).toBeLessThanOrEqual(0);
  }
  await describe(page);
  const panel = page.getByTestId('accordion-section-chords');
  for (const chord of ['Bb:min7', 'Eb:min7', 'Gb:maj7', 'Ab:min7', 'Db:7']) await expect(panel).toContainText(chord);

  for (const bars of [2, 4, 16, 8]) {
    await page.getByTestId(`scene-bars-option-${bars}`).click();
    await expect(page.getByTestId(`scene-bars-option-${bars}`)).toHaveAttribute('aria-pressed', 'true', { timeout: 20_000 });
    await expect(page.getByTestId(/^chord-bar-\d+$/)).toHaveCount(bars);
    await expect.poll(async () => (await project(page)).scenes[0]!.length_bars).toBe(bars);
  }
  const meter = page.getByTestId('scene-timesig-select');
  for (const wanted of ['3/4', '6/8', '4/4', '3/4']) {
    await meter.selectOption(wanted);
    await expect.poll(async () => (await project(page)).scenes[0]!.time_signature ?? '4/4', { timeout: 20_000 }).toBe(wanted);
    await expect(meter).toHaveValue(wanted, { timeout: 20_000 });
  }
  await page.reload();
  await expect(meter).toHaveValue('3/4', { timeout: 20_000 });
  await expect(page.getByTestId('scene-bars-option-8')).toHaveAttribute('aria-pressed', 'true');
  await expect(panel).toContainText('Bb minor');
  expect((await project(page)).tempo).toBe(97);

  // A scene with a track keeps its meter: its notes are written for it.
  await addSynth(page, (await project(page)).active_scene_id, 40, 8);
  await expect(meter).toBeDisabled();
  await errors.assertClean();
});

test('desktop-window: About names every open source part with its licence, and leads to its source @web', async ({ page, webLabUrl }) => {
  const errors = await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  const toggle = page.getByTestId('open-source-notices-toggle');
  await expect(async () => {
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('openSettings', { detail: { section: 'About' } })));
    await expect(toggle).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 20_000 });
  await toggle.click();
  const parts = page.locator('[data-testid^="oss-notice-"]');
  await expect(parts).toHaveCount(10);
  for (const text of await parts.allInnerTexts()) {
    expect(text).toMatch(/MIT|GPL-3\.0|Apache-2\.0|BSD-2-Clause/);
    expect(text).toMatch(/Copyright ©/);
  }
  for (const name of ['Simulacrum', 'Surge XT', 'Plaits', 'MSFA', 'Open303', 'sfizz', 'OB-Xf', 'Airwindows', 'CloudSeed', 'Signalsmith']) await expect(parts.filter({ hasText: name }).first()).toBeVisible();
  await page.context().route('https://github.com/**', (route) => route.fulfill({ contentType: 'text/html', body: 'the source' }));
  const opened = page.context().waitForEvent('page');
  await page.getByTestId('oss-notice-surge-xt-wasm').getByRole('button').first().click();
  await expect(await opened).toHaveURL(/^https:\/\/github\.com\/signalsandsorcery\/surge-wasm-headless/);
  await errors.assertClean();
});

test('desktop-window: the master meter is lit while it sounds, and the scene that waits says so until the bars of the first are over @web', async ({ page, webLabUrl }) => {
  test.setTimeout(120_000);
  await listenAtSpeakers(page);
  const errors = await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  await openPanel(page, 'scenes');
  await page.getByTestId('vertical-scene-nav-add-btn').click();
  await expect(page.getByTestId('vertical-scene-nav-scene')).toHaveCount(2);
  const [first, second] = (await project(page)).scenes.map(({ id }) => id) as [string, string];
  await page.evaluate(() => (window as unknown as Lab).electronAPI.deck.setGlobalBPM(120));
  await addSynth(page, first, 40, 4);
  await addSynth(page, second, 45, 4);
  await choose(page, 0);
  await expect(row(page, 0)).toHaveAttribute('data-queued', 'false');
  expect([await litColumns(page, 'left'), await litColumns(page, 'right')], 'dark before Play').toEqual([0, 0]);

  /** Every bar that is lit in the chords, in order, and which scene waits. */
  await page.evaluate(() => {
    const seen: string[] = [];
    Object.assign(window, { seen });
    const look = (): void => {
      const lit = [...document.querySelectorAll('[data-bar-playing="true"]')].map((bar) => bar.getAttribute('data-testid')!.replace('chord-bar-', ''));
      const text = lit.join('+');
      if (text && seen.at(-1) !== text) seen.push(text);
      requestAnimationFrame(look);
    };
    look();
  });
  await play(page).click();
  await expect.poll(async () => (await loudest(page, 300))[0], { message: 'it is heard', timeout: 20_000 }).toBeGreaterThan(-40);
  for (const [width, height] of SIZES) {
    await page.setViewportSize({ width, height });
    for (const side of ['left', 'right'] as const) await expect.poll(() => litColumns(page, side), { message: `${side} at ${width}`, timeout: 10_000 }).toBeGreaterThan(10);
  }
  // Two whole rounds: each bar in its turn, none left out and no fifth one.
  const bars = (): Promise<string[]> => page.evaluate(() => (window as unknown as { seen: string[] }).seen);
  await openPanel(page, 'chords');
  await expect.poll(async () => (await bars()).length, { timeout: 40_000 }).toBeGreaterThan(8);
  const seen = await bars();
  seen.forEach((bar, at) => { if (at) expect(Number(bar), `after bar ${Number(seen[at - 1]) + 1} of ${seen.join(' ')}`).toBe((Number(seen[at - 1]) + 1) % 4); });

  await openPanel(page, 'scenes');
  await choose(page, 1);
  await expect(row(page, 1).getByTestId('vertical-scene-nav-queued-label')).toBeVisible();
  await expect(page.getByTestId('vertical-scene-nav-queued-label')).toHaveCount(0, { timeout: 15_000 });
  await expect(row(page, 1)).toHaveAttribute('data-queued', 'false');
  expect((await loudest(page, 1500))[0], 'the second scene is heard').toBeGreaterThan(-40);
  await play(page).click();
  await expect.poll(async () => await litColumns(page, 'left') + await litColumns(page, 'right'), { message: 'dark after Stop', timeout: 15_000 }).toBe(0);
  await errors.assertClean();
});

test('desktop-window: in a song that was saved under another name, with a part made again and one frozen, all four kinds of transition are made, and go out with it @web', async ({ page, webLabUrl, diagnostics }) => {
  test.setTimeout(300_000);
  const ID = 'abcdefghij012345';
  const wishes: Awaited<ReturnType<typeof makeTransition>>[] = [];
  const songs: Awaited<ReturnType<typeof songSent>>[] = [];
  await signedIn(page);
  const cloud = await cloudProjects(page);
  await model(page);
  await page.route(/\/v1\/lyria\/transitions$/, async (route) => { wishes.push(await makeTransition(route)); });
  await page.route(/\/v1\/songs/, async (route) => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: { id: ID } });
    songs.push(await songSent(route));
    return route.fulfill({ status: 201, json: { id: ID, state: 'checking' } });
  });
  await launchStudio(page, { url: webLabUrl, e2eTestMode: true });

  /** Add Track, some words and Create, as a musician does it. */
  const create = async (panel: 'drums' | 'synths', words: string): Promise<void> => {
    await openPanel(page, panel);
    const section = page.getByTestId(`accordion-section-${panel}`);
    await section.getByTestId(`add-${panel === 'drums' ? 'drum' : 'synth'}-track-button`).click();
    const track = section.getByTestId('sdk-track-row-wrapper').last();
    await track.getByTestId('sdk-prompt-input').first().fill(words);
    await track.getByTestId('sdk-generate-button').first().click();
    await expect(track.getByTestId('sdk-generate-button').first()).toHaveText(/Re-gen/, { timeout: 20_000 });
  };
  await describe(page);
  await create('synths', 'slow keys');
  await create('drums', 'a kick');
  await openPanel(page, 'scenes');
  await page.getByTestId('vertical-scene-nav-duplicate-btn').click();
  await expect(page.getByTestId('vertical-scene-nav-scene')).toHaveCount(2);

  // The transitions were looked at before the song got its name: its plan is copied, with the tracks it had then.
  const open = page.getByRole('button', { name: 'Show arranger' });
  await expect(async () => { if (await open.isVisible()) await open.click({ timeout: 1000 }); await expect(page.getByTestId('transition-pair')).toHaveCount(2, { timeout: 2000 }); }).toPass({ timeout: 20_000 });
  const before = (await project(page)).id;
  page.once('dialog', (prompt) => { void prompt.accept('Another Night'); });
  await projectCommand(page, 'Save As...');
  await expect.poll(async () => (await project(page)).id, { timeout: 20_000 }).not.toBe(before);
  await expectProjectTitle(page, 'Another Night');
  const { id } = await project(page);
  await expect.poll(() => cloud.all.get(id)?.meta, { message: 'the copy is in the account, with its music' }).toMatchObject({ title: 'Another Night', current_generation: 2 });

  // The part that the first song had is gone, and a new one stands in its place.
  await openPanel(page, 'drums');
  const drums = page.getByTestId('accordion-section-drums');
  const gone = await drums.getByTestId('sdk-track-row-wrapper').first().getAttribute('data-track-id');
  await drums.getByTestId('sdk-delete-button').first().click();
  await page.getByTestId('track-delete-confirm-confirm').click();
  await expect(drums.locator(`[data-track-id="${gone}"]`)).toHaveCount(0, { timeout: 20_000 });
  await create('drums', 'another kick');
  await openPanel(page, 'scenes');
  await page.getByTestId(/^vertical-scene-nav-freeze-btn-/).first().click();
  const frozen = (): Promise<unknown> => page.evaluate(async () => (await (window as unknown as Lab).electronAPI.projectBinding.getSceneFreezeStates()).states);
  await expect.poll(async () => JSON.stringify(await frozen()), { message: 'one scene is frozen', timeout: 40_000 }).toContain('{"frozen":2,"freezable":2}');
  await expect(play(page)).toBeEnabled();

  await expect(page.getByTestId('transition-pair')).toHaveCount(2, { timeout: 20_000 });
  const place = page.getByTestId('transition-pair').first();
  const kinds = ['drum-fill', 'riser', 'filter-sweep', 'breakdown'];
  for (const [at, kind] of kinds.entries()) {
    await place.getByTestId('transition-kind').selectOption(kind);
    await place.getByTestId('transition-make').click();
    await expect(place.getByTestId('transition-made'), kind).toHaveCount(at + 1, { timeout: 60_000 });
    await expect(place.getByTestId('transition-made').last().getByRole('radio')).toBeChecked();
  }
  expect(wishes.map(({ request }) => request.type)).toEqual(kinds);
  await expect(page.getByTestId('transition-problem')).toHaveCount(0);
  // The music on both sides is in each one, the frozen part too.
  for (const { request: { gapFrames: [from, to] }, context } of wishes) {
    const level = (at: number): number => Math.max(...Array.from({ length: 48_000 }, (_, i) => Math.abs(context.readInt16LE((at + i) * 4))));
    expect(level(from - 48_000)).toBeGreaterThan(300);
    expect(level(to)).toBeGreaterThan(300);
  }
  await place.getByTestId('transition-made').last().getByTestId('transition-listen').click();
  const preview = page.locator('audio');
  await expect.poll(() => preview.evaluate((audio: HTMLAudioElement) => audio.currentTime), { message: 'the preview runs' }).toBeGreaterThan(0.2);
  expect(await preview.evaluate(async (audio: HTMLAudioElement) => {
    const sound = await new OfflineAudioContext(2, 1, 48_000).decodeAudioData(await (await fetch(audio.currentSrc)).arrayBuffer());
    return sound.getChannelData(0).reduce((most, one) => Math.max(most, Math.abs(one)), 0);
  }), 'and there is something in it').toBeGreaterThan(0.1);

  await page.getByTestId('arrangement-publish').first().click();
  await expect(page.getByRole('heading', { name: 'Publish “Another Night”' })).toBeVisible();
  await page.getByTestId('publish-start').click();
  await expect(page.getByTestId('publish-done')).toBeVisible({ timeout: 120_000 });
  expect(songs).toHaveLength(1);
  expect(songs[0]!.headers['x-song-title']).toBe('Another Night');
  expect((JSON.parse(decodeURIComponent(songs[0]!.headers['x-song-glyphs']!)) as { tracks: object[] }[]).map(({ tracks }) => tracks.length)).toEqual([2, 2]);
  expect(cloud.refused).toEqual([]);
  expect(diagnostics.httpErrors.filter(({ url }) => url.includes('/v1/'))).toEqual([]);
});

test('desktop-window: with the mouse a musician takes other chords, another octave, a favourite sound and each length of a delay, and they stay @web', async ({ page, webLabUrl }) => {
  test.setTimeout(200_000);
  await signedIn(page);
  await cloudProjects(page);
  await model(page);
  const errors = await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  await describe(page);
  const panel = page.getByTestId('accordion-section-chords');
  const cell = (bar: number, beat: number) => page.getByTestId(`chord-beat-${bar}-${beat}`);
  const all = (): Promise<string[]> => page.locator('[data-testid^="chord-beat-"]').allInnerTexts();
  const before = await all();
  await page.getByTestId('chord-shuffle-button').click();
  await expect.poll(all, { message: 'other chords', timeout: 20_000 }).not.toEqual(before);
  await expect(panel).toContainText('Bb minor');
  await expect(cell(0, 0)).toBeVisible();

  // One beat gets another chord; the other beats keep theirs, and one Undo takes it back.
  const others = await all();
  await cell(1, 2).click();
  await expect(page.getByTestId('chord-picker-beat-scope-1')).toHaveText('beat 3');
  const options = page.getByTestId('chord-picker-1').locator('[data-testid^="chord-option-"]');
  const was = (await cell(1, 2).innerText()).trim();
  const picked = (await options.allInnerTexts()).map((one) => one.trim()).find((one) => one[0] !== was[0])!;
  await page.getByTestId(`chord-option-${picked}`).click();
  await expect(cell(1, 2)).toHaveText(picked);
  const now = await all();
  expect(now.filter((chord, at) => chord !== others[at])).toHaveLength(1);
  await page.getByTitle(/^Undo/).first().click();
  await expect.poll(all).toEqual(others);
  await page.getByTitle(/^Redo/).first().click();
  await expect.poll(all).toEqual(now);

  await openPanel(page, 'synths');
  const section = page.getByTestId('accordion-section-synths');
  await section.getByTestId('add-synth-track-button').click();
  const track = section.getByTestId('sdk-track-row-wrapper').last();
  await track.getByTestId('sdk-prompt-input').first().fill('a low line');
  await track.getByTestId('sdk-generate-button').first().click();
  await expect(track.getByTestId('sdk-generate-button').first()).toHaveText(/Re-gen/, { timeout: 20_000 });
  const pitches = async (): Promise<number[]> => page.evaluate(async (plugin) => {
    const { pluginHost } = (window as unknown as Lab).electronAPI;
    const [first] = await pluginHost.invoke<{ id: string }[]>(plugin, 'getPluginTracks', []);
    type Notes = { notes?: { pitch: number }[] };
    const read = await pluginHost.invoke<Notes & { clips?: Notes[] }>(plugin, 'readMidiNotes', [first!.id]);
    return (read.notes ?? read.clips?.[0]?.notes ?? []).map(({ pitch }) => pitch);
  }, SYNTH);
  const written = await pitches();
  expect(written.length).toBeGreaterThan(0);
  await track.getByTestId('sdk-plugin-button').click();
  await track.getByTestId('sdk-drawer-tab-edit').click();
  await track.getByTestId('sdk-pr-octave-up').click();
  await expect.poll(pitches, { message: 'an octave up' }).toEqual(written.map((pitch) => pitch + 12));
  await track.getByTestId('sdk-pr-octave-down').click();
  await expect.poll(pitches, { message: 'and back' }).toEqual(written);

  // A favourite is there for every track and song, and a hidden sound is not taken by Shuffle until Reset.
  await track.getByTestId('sdk-shuffle-button').first().click();
  await track.getByTestId('sdk-drawer-tab-history').click();
  await expect(track.getByTestId('sdk-history-entry')).toHaveCount(2, { timeout: 10_000 });
  const favourite = track.getByTestId('sdk-global-favorite-apply');
  await track.getByTestId('sdk-history-favorite').first().click();
  await expect(favourite).toHaveCount(1);
  await track.getByTestId('sdk-history-hide-preset').last().click();
  await expect(track.getByTestId('sdk-hidden-presets-bar')).toContainText('1 preset hidden from shuffle');
  await track.getByTestId('sdk-reset-hidden-presets').click();
  await expect(track.getByTestId('sdk-hidden-presets-bar')).toHaveCount(0);

  const bus = section.getByTestId('panel-master-strip');
  await bus.getByTestId('bus-fx-add-button').click();
  await bus.getByTestId('bus-fx-pick-web-delay').click();
  await bus.getByTestId('bus-fx-edit-0').click();
  const editor = page.getByTestId('web-fx-editor');
  const length = editor.getByRole('combobox', { name: 'Length' });
  await expect(length.locator('option')).toHaveText(['Free (ms)', ...NOTE_LENGTHS.map(([name]) => name)]);
  for (const [name, quarters] of NOTE_LENGTHS) {
    await length.selectOption({ label: name });
    await expect.poll(async () => Math.abs(parseFloat((await editor.getByTestId('web-fx-time').innerText()).replace(',', '')) - quarters * 60_000 / 97), { message: `${name} at 97` }).toBeLessThanOrEqual(1);
  }
  await length.selectOption({ label: '1/16 triplet' });
  // Until it is stored: the last turn before a reload can be lost, which COVERAGE-MATRIX.md lists as a known fault.
  const kept = 1 + NOTE_LENGTHS.findIndex(([name]) => name === '1/16 triplet');
  await expect.poll(() => page.evaluate((text) => Object.values(localStorage).some((value: string) => value.includes(text)), `"length":${kept}}`)).toBe(true);

  await page.reload();
  await openPanel(page, 'chords');
  await expect.poll(all, { timeout: 20_000 }).toEqual(now);
  await openPanel(page, 'synths');
  await expect(bus.getByTestId('bus-fx-edit-0')).toBeVisible();
  await bus.getByTestId('bus-fx-edit-0').click();
  await expect(length.locator('option:checked')).toHaveText('1/16 triplet');
  await errors.assertClean();
});
