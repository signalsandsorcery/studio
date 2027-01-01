/**
 * A song as Studio makes it without a wish from the musician: Inpaint of four bars between two scenes, and a fade in and out at its
 * ends. Then with more: two transitions for one way, and an intro of its own. On a wide page and on a phone of 360 by 800. And
 * whatever the arrangement does with the scenes, the player gets them whole. The services are this test's own.
 */
import { devices, type Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { readSong, spoiled } from '../e2e-electron/player-file';
import { makeTransition, songSent } from './helpers/pretended-services';
import { launchStudio } from './helpers/studio-harness';

const SYNTH = '@signalsandsorcery/synth-generator';
interface Variant { id: string; sceneId: string }
type Lab = { electronAPI: {
  scene: { setLevel(sceneId: string, levelDb: number): Promise<{ success: boolean }> };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene?: string): Promise<unknown> };
  projectBinding: {
    getCurrentProject(): Promise<{ project: { id: string; activeSceneId: string } }>;
    createScene(name: string): Promise<{ success: boolean; sceneId: string }>;
    saveSceneChordProgression(params: object): Promise<unknown>;
  };
  arrangement: {
    enterMode(id: string): Promise<{ ok: boolean; data: { doc: { id: string; variants: Record<string, Variant> }; catalog: { tracks: { id: string; homeSceneId: string }[] } } }>;
    applyOps(id: string, ops: object[], label: string): Promise<{ ok: boolean; data: { ok: boolean } }>;
  };
} };
interface Row { from: { sceneId?: string }; to: { sceneId?: string }; overlapAsset: string; alternateOverlapAssets?: string[] }
type Sent = ReturnType<typeof readSong>;
const waysOf = ({ manifest }: Sent): Row[] => (manifest as unknown as { edits: { treatments: Row[] } }).edits.treatments;

/** The services: a tone for every transition, each of another height, and a music site that takes every song. */
async function services(page: Page) {
  const seen = { transitions: [] as Awaited<ReturnType<typeof makeTransition>>['request'][], songs: [] as Sent[] };
  await page.route(/\/v1\//, async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/v1/me') return route.fulfill({ json: { id: 'tester', plan: 'free' } });
    if (pathname === '/v1/lyria/transitions') { seen.transitions.push((await makeTransition(route, 5 * (seen.transitions.length + 1))).request); return; }
    if (pathname === '/v1/songs' && route.request().method() === 'POST') {
      seen.songs.push(readSong((await songSent(route)).bytes));
      return route.fulfill({ status: 201, json: { id: `abcdefghij01234${seen.songs.length}`, state: 'checking' } });
    }
    if (pathname.startsWith('/v1/songs/')) return route.fulfill({ json: { id: pathname.split('/')[3] } });
    return route.fulfill({ json: pathname.startsWith('/v1/studio/projects') ? { projects: [] } : {} });
  });
  return seen;
}

/** Two scenes with chords, each a low synth and a high one, and the Transitions open. */
async function compose(page: Page, url: string, viewport?: { width: number; height: number }): Promise<void> {
  await page.addInitScript(() => { Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async () => 'generated-session' }); });
  await launchStudio(page, { url, e2eTestMode: true, ...(viewport ? { viewport } : {}) });
  await page.evaluate(async (synth) => {
    const { pluginHost, projectBinding } = (window as unknown as Lab).electronAPI;
    const scenes = [(await projectBinding.getCurrentProject()).project.activeSceneId, (await projectBinding.createScene('Drop')).sceneId];
    for (const [index, sceneId] of scenes.entries()) {
      const chords = index ? ['A:min', 'F:maj', 'D:min', 'E:min'] : ['C:maj', 'G:maj', 'A:min', 'F:maj'];
      await projectBinding.saveSceneChordProgression({ sceneId, chordProgression: { chords: chords.flatMap((chord) => [chord, chord, chord, chord]), barsPerChord: 1 } });
      for (const [name, presetId, pitch] of [['Low', 'bass-sub-sine', 40], ['High', 'lead-bright-square', 64]] as const) {
        const { id } = await pluginHost.invoke(synth, 'createTrack', [{ name, meta: { presetId } }], sceneId) as { id: string };
        await pluginHost.invoke(synth, 'writeMidiClip', [id, { notes: [0, 4, 8, 12].map((startBeat) => ({ pitch: pitch + 3 * index, velocity: 100, startBeat, durationBeats: 2 })) }], sceneId);
      }
    }
  }, SYNTH);
  if (viewport) {
    await expect(page.getByTestId('contract-description-input')).not.toBeFocused();
    await page.getByTestId('mobile-footer-transitions-btn').tap();
  } else {
    const open = page.getByRole('button', { name: 'Show arranger' });
    await expect(open.or(page.getByTestId('arrangement-pane')).first()).toBeVisible();
    if (await open.isVisible()) await open.click();
  }
  await expect(page.getByTestId('transition-pair')).toHaveCount(2, { timeout: 20_000 });
}

