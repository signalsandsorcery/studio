/** A song made in Studio is published to a music site that checks it with its own rules, and is then listened to on its page: every scene, and the transition between two of them. */
import type { Browser, Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { asked, makeTransition, songSent } from './helpers/pretended-services';
import { longestHole, partsHeard } from './helpers/song-by-ear';
import { noSongSite, startSongSite } from './helpers/song-site';
import { listenAtSpeakers, type Speakers } from './helpers/speakers';
import { launchStudio, startArrangement } from './helpers/studio-harness';

const BASS = '@signalsandsorcery/bass-generator';
/** Four bars each at 120 beats a minute, and the lowest pitch that sounds in it. */
const SCENES = [{ name: 'Low', pitch: 40 }, { name: 'Drop', pitch: 45 }, { name: 'Rise', pitch: 50 }];
const SCENE_SECONDS = 8;
const TRANSITION_SECONDS = 4;
const PITCHES = { ...Object.fromEntries(SCENES.map(({ name, pitch }) => [name, 440 * 2 ** ((pitch - 69) / 12)])), transition: 48_000 / (2 * Math.PI * 10) };
type Lab = { electronAPI: {
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene?: string): Promise<unknown> };
  projectBinding: {
    getCurrentProject(): Promise<{ project: { activeSceneId: string } }>;
    createScene(name: string): Promise<{ sceneId: string }>;
  };
} };
type Listening = Speakers & { take?: ReturnType<Speakers['record']> };

/** Three scenes with one bass each that never pauses, arranged one after the other. */
async function arrange(page: Page, url: string): Promise<void> {
  await page.route('/s/_/config.json', (route) => route.fulfill({ json: { clerk: null } }));
  await page.addInitScript(() => { Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async () => 'maker' }); });
  await launchStudio(page, { url, e2eTestMode: true });
  await page.evaluate(async ([bass, scenes]) => {
    const { pluginHost, projectBinding } = (window as unknown as Lab).electronAPI;
    for (const [at, { name, pitch }] of scenes.entries()) {
      const scene = at ? (await projectBinding.createScene(name)).sceneId : (await projectBinding.getCurrentProject()).project.activeSceneId;
      const { id } = await pluginHost.invoke(bass, 'createTrack', [{ name: 'Bass' }], scene) as { id: string };
      await pluginHost.invoke(bass, 'writeMidiClip', [id, { notes: [0, 2, 4, 6, 8, 10, 12, 14].map((startBeat) => ({ pitch, velocity: 110, startBeat, durationBeats: 2 })) }], scene);
    }
  }, [BASS, SCENES] as const);
  await startArrangement(page);
  const open = page.getByRole('button', { name: 'Show arranger' });
  if (await open.isVisible()) await open.click();
}

/** Somebody else, signed in on the site, with the recorder at the speakers. The recorder is a script of the test's own, which the page's rules would refuse. */
async function listener(browser: Browser): Promise<Page> {
  const page = await (await browser.newContext({ bypassCSP: true, serviceWorkers: 'block' })).newPage();
  await listenAtSpeakers(page);
  await page.addInitScript(() => { Object.assign(window, { Clerk: { load: async () => undefined, user: { id: 'listener' }, addListener: () => undefined, session: { getToken: async () => 'listener' } } }); });
  return page;
}

/** What the page plays from its Play button on, for so many seconds. */
async function listen(page: Page, seconds: number): Promise<Float32Array> {
  await page.locator('#song-play').click();
  const player = page.frames().at(-1)!;
  await expect.poll(() => player.evaluate(() => {
    const speakers = window as unknown as Listening;
    // It cannot record before the player has opened its sound.
    try { speakers.take ??= speakers.record(); } catch { return false; }
    return true;
  }), { timeout: 20_000, intervals: [50] }).toBe(true);
  await expect.poll(() => player.evaluate(() => (window as unknown as Listening).take!.read().length / 48_000), { timeout: (seconds + 20) * 1000, intervals: [1000] }).toBeGreaterThan(seconds);
  const text = await player.evaluate(() => {
    const { take } = window as unknown as Listening;
    take!.close();
    const bytes = new Uint8Array(Float32Array.from(take!.read()).buffer);
    let made = '';
    for (let at = 0; at < bytes.length; at += 0x8000) made += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
    return btoa(made);
  });
  const bytes = Uint8Array.from(Buffer.from(text, 'base64'));
  return new Float32Array(bytes.buffer);
}

