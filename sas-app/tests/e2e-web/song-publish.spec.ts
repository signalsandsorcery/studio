/**
 * Publish to Minstrel on the Web: the scenes play in order without a timeline, a song goes out with a transition in it or without,
 * and what is sent is the song and the Glyphs of its scenes. Then the link, the list of songs, and Take down.
 * Both services are this test's own. What differs on Desktop stands in WEB_VS_ELECTRON.md.
 */
import { writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { Page } from '@playwright/test';
import type { PublishedSceneGlyphRecipe } from '../../src/shared/glyphs/glyph-compiler';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { readSong, spoiled } from '../e2e-electron/player-file';
import { asked, makeTransition, songSent } from './helpers/pretended-services';
import { howMuch } from './helpers/song-by-ear';
import { launchStudio } from './helpers/studio-harness';

const SYNTH = '@signalsandsorcery/synth-generator';
const DRUMS = '@signalsandsorcery/drum-generator';
const ID = 'abcdefghij012345';
type Lab = { electronAPI: {
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene?: string): Promise<unknown> };
  projectBinding: {
    getCurrentProject(): Promise<{ project: { id: string; activeSceneId: string } }>;
    createScene(name: string): Promise<{ success: boolean; sceneId: string }>;
  };
} };
interface Sent { headers: Record<string, string>; bytes: Buffer }

/** A music site that takes every song, and says "checking" the first time it is asked. */
async function site(page: Page, refuse?: { status: number; error: string }) {
  const seen = { songs: [] as Sent[], changes: [] as unknown[], asked: 0, takenDown: 0 };
  await page.route(/\/v1\//, async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/v1/me') return route.fulfill({ json: { id: 'tester', plan: 'free' } });
    if (!pathname.startsWith('/v1/songs')) return route.fulfill({ json: {} });
    expect(request.headers().authorization).toBe('Bearer generated-session');
    if (request.method() === 'POST') {
      if (refuse) return route.fulfill({ status: refuse.status, json: { error: refuse.error, message: 'no' } });
      seen.songs.push(await songSent(route));
      return route.fulfill({ status: 201, json: { id: ID, state: 'checking' } });
    }
    if (request.method() === 'PATCH') {
      const change = request.postDataJSON() as { sceneGlyphs?: object[] };
      seen.changes.push(change);
      return route.fulfill({ json: { id: ID, ...(change.sceneGlyphs && { scenes: change.sceneGlyphs.map((glyph) => ({ glyph })) }) } });
    }
    if (request.method() === 'DELETE') { seen.takenDown += 1; return route.fulfill({ status: 204 }); }
    if (request.method() !== 'GET') return route.fulfill({ json: {} });
    seen.asked += 1;
    return seen.asked === 1 ? route.fulfill({ status: 503, headers: { 'Retry-After': '1' }, json: { error: 'song_checking' } }) : route.fulfill({ json: { id: ID } });
  });
  return seen;
}

/** The service that makes transitions: each one is a tone between the scenes. */
const transitionService = (page: Page): Promise<void> => page.route(/\/v1\/lyria\/transitions$/, async (route) => { await makeTransition(route); });

const publishButton = (page: Page) => page.getByTestId('arrangement-publish');
const wayToDrop = (page: Page) => page.getByTestId('transition-pair').filter({ hasText: /→ Drop/ });

/**
 * Two scenes with drums and a synth, and the Transitions row open. With `plain` the synth has a fixed sound, for tests that
 * measure it; otherwise the usual one of a new track. With `voice` someone sings that note in the second scene.
 */