async function publish(page: Page, press: (id: string) => Promise<void>, songs: readonly Sent[]): Promise<Sent> {
  const before = songs.length;
  await press('arrangement-publish');
  await press('publish-start');
  await expect(page.getByTestId('publish-done')).toBeVisible({ timeout: 150_000 });
  expect(songs).toHaveLength(before + 1);
  const song = songs[before];
  expect(spoiled(song)).toEqual([]);
  return song;
}

async function choices(page: Page, url: string, shot: (name: string) => string, viewport?: { width: number; height: number }): Promise<void> {
  const seen = await services(page);
  await compose(page, url, viewport);
  const press = (id: string): Promise<void> => (viewport ? page.getByTestId(id).tap() : page.getByTestId(id).click());
  const touch = (one: ReturnType<Page['locator']>): Promise<void> => (viewport ? one.tap() : one.click());
  const way = page.getByTestId('transition-pair').filter({ hasText: /→ Drop/ });
  const fits = async (): Promise<void> => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 'nothing stands out at the side').toBeLessThanOrEqual(0);
    expect(await page.getByTestId('transitions-tab').evaluate((one) => one.scrollWidth - one.clientWidth), 'nor inside the tab').toBeLessThanOrEqual(0);
  };

  // Nothing is chosen by hand: Inpaint, four bars, with the chords of both sides.
  await expect(way.getByTestId('transition-kind')).toHaveValue('inpaint');
  await expect(way.getByLabel(/^Length of the transition/)).toHaveValue('4');
  await touch(way.getByTestId('transition-make'));
  const boxes = way.getByTestId('transition-made').getByRole('checkbox');
  await expect(boxes).toHaveCount(1, { timeout: 60_000 });
  const [first] = seen.transitions;
  expect(first).toMatchObject({ type: 'inpaint', bars: { gap: 4 } });
  expect(first.beforeChords?.length).toBeGreaterThan(0);
  expect(first.afterChords?.length).toBeGreaterThan(0);

  // Listened to in the page's own dark bar: two bars, the transition, two bars.
  await touch(way.getByTestId('transition-listen'));
  await expect.poll(() => way.locator('audio').evaluate((audio: HTMLAudioElement) => audio.duration)).toBeCloseTo(16, 1);
  expect(await way.locator('audio').evaluate((audio: HTMLAudioElement) => audio.controls)).toBe(false);
  const shade = await way.getByTestId('transition-preview-seek').evaluate((one) => getComputedStyle(one.parentElement!.parentElement!).backgroundColor.match(/[\d.]+/g)!.slice(0, 3).map(Number));
  expect(Math.max(...shade), 'a dark bar').toBeLessThan(90);
  await touch(way.getByTestId('transition-preview-toggle'));
  await fits();

  // A second one stands beside the first: both go with the song. "None" lets go of both.
  await way.getByTestId('transition-kind').selectOption('riser');
  await way.getByLabel(/^Length of the transition/).selectOption('2');
  await touch(way.getByTestId('transition-make'));
  await expect(boxes).toHaveCount(2, { timeout: 60_000 });
  for (const at of [0, 1]) await expect(boxes.nth(at)).toBeChecked();
  await expect(way.getByTestId('transition-several')).toContainText('2 selected');
  await touch(way.getByTestId('transition-none'));
  for (const at of [0, 1]) await expect(boxes.nth(at)).not.toBeChecked();
  for (const at of [0, 1]) await touch(boxes.nth(at));
  await expect(way.getByTestId('transition-several')).toBeVisible();

  // The ends of the song are folded away, and fade without using up anything.
  const ends = page.getByTestId('transitions-ends-toggle');
  await expect(ends).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('transitions-ends-count')).toContainText('4 ways · Fade in / Fade out (default)');
  await touch(ends);
  await expect(page.getByTestId('transition-fade-selected')).toHaveCount(4);
  await page.screenshot({ path: shot('folded-out.png') });
  await fits();
  expect(seen.transitions, 'the fades asked for nothing').toHaveLength(2);

  // An intro of its own for the first scene.
  const intro = page.getByTestId('transitions-ends-section').getByRole('listitem').filter({ hasText: 'opens the song' });
  await intro.getByTestId('transition-kind').selectOption('inpaint');
  await expect(intro.getByLabel(/^Length of the transition/)).toHaveValue('2');
  await touch(intro.getByTestId('transition-make'));
  await expect(intro.getByTestId('transition-made')).toHaveCount(1, { timeout: 60_000 });
  expect(seen.transitions[2]).toMatchObject({ type: 'inpaint', edge: { from: 'silence', to: 'scene' } });
  expect(seen.transitions[2]).not.toHaveProperty('beforeChords');
  await expect(page.getByTestId('transition-fade-selected')).toHaveCount(3);
  await fits();
  await page.screenshot({ path: shot('chosen.png') });

  // All three are in the song, the two for one way side by side. The service's own rules have let it through (songSent).
  const song = await publish(page, press, seen.songs);
  expect(song.manifest.requiredFeatures).toEqual(expect.arrayContaining(['generated-entrances-v1', 'large-archive-v1']));
  const several = waysOf(song).filter(({ alternateOverlapAssets }) => alternateOverlapAssets);
  expect(several).toHaveLength(1);
  expect(several[0].alternateOverlapAssets).toHaveLength(1);
  const frames = [several[0].overlapAsset, ...several[0].alternateOverlapAssets!].map((asset) => song.manifest.assets[asset].frames / 96_000);
  expect(frames.map(Math.round), 'four bars and two').toEqual([4, 2]);
  const records = JSON.parse(song.files.get('provenance.json')!.toString()) as { assets: object };
  expect(Object.keys(records.assets)).toHaveLength(3);
}

