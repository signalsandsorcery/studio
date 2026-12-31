/** Publish… in the Arranger: what is sent to the music site, the Transitions tab, the link, the list of songs, and Take down. Both services are this test's own. */
import { writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { readSong, spoiled } from '../e2e-electron/player-file';
import { asked, transition } from './helpers/pretended-services';
import { howMuch } from './helpers/song-by-ear';
import { launchStudio, startArrangement } from './helpers/studio-harness';

const BASS = '@signalsandsorcery/bass-generator';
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
      seen.songs.push({ headers: request.headers(), bytes: request.postDataBuffer() ?? Buffer.alloc(0) });
      return route.fulfill({ status: 201, json: { id: ID, state: 'checking' } });
    }
    if (request.method() === 'PATCH') seen.changes.push(request.postDataJSON());
    if (request.method() === 'DELETE') { seen.takenDown += 1; return route.fulfill({ status: 204 }); }
    if (request.method() !== 'GET') return route.fulfill({ json: {} });
    seen.asked += 1;
    return seen.asked === 1 ? route.fulfill({ status: 503, headers: { 'Retry-After': '1' }, json: { error: 'song_checking' } }) : route.fulfill({ json: { id: ID } });
  });
  return seen;
}

/** Two scenes with a bass, arranged one after the other, and the dialog open. With `voice` someone sings that note in the second. */
async function open(page: Page, url: string, signedIn = true, voice?: number): Promise<void> {
  if (signedIn) await page.addInitScript(() => { Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async () => 'generated-session' }); });
  await launchStudio(page, { url, e2eTestMode: true });
  await page.evaluate(async ([bass, voice]) => {
    const { pluginHost, projectBinding } = (window as unknown as Lab).electronAPI;
    const first = (await projectBinding.getCurrentProject()).project.activeSceneId;
    const { sceneId: second } = await projectBinding.createScene('Drop');
    for (const [scene, pitch] of [[first, 40], [second, 45]] as const) {
      const { id } = await pluginHost.invoke(bass, 'createTrack', [{ name: 'Low' }], scene) as { id: string };
      await pluginHost.invoke(bass, 'writeMidiClip', [id, { notes: [0, 4, 8, 12].map((startBeat) => ({ pitch, velocity: 110, startBeat, durationBeats: 2 })) }], scene);
    }
    if (!voice) return;
    const { id } = await pluginHost.invoke(bass, 'createTrack', [{ name: 'Ann', role: 'vocals' }], second) as { id: string };
    await pluginHost.invoke(bass, 'writeMidiClip', [id, { notes: [{ pitch: voice, velocity: 110, startBeat: 0, durationBeats: 16 }] }], second);
  }, [BASS, voice] as const);
  await startArrangement(page);
  await page.getByTestId('arrangement-publish').click();
}

test('song-publish: the song goes to the music site for people with the link, and is taken down again @web', async ({ page, webLabUrl, diagnostics }) => {
  test.setTimeout(180_000);
  const seen = await site(page);
  await open(page, webLabUrl);
  await expect(page.getByTestId('publish-link-only')).toBeChecked();
  await expect(page.getByTestId('publish-size')).toContainText(/The song is 0:1\d long: about \d MB\./);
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
  const scenes = Object.values(manifest.song.scenes);
  expect(scenes.length).toBeGreaterThanOrEqual(3);
  expect(scenes.map(({ displayName }) => displayName)).toContain('Drop');
  expect(spoiled({ manifest, files })).toEqual([]);
  // A scene without sound would be a few hundred bytes.
  for (const { asset } of scenes) expect(files.get(manifest.assets[asset].path)!.length).toBeGreaterThan(20_000);

  // The list is there after a reload, and Take down asks first.
  await page.getByTestId('publish-done').getByRole('button', { name: 'Close' }).click();
  await page.getByTestId('arrangement-publish').click();
  await expect(page.getByTestId('publish-songs')).toContainText('Night Drive');
  await page.getByTestId('publish-take-down').click();
  expect(seen.takenDown).toBe(0);
  await page.getByTestId('publish-take-down-yes').click();
  await expect(page.getByTestId('publish-songs')).toHaveCount(0);
  expect(seen.takenDown).toBe(1);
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
  await page.getByRole('button', { name: 'Back' }).click();
  await page.getByTestId('publish-start').click();
  await expect(page.getByTestId('publish-failed')).toContainText('Take one down first.', { timeout: 120_000 });
  expect(seen.songs).toHaveLength(0);
  asked(diagnostics, '/v1/songs', 409);
});

test('song-publish: without an account the dialog says what to do @web', async ({ page, webLabUrl }) => {
  await open(page, webLabUrl, false);
  await expect(page.getByTestId('publish-sign-in')).toHaveText('Sign in to publish a song.');
  await expect(page.getByTestId('publish-start')).toBeDisabled();
});

/** From the Publish dialog to the Transitions tab, and back. */
async function transitionsTab(page: Page): Promise<void> {
  await page.getByTestId('song-publish').getByRole('button', { name: 'Close' }).click();
  await page.getByTestId('arrangement-tab-transitions').click();
  await expect(page.getByTestId('transitions-tab')).toBeVisible();
}
async function publishDialog(page: Page): Promise<void> {
  await page.getByTestId('arrangement-tab-arrangement').click();
  await page.getByTestId('arrangement-publish').click();
}