async function compose(page: Page, url: string, { signedIn = true, plain = false, voice }: { signedIn?: boolean; plain?: boolean; voice?: number } = {}): Promise<{ synths: string[] }> {
  if (signedIn) await page.addInitScript(() => { Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async () => 'generated-session' }); });
  await launchStudio(page, { url, e2eTestMode: true });
  const synths = await page.evaluate(async ([synth, drums, plain, voice]) => {
    const { pluginHost, projectBinding } = (window as unknown as Lab).electronAPI;
    const sound = plain ? { meta: { presetId: 'bass-sub-sine' } } : {};
    const first = (await projectBinding.getCurrentProject()).project.activeSceneId;
    const { sceneId: second } = await projectBinding.createScene('Drop');
    const made: string[] = [];
    for (const [scene, pitch] of [[first, 40], [second, 45]] as const) {
      const low = await pluginHost.invoke(synth, 'createTrack', [{ name: 'Low', ...sound }], scene) as { id: string };
      await pluginHost.invoke(synth, 'writeMidiClip', [low.id, { notes: [0, 4, 8, 12].map((startBeat) => ({ pitch, velocity: 110, startBeat, durationBeats: 2 })) }], scene);
      const beat = await pluginHost.invoke(drums, 'createTrack', [{ name: 'Beat' }], scene) as { id: string };
      await pluginHost.invoke(drums, 'writeMidiClip', [beat.id, { notes: [0, 4, 8, 12].map((startBeat) => ({ pitch: 36, velocity: 100, startBeat, durationBeats: 0.5 })) }], scene);
      made.push(low.id);
    }
    if (voice) {
      const { id } = await pluginHost.invoke(synth, 'createTrack', [{ name: 'Ann', role: 'vocals', ...sound }], second) as { id: string };
      await pluginHost.invoke(synth, 'writeMidiClip', [id, { notes: [{ pitch: voice, velocity: 110, startBeat: 0, durationBeats: 16 }] }], second);
    }
    return made;
  }, [SYNTH, DRUMS, plain, voice] as const);
  await showTransitions(page);
  return { synths };
}

async function showTransitions(page: Page): Promise<void> {
  const open = page.getByRole('button', { name: 'Show arranger' });
  const phone = page.getByTestId('mobile-footer-transitions-btn'); // a phone has its own, in the footer
  const pane = page.getByTestId('arrangement-pane');
  await expect(open.or(pane).or(phone).filter({ visible: true }).first()).toBeVisible();
  if (await phone.isVisible()) await phone.click();
  else if (!(await pane.isVisible())) await open.click();
  await expect(page.getByTestId('transition-pair')).toHaveCount(2, { timeout: 15_000 });
}

/** A transition into Drop, made and chosen, and the Publish dialog open. */
async function open(page: Page, url: string): Promise<void> {
  await transitionService(page);
  await compose(page, url);
  await wayToDrop(page).getByTestId('transition-make').click();
  await expect(page.getByTestId('transition-made')).toHaveCount(1, { timeout: 60_000 });
  await publishButton(page).click();
}

/** The Glyphs that a song was sent with are those of the scenes' cards, one for each scene, with its drums and its synth. */
async function expectGlyphs(page: Page, header: string | undefined): Promise<void> {
  const sent = JSON.parse(decodeURIComponent(header ?? '[]')) as PublishedSceneGlyphRecipe[];
  const cards = page.locator('[data-glyph-kind="scene"][data-testid*="-glyph-badge-"]');
  await expect(cards).toHaveCount(sent.length);
  expect(sent.map(({ name }) => name)).toEqual(['Scene 1', 'Drop']);
  for (const { id, camelotKey, timeSig, tracks } of sent) {
    await expect(page.locator(`[data-testid$="-glyph-badge-${id}"]`)).toHaveAttribute('title', `Scene Glyph • Camelot ${camelotKey} • ${timeSig} • ${tracks.length} layers`);
    expect(tracks).toHaveLength(2);
    for (const { density } of tracks) expect(density).toBeGreaterThan(0);
  }
}