test('song-with-choices: what is set without a wish, two transitions for one way, and an intro @web', async ({ page, webLabUrl }, info) => {
  test.setTimeout(300_000);
  await choices(page, webLabUrl, (name) => info.outputPath(name));
});

test('song-with-choices: the same on a phone of 360 by 800 @web @mobile', async ({ browser, webLabUrl }, info) => {
  test.setTimeout(300_000);
  const viewport = { width: 360, height: 800 };
  const context = await browser.newContext({ ...devices['Pixel 7'], viewport, serviceWorkers: 'block' });
  try {
    await choices(await context.newPage(), webLabUrl, (name) => info.outputPath(name), viewport);
  } finally {
    await context.close();
  }
});

test('song-with-choices: an arrangement with fades, resting tracks and repeats sends the same whole scenes @web', async ({ page, webLabUrl }) => {
  test.setTimeout(300_000);
  const seen = await services(page);
  await compose(page, webLabUrl);
  const press = (id: string): Promise<void> => page.getByTestId(id).click();
  await page.getByTestId('transition-pair').filter({ hasText: /→ Drop/ }).getByTestId('transition-make').click();
  await expect(page.getByTestId('transition-made')).toHaveCount(1, { timeout: 60_000 });
  const plain = await publish(page, press, seen.songs);
  await page.getByTestId('publish-done').getByRole('button').last().click();

  const shaped = await page.evaluate(async () => {
    const { arrangement, projectBinding } = (window as unknown as Lab).electronAPI;
    const { project } = await projectBinding.getCurrentProject();
    const { data: { doc, catalog } } = await arrangement.enterMode(project.id);
    const ops: object[] = [];
    for (const { id: variantId, sceneId } of Object.values(doc.variants)) {
      const [low, high] = catalog.tracks.filter(({ homeSceneId }) => homeSceneId === sceneId);
      ops.push({ op: 'set_variant_length', variantId, lengthBars: 8 }, { op: 'set_layer_play', variantId, trackId: low.id, play: 'off' }, { op: 'set_layer_fade', variantId, trackId: high.id, fadeInBeats: 16, fadeOutBeats: 8 });
    }
    return await arrangement.applyOps(doc.id, [...ops, { op: 'set_pickup_bars', pickupBars: 1 }], 'Shape it');
  });
  expect(shaped).toMatchObject({ ok: true, data: { ok: true } });
  const again = await publish(page, press, seen.songs);
  const scenes = ({ manifest }: Sent): [string, number, string][] => Object.values(manifest.song.scenes).map(({ displayName, asset }) => [displayName, manifest.assets[asset].frames, manifest.assets[asset].sha256]);
  expect(scenes(again)).toEqual(scenes(plain));
});