test('song-publish: a transition is made from the music on both sides, heard, chosen, and is in the song @web', async ({ page, webLabUrl, diagnostics }) => {
  test.setTimeout(240_000);
  const seen = await site(page);
  const wishes: ReturnType<typeof transition>[] = [];
  let refuse = true;
  await page.route(/\/v1\/lyria\/transitions$/, (route) => {
    if (refuse) return route.fulfill({ status: 502, json: { detail: 'no' } });
    wishes.push(transition(route.request().postDataBuffer()!, wishes.length ? 40 * 48 : undefined));
    return route.fulfill({ json: wishes[wishes.length - 1].answer });
  });
  await open(page, webLabUrl);
  await expect(page.getByTestId('publish-size')).toContainText('The song is 0:16 long');
  await transitionsTab(page);
  await expect(page.getByTestId('transitions-cost')).toContainText('uses up one of your account');
  await expect(page.getByTestId('transition-pair')).toHaveCount(2);
  const place = page.getByTestId('transition-pair').filter({ hasText: /→ Drop/ });
  // Two scenes with one bass each: neither a rise nor a fall.
  await expect(place.getByTestId('transition-kind')).toHaveValue('filter-sweep');
  await place.getByTestId('transition-kind').selectOption('drum-fill');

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
  expect(request.chords).toHaveLength(2);
  expect(context.length).toBe(960_000 * 4);
  expect(context.subarray(384_000 * 4, 576_000 * 4).every((byte) => byte === 0)).toBe(true);
  for (const at of [0, 576_000]) expect(context.subarray(at * 4, (at + 24_000) * 4).some((byte) => byte > 0)).toBe(true);

  // Hits 40 ms after the bar lines are named, and it can be taken all the same.
  await place.getByTestId('transition-make').click();
  await expect(page.getByTestId('transition-note')).toContainText(/The hits lie up to (3[5-9]|4[0-5]) ms off the beat/, { timeout: 60_000 });
  await expect(page.getByTestId('transition-made').nth(1).getByRole('radio')).toBeChecked();

  // Without it the song is as before, and with it again.
  await page.getByTestId('transition-none').check();
  await publishDialog(page);
  await expect(page.getByTestId('publish-size')).toContainText('The song is 0:16 long');
  await transitionsTab(page);
  await page.getByTestId('transition-made').first().getByRole('radio').check();
  await publishDialog(page);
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
  await page.route(/\/v1\/lyria\/transitions$/, (route) => {
    made += 1;
    return route.fulfill({ json: transition(route.request().postDataBuffer()!, made * 5).answer });
  });
  await open(page, webLabUrl);
  await page.getByTestId('song-publish').getByRole('button', { name: 'Close' }).click();
  const run = (name: string, params: object) => page.evaluate(async ([plugin, tool, given]) => {
    const { pluginHost } = (window as unknown as Lab).electronAPI;
    return await pluginHost.invoke(plugin as string, 'executeAppTool', [tool, given]) as { success: boolean; error?: string; data: { missing: number; pairs: { id: string; chosen: string | null }[] } };
  }, [BASS, name, params] as const);
  expect(await run('list_transition_pairs', {})).toMatchObject({ success: true, data: { missing: 2 } });
  expect(await run('generate_transition_options', { missing: true })).toMatchObject({ success: false, error: 'count_needed' });
  expect(made).toBe(0);
  expect(await run('generate_transition_options', { missing: true, count: 2 })).toMatchObject({ success: true, data: { missing: 0 } });
  expect(made).toBe(2);

  await page.reload();
  await page.getByRole('button', { name: 'Show arranger' }).click();
  await page.getByTestId('arrangement-mode').click();
  await page.getByTestId('arrangement-tab-transitions').click();
  await expect(page.getByTestId('transitions-count')).toContainText('2 ways between the scenes, 2 with a transition');
  await publishDialog(page);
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
  const bodies: Buffer[] = [];
  let refuse = true;
  await page.route(/\/v1\/lyria\/transitions$/, (route) => {
    bodies.push(route.request().postDataBuffer()!);
    if (refuse) return route.fulfill({ status: 422, json: { detail: 'Lyria declined this prompt (content filter)' } });
    return route.fulfill({ json: transition(bodies.at(-1)!).answer });
  });
  await open(page, webLabUrl, true, VOICE);
  await transitionsTab(page);
  const place = page.getByTestId('transition-pair').filter({ hasText: /→ Drop/ });
  await place.getByTestId('transition-make').click();
  // The page's way through a refusal of what was heard.
  await expect(page.getByTestId('transition-problem')).toContainText('It does not take singing', { timeout: 60_000 });
  asked(diagnostics, '/v1/lyria/transitions', 422);
  refuse = false;
  await place.getByTestId('transition-make').click();
  await expect(page.getByTestId('transition-made')).toHaveCount(1, { timeout: 60_000 });
  const { request, context } = transition(bodies[1]);
  const { gapFrames: [, back] } = request as { gapFrames: [number, number] };
  const heard = Float32Array.from({ length: 96_000 }, (_, i) => context.readInt16LE((back + i) * 4) / 32768);
  const low = 440 * 2 ** ((45 - 69) / 12);
  expect(howMuch(heard, low, 48_000)).toBeGreaterThan(0.01);

  // The musician listens to it with the voice around it, and the song has it.
  await publishDialog(page);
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