test('song-publish: without a transition a song can be published, and the page says how it plays @web', async ({ page, webLabUrl }) => {
  test.setTimeout(180_000);
  await site(page);
  await transitionService(page);
  const { synths } = await compose(page, webLabUrl);
  // That the usual synth is Simulacrum stands in simulacrum-synth-panel.spec.ts; a build without its files has another.
  const invoke = <T>(method: string, args: unknown[]): Promise<T> => page.evaluate(([synth, method, args]) =>
    (window as unknown as Lab).electronAPI.pluginHost.invoke(synth, method, args) as Promise<T>, [SYNTH, method, args] as const);
  const usual = (await invoke<Array<{ id: string; isDefault: boolean }>>('getAvailableInstruments', [])).find(({ isDefault }) => isDefault)!.id;
  for (const id of synths) expect(await invoke('getTrackSound', [id])).toMatchObject({ instrumentId: usual });
  await expect(page.getByTestId('transitions-count')).toContainText('2 ways between the scenes, 0 with a transition');
  await expect(publishButton(page)).toBeEnabled();
  // Not while one is being made: it would be missing in the song.
  await wayToDrop(page).getByTestId('transition-make').click();
  await expect(page.getByTestId('transition-made')).toHaveCount(1, { timeout: 60_000 });
  await page.getByTestId('transition-none').check();
  await publishButton(page).click();
  await expect(page.getByTestId('publish-transitions')).toContainText('Without transitions: the scenes follow each other as arranged.');
  await expect(page.getByTestId('publish-start')).toBeEnabled();
});

test('song-publish: a track that is muted in Compose is in the song, and the page says so before @web', async ({ page, webLabUrl }) => {
  test.setTimeout(180_000);
  await site(page);
  const { synths } = await compose(page, webLabUrl);
  const mute = (on: boolean): Promise<unknown> => page.evaluate(([synth, id, on]) =>
    (window as unknown as Lab).electronAPI.pluginHost.invoke(synth, 'setTrackMute', [id, on]), [SYNTH, synths[0], on] as const);
  await mute(true);
  await publishButton(page).click();
  await expect(page.getByTestId('publish-left-out')).toHaveText('Muted in Compose, but in the song: Low (Scene 1). Mute in Compose is for listening there only.');
  await expect(page.getByTestId('publish-start')).toBeEnabled();
  await page.getByRole('button', { name: 'Dismiss publish dialog' }).click();
  await mute(false);
  await publishButton(page).click();
  await expect(page.getByTestId('publish-size')).toBeVisible();
  await expect(page.getByTestId('publish-left-out')).toHaveCount(0);
});