test('song-with-choices: a loud and a quiet scene without levels of their own are equally loud in the song, and a level that was set stays @web', async ({ page, webLabUrl }) => {
  test.setTimeout(300_000);
  const seen = await services(page);
  await compose(page, webLabUrl);
  await page.evaluate(async (synth) => {
    const { pluginHost, projectBinding, arrangement } = (window as unknown as Lab).electronAPI;
    const { data: { catalog } } = await arrangement.enterMode((await projectBinding.getCurrentProject()).project.id);
    for (const { id, homeSceneId } of catalog.tracks.filter((track) => track.homeSceneId !== catalog.tracks[0].homeSceneId)) await pluginHost.invoke(synth, 'setTrackVolume', [id, 0.5], homeSceneId);
  }, SYNTH);
  const press = (id: string): Promise<void> => page.getByTestId(id).click();
  await page.getByTestId('transition-pair').filter({ hasText: /→ Drop/ }).getByTestId('transition-make').click();
  await expect(page.getByTestId('transition-made')).toHaveCount(1, { timeout: 60_000 });
  /** How much louder the first scene is than the second, in dB. */
  const apart = async ({ manifest, files }: Sent): Promise<number> => {
    const levels = await page.evaluate(async (sounds) => await Promise.all(sounds.map(async (sound) => {
      const made = await new OfflineAudioContext(2, 1, 48_000).decodeAudioData(Uint8Array.from(atob(sound), (one) => one.charCodeAt(0)).buffer);
      return 10 * Math.log10(made.getChannelData(0).reduce((sum, one) => sum + one * one, 0) / made.length);
    })), ['Scene 1', 'Drop'].map((name) => Object.values(manifest.song.scenes).find(({ displayName }) => displayName === name)!).map(({ asset }) => files.get(manifest.assets[asset].path)!.toString('base64')));
    return levels[0] - levels[1];
  };
  expect(Math.abs(await apart(await publish(page, press, seen.songs)))).toBeLessThan(1);
  await page.getByTestId('publish-done').getByRole('button').last().click();

  expect(await page.evaluate(async () => {
    const { projectBinding, scene } = (window as unknown as Lab).electronAPI;
    return await scene.setLevel((await projectBinding.getCurrentProject()).project.activeSceneId, -0.5);
  })).toMatchObject({ success: true });
  expect(await apart(await publish(page, press, seen.songs)), 'as the musician has it').toBeGreaterThan(6);
});