test('song-on-the-site: a song with a transition is published, passes the site\'s check, sounds as it was made on its page, and is gone once it is taken down @web', async ({ page, browser, webLabUrl, diagnostics }) => {
  test.skip(Boolean(noSongSite), noSongSite);
  test.setTimeout(300_000);
  const site = await startSongSite();
  let sent: Buffer = Buffer.alloc(0);
  const other = await listener(browser);
  try {
    await page.route(/\/v1\//, async (route) => {
      const request = route.request();
      const { pathname } = new URL(request.url());
      if (pathname === '/v1/me') return route.fulfill({ json: { id: 'maker', plan: 'free' } });
      if (pathname === '/v1/lyria/transitions') return void await makeTransition(route);
      if (!pathname.startsWith('/v1/songs')) return route.fulfill({ json: {} });
      if (request.method() === 'POST') sent = (await songSent(route)).bytes;
      return route.fulfill({ response: await route.fetch({ url: site.url + pathname }) });
    });
    await arrange(page, webLabUrl);
    const transitionsTab = page.getByTestId('arrangement-tab-transitions');
    if (await transitionsTab.isVisible()) await transitionsTab.click();
    await page.getByTestId('transition-pair').filter({ hasText: /Scene 1 → Drop/ }).getByTestId('transition-make').click();
    await expect(page.getByTestId('transition-made').getByRole('checkbox')).toBeChecked({ timeout: 60_000 });
    const arrangementTab = page.getByTestId('arrangement-tab-arrangement');
    if (await arrangementTab.isVisible()) await arrangementTab.click();
    await page.getByTestId('arrangement-publish').click();
    await expect(page.getByTestId('publish-size')).toContainText(`The song is 0:${SCENES.length * SCENE_SECONDS + TRANSITION_SECONDS} long`);
    await page.getByTestId('publish-title').fill('Night Drive');
    await page.getByTestId('publish-start').click();
    const link = page.getByTestId('publish-link');
    await expect(link).toHaveValue(/\/s\/\w{16}$/, { timeout: 120_000 });
    const path = new URL(await link.inputValue()).pathname;
    const song = `/v1/songs/${path.split('/').at(-1)}`;

    // The site looks into the file: one other byte in its sound, and it is not taken.
    const spoiled = Buffer.from(sent);
    spoiled[spoiled.length >> 1]! ^= 1;
    const refused = await page.request.post(`${site.url}/v1/songs`, { data: spoiled, headers: { Authorization: 'Bearer maker', 'Content-Type': 'application/vnd.sasplay' } });
    expect(refused.status()).toBe(422);
    // The song as it was made passes, all of its sound included. A site takes ten questions a minute.
    await expect.poll(async () => (await page.request.get(site.url + song, { headers: { Authorization: 'Bearer waiting' } })).status(), { timeout: 100_000, intervals: [7000] }).toBe(200);

    await other.goto(site.url + path);
    await other.getByRole('button', { name: 'Sign in to listen' }).click();
    await expect(other.getByRole('heading', { name: 'Night Drive' })).toBeVisible();
    const heard = await listen(other, SCENES.length * SCENE_SECONDS + TRANSITION_SECONDS + 1);
    // The listener's window leaves the page's rules out, for the recorder. The site still sends them, for the page and for the player in it.
    for (const url of [site.url + path, other.frames().at(-1)!.url()]) {
      expect((await page.request.get(url)).headers()['content-security-policy'], url).toMatch(/^default-src 'none'; script-src 'self'[ ;]/);
    }
    const parts = partsHeard(heard, PITCHES);
    if (parts[0]?.name === 'silence') parts.shift();
    // The player goes on with the first scene after the last one.
    expect(parts.map(({ name }) => name)).toEqual(['Low', 'transition', 'Drop', 'Rise', 'Low']);
    for (const { name, seconds } of parts.slice(1, 3)) expect(Math.abs(seconds - (name === 'transition' ? TRANSITION_SECONDS : SCENE_SECONDS)), `${name} is ${seconds} s long`).toBeLessThan(0.3);
    expect(longestHole(heard)).toBeLessThan(10);

    // Studio says so too, and takes it down. The page then has nothing to play.
    await expect(page.getByTestId('publish-state')).toHaveText('It plays now.', { timeout: 75_000 });
    await page.getByTestId('publish-done').getByRole('button', { name: 'Close' }).click();
    await page.getByTestId('arrangement-publish').click();
    await page.getByTestId('publish-take-down').click();
    await page.getByTestId('publish-take-down-yes').click();
    await expect(page.getByTestId('publish-songs')).toHaveCount(0);
    await other.reload();
    await other.getByRole('button', { name: 'Sign in to listen' }).click();
    await expect(other.getByRole('heading', { name: /isn.t available/ })).toBeVisible();
    await expect(other.getByRole('button', { name: /^Play/ })).toHaveCount(0);
    asked(diagnostics, song, 503);
  } finally {
    await other.context().close();
    await site.close();
  }
});