test('song-publish: the song goes to the music site for people with the link, and is taken down again @web', async ({ page, webLabUrl, diagnostics }) => {
  test.setTimeout(180_000);
  const seen = await site(page);
  await open(page, webLabUrl);
  await expect(page.getByTestId('publish-link-only')).toBeChecked();
  await expect(page.getByTestId('publish-size')).toContainText(/The song is 0:24 long: about \d MB\./);
  await page.getByTestId('publish-title').fill('Night Drive');
  await page.getByTestId('publish-start').click();
  await expect(page.getByTestId('publish-link')).toHaveValue(new RegExp(`^https?://[^/]+/s/${ID}$`), { timeout: 120_000 });
  await expect(page.getByTestId('publish-state')).toHaveText('It plays now.', { timeout: 15_000 });
  expect(seen.asked).toBe(2);

  expect(seen.songs).toHaveLength(1);
  expect(seen.songs[0].headers).toMatchObject({ 'content-type': 'application/vnd.sasplay', 'x-song-title': 'Night Drive', 'x-song-visibility': 'unlisted' });
  // To be played in the player afterwards, sample for sample.
  if (process.env.SAS_KEEP_SONG) writeFileSync(path.join(process.env.SAS_KEEP_SONG, 'web.sasplay'), seen.songs[0].bytes);
  const { manifest, files } = readSong(seen.songs[0].bytes);
  await expectGlyphs(page, seen.songs[0].headers['x-song-glyphs']);
  const scenes = Object.values(manifest.song.scenes);
  expect(scenes.length).toBeGreaterThanOrEqual(3);
  expect(scenes.map(({ displayName }) => displayName)).toContain('Drop');
  expect(spoiled({ manifest, files })).toEqual([]);
  // A scene without sound would be a few hundred bytes.
  for (const { asset } of scenes) expect(files.get(manifest.assets[asset].path)!.length).toBeGreaterThan(20_000);

  const [bridge, ...more] = Object.values(manifest.assets).filter((asset) => asset.provenance);
  expect(more).toEqual([]);
  // Made to fit the scenes: only softer, by 24 dB at most, or nothing is said of it.
  const { approveGainDb = -1 } = bridge.provenance as { approveGainDb?: number };
  expect(approveGainDb).toBeGreaterThanOrEqual(-24);
  expect(approveGainDb).toBeLessThan(0);

  // The list is there after a reload, and Take down asks first.
  await page.reload();
  await showTransitions(page);
  await publishButton(page).click();
  await expect(page.getByTestId('publish-songs')).toContainText('Night Drive');

  // The song gets the Glyphs of its scenes as they are now. It is not sent again.
  await page.getByTestId('publish-update-glyphs').click();
  await expect(page.getByTestId('publish-glyphs-state')).toContainText('“Night Drive” shows the Glyphs of this project now.');
  expect(seen.changes).toHaveLength(1);
  await expectGlyphs(page, encodeURIComponent(JSON.stringify((seen.changes[0] as { sceneGlyphs: object[] }).sceneGlyphs)));
  expect(seen.songs).toHaveLength(1);

  await page.getByTestId('publish-take-down').click();
  expect(seen.takenDown).toBe(0);
  await page.getByTestId('publish-take-down-yes').click();
  await expect(page.getByTestId('publish-songs')).toHaveCount(0);
  expect(seen.takenDown).toBe(1);
  asked(diagnostics, `/v1/songs/${ID}`, 503);
});

test('song-publish: with the keyboard alone: no connection is said at once, and a song whose sending broke goes again with one press @web', async ({ page, webLabUrl, diagnostics }) => {
  test.setTimeout(180_000);
  const seen = await site(page);
  let broken = 0;
  await page.route(/\/v1\/songs$/, async (route) => {
    if (route.request().method() !== 'POST' || broken > 0) return route.fallback();
    broken += 1;
    return route.abort('connectionreset');
  });
  await compose(page, webLabUrl);
  const dialog = page.getByTestId('song-publish');
  const inside = (): Promise<boolean> => dialog.evaluate((el) => el.contains(document.activeElement));
  /** Tab until this has the focus. The focus never leaves the dialog on the way. */
  const tabTo = async (id: string): Promise<void> => {
    for (let n = 0; n < 30 && !(await page.getByTestId(id).evaluate((el) => el === document.activeElement)); n += 1) {
      await page.keyboard.press('Tab');
      expect(await inside(), 'Tab stays in the dialog').toBe(true);
    }
    await expect(page.getByTestId(id)).toBeFocused();
  };
  await publishButton(page).focus();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  expect(await inside(), 'the dialog has the focus').toBe(true);
  await tabTo('publish-title');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Second Try');

  await page.context().setOffline(true);
  await tabTo('publish-start');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('publish-failed')).toBeVisible({ timeout: 3_000 });
  expect(broken, 'nothing was sent').toBe(0);
  await page.context().setOffline(false);

  await tabTo('publish-again');
  await page.keyboard.press('Enter');
  await expect.poll(() => broken, { timeout: 120_000 }).toBe(1);
  await expect(page.getByTestId('publish-failed')).toBeVisible({ timeout: 15_000 });
  await tabTo('publish-again');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('publish-link')).toHaveValue(new RegExp(`/s/${ID}$`), { timeout: 120_000 });
  expect(await inside(), 'the result has the focus').toBe(true);
  expect(seen.songs.map(({ headers }) => headers['x-song-title'])).toEqual(['Second Try']);
  await expect(page.getByTestId('publish-state')).toHaveText('It plays now.', { timeout: 15_000 });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(publishButton(page), 'the focus is back where it was').toBeFocused();
  // The browser logs the broken sending once. Anything else it logs still fails the test.
  const logged = diagnostics.consoleErrors.findIndex((text) => text.includes('ERR_CONNECTION_RESET'));
  if (logged >= 0) diagnostics.consoleErrors.splice(logged, 1);
  asked(diagnostics, `/v1/songs/${ID}`, 503);
});

test('song-publish: a title in other letters, and a song for everybody @web', async ({ page, webLabUrl, diagnostics }) => {
  test.setTimeout(180_000);
  const seen = await site(page);
  await open(page, webLabUrl);
  await page.getByTestId('publish-title').fill('夜のドライブ');
  await page.getByTestId('publish-listed').check();
  await page.getByTestId('publish-start').click();
  await expect(page.getByTestId('publish-done')).toBeVisible({ timeout: 120_000 });
  // It is not shown to everybody before it has its title.
  expect(seen.songs[0].headers['x-song-visibility']).toBe('unlisted');
  expect(seen.changes).toEqual([{ title: '夜のドライブ', visibility: 'public' }]);
  asked(diagnostics, `/v1/songs/${ID}`, 503);
});

test('song-publish: a cancelled song is not sent, and a full account is told so @web', async ({ page, webLabUrl, diagnostics }) => {
  test.setTimeout(180_000);
  const seen = await site(page, { status: 409, error: 'song_limit_reached' });
  await open(page, webLabUrl);
  await page.getByTestId('publish-start').click();
  await page.getByTestId('publish-cancel').click();
  await expect(page.getByTestId('publish-failed')).toContainText('Publishing was cancelled.');
  await page.getByTestId('publish-failed').getByRole('button', { name: 'Back' }).click();
  await page.getByTestId('publish-start').click();
  await expect(page.getByTestId('publish-failed')).toContainText('Take one down first.', { timeout: 120_000 });
  expect(seen.songs).toHaveLength(0);
  asked(diagnostics, '/v1/songs', 409);
});

test('song-publish: without an account the page says what to do @web', async ({ page, webLabUrl }) => {
  await compose(page, webLabUrl, { signedIn: false });
  await expect(page.getByTestId('transitions-sign-in')).toHaveText('Sign in to make transitions.');
  await expect(wayToDrop(page).getByTestId('transition-make')).toBeDisabled();
  await publishButton(page).click();
  await expect(page.getByTestId('publish-sign-in')).toHaveText('Sign in to publish a song.');
  await expect(page.getByTestId('publish-start')).toBeDisabled();
});

test('song-publish: a transition is made from the music on both sides, heard, chosen, and is in the song @web', async ({ page, webLabUrl, diagnostics }) => {
  test.setTimeout(240_000);
  const seen = await site(page);
  const wishes: Awaited<ReturnType<typeof makeTransition>>[] = [];
  let refuse = true;
  await page.route(/\/v1\/lyria\/transitions$/, async (route) => {
    if (refuse) return route.fulfill({ status: 502, json: { detail: 'no' } });
    wishes.push(await makeTransition(route, wishes.length ? 40 * 48 : undefined));
  });
  await compose(page, webLabUrl, { plain: true });
  await expect(page.getByTestId('transitions-cost')).toContainText('uses up one of your account');
  const place = wayToDrop(page);
  // What every way starts with. Both scenes have drums, so a drum fill suits them as well.
  await expect(place.getByTestId('transition-kind')).toHaveValue('inpaint');
  await place.getByTestId('transition-kind').selectOption('drum-fill');
  await place.getByLabel(/^Length of the transition/).selectOption('2');

  // One that fails leaves the song as it is arranged.
  await place.getByTestId('transition-make').click();
  await expect(page.getByTestId('transition-problem')).toContainText('does not count', { timeout: 60_000 });
  await expect(page.getByTestId('transition-made')).toHaveCount(0);
  refuse = false;
  await place.getByTestId('transition-make').click();
  await expect(page.getByTestId('transition-made')).toHaveCount(1, { timeout: 60_000 });
  await expect(page.getByTestId('transitions-cost')).toContainText('29 left today');
  await place.getByTestId('transition-listen').click();
  // Two bars before, two bars of transition, two bars after.
  await expect.poll(() => page.locator('audio').evaluate((audio: HTMLAudioElement) => audio.duration)).toBeCloseTo(12, 2);

  const [{ request, context }] = wishes;
  expect(request).toMatchObject({ type: 'drum-fill', bpm: 120, meter: '4/4', bars: { before: 4, gap: 2, after: 4 }, gapFrames: [384_000, 576_000], edge: { from: 'scene', to: 'scene' } });
  // The chords of the bars on both sides. What is played between them is the service's to choose.
  expect(request.chords).toEqual([]);
  for (const side of [request.beforeChords, request.afterChords]) expect(side).toHaveLength(4);
  expect(context.length).toBe(960_000 * 4);
  expect(context.subarray(384_000 * 4, 576_000 * 4).every((byte) => byte === 0)).toBe(true);
  for (const at of [0, 576_000]) expect(context.subarray(at * 4, (at + 24_000) * 4).some((byte) => byte > 0)).toBe(true);

  // Hits 40 ms after the bar lines are named, and it can be taken all the same.
  await place.getByTestId('transition-make').click();
  await expect(page.getByTestId('transition-made').nth(1).getByTestId('transition-note')).toContainText(/The hits lie up to (3[5-9]|4[0-5]) ms off the beat/, { timeout: 60_000 });
  await expect(page.getByTestId('transition-made').nth(1).getByRole('checkbox')).toBeChecked();

  // It stands beside the first one. It is let go again, and only the first is in the song.
  await expect(page.getByTestId('transition-made').first().getByRole('checkbox')).toBeChecked();
  await page.getByTestId('transition-made').nth(1).getByRole('checkbox').uncheck();
  await publishButton(page).click();
  await expect(page.getByTestId('publish-transitions')).toContainText('One transition goes with the song');
  await expect(page.getByTestId('publish-size')).toContainText('The song is 0:20 long');
  await page.getByTestId('publish-start').click();
  await expect(page.getByTestId('publish-done')).toBeVisible({ timeout: 120_000 });
  const { manifest } = readSong(seen.songs[0].bytes);
  const made = Object.values(manifest.assets).filter((asset) => asset.provenance);
  expect(made).toHaveLength(1);
  expect(made[0].provenance).toMatchObject({ model: 'stand-in', prompt: 'Inpaint the silent bars.' });
  expect(made[0].frames).toBeGreaterThan(192_000);
  expect(made[0].frames).toBeLessThan(192_000 + 4_800);
  await expect(page.getByText('has changed since')).toHaveCount(0);
  await expect(page.getByTestId('publish-state')).toHaveText('It plays now.', { timeout: 15_000 });
  asked(diagnostics, '/v1/lyria/transitions', 502);
  asked(diagnostics, `/v1/songs/${ID}`, 503);
});

test('song-publish: every way between the scenes gets its transition by command, after a reload they are still there, and all are in the song @web', async ({ page, webLabUrl, diagnostics }) => {
  test.setTimeout(240_000);
  const seen = await site(page);
  let made = 0;
  await page.route(/\/v1\/lyria\/transitions$/, async (route) => {
    made += 1;
    await makeTransition(route, made * 5);
  });
  await compose(page, webLabUrl);
  const run = (name: string, params: object) => page.evaluate(async ([plugin, tool, given]) => {
    const { pluginHost } = (window as unknown as Lab).electronAPI;
    return await pluginHost.invoke(plugin as string, 'executeAppTool', [tool, given]) as { success: boolean; error?: string; data: { missing: number; pairs: { id: string; chosen: string[] }[] } };
  }, [SYNTH, name, params] as const);
  expect(await run('list_transition_pairs', {})).toMatchObject({ success: true, data: { missing: 2 } });
  expect(await run('generate_transition_options', { missing: true })).toMatchObject({ success: false, error: 'count_needed' });
  expect(made).toBe(0);
  expect(await run('generate_transition_options', { missing: true, count: 2 })).toMatchObject({ success: true, data: { missing: 0 } });
  expect(made).toBe(2);

  await page.reload();
  await showTransitions(page);
  await expect(page.getByTestId('transitions-count')).toContainText('2 ways between the scenes, 2 with a transition');
  await publishButton(page).click();
  await page.getByTestId('publish-start').click();
  await expect(page.getByTestId('publish-done')).toBeVisible({ timeout: 120_000 });
  const song = readSong(seen.songs[0].bytes);
  expect(spoiled(song)).toEqual([]);
  expect(Object.values(song.manifest.assets).filter((asset) => asset.provenance)).toHaveLength(2);
  await expect(page.getByTestId('publish-state')).toHaveText('It plays now.', { timeout: 15_000 });
  asked(diagnostics, `/v1/songs/${ID}`, 503);
});

test('song-publish: singing is not in what a transition is made from, and is in the song @web', async ({ page, webLabUrl, diagnostics }) => {
  test.setTimeout(180_000);
  const seen = await site(page);
  const VOICE = 82;
  const hertz = 440 * 2 ** ((VOICE - 69) / 12);
  const wishes: Awaited<ReturnType<typeof makeTransition>>[] = [];
  let refuse = true;
  await page.route(/\/v1\/lyria\/transitions$/, async (route) => {
    if (refuse) return route.fulfill({ status: 422, json: { detail: 'Lyria declined this prompt (content filter)' } });
    wishes.push(await makeTransition(route));
  });
  await compose(page, webLabUrl, { plain: true, voice: VOICE });
  const place = wayToDrop(page);
  await place.getByTestId('transition-make').click();
  // The page's way through a refusal of what was heard.
  await expect(page.getByTestId('transition-problem')).toContainText('It does not take singing', { timeout: 60_000 });
  asked(diagnostics, '/v1/lyria/transitions', 422);
  refuse = false;
  await place.getByTestId('transition-make').click();
  await expect(page.getByTestId('transition-made')).toHaveCount(1, { timeout: 60_000 });
  const [{ request: { gapFrames: [, back] }, context }] = wishes;
  const heard = Float32Array.from({ length: 96_000 }, (_, i) => context.readInt16LE((back + i) * 4) / 32768);
  const low = 440 * 2 ** ((45 - 69) / 12);
  expect(howMuch(heard, low, 48_000)).toBeGreaterThan(0.01);

  // The musician listens to it with the voice around it, and the song has it.
  await publishButton(page).click();
  await page.getByTestId('publish-start').click();
  await expect(page.getByTestId('publish-done')).toBeVisible({ timeout: 120_000 });
  const { manifest, files } = readSong(seen.songs[0].bytes);
  const { asset } = Object.values(manifest.song.scenes).find(({ displayName }) => displayName === 'Drop')!;
  const song = await page.evaluate(async (flac) => {
    const sound = await new OfflineAudioContext(2, 1, 48_000).decodeAudioData(Uint8Array.from(atob(flac), (letter) => letter.charCodeAt(0)).buffer);
    return Array.from(sound.getChannelData(0).subarray(0, 96_000));
  }, files.get(manifest.assets[asset].path)!.toString('base64'));
  const [sent, whole] = [howMuch(heard, hertz, 48_000), howMuch(song, hertz, 48_000)];
  expect(whole, `the voice in the song ${whole}, in what was sent ${sent}`).toBeGreaterThan(0.005);
  expect(sent, `the voice in the song ${whole}, in what was sent ${sent}`).toBeLessThan(whole / 50);
  await expect(page.getByTestId('publish-state')).toHaveText('It plays now.', { timeout: 15_000 });
  asked(diagnostics, `/v1/songs/${ID}`, 503);
});
