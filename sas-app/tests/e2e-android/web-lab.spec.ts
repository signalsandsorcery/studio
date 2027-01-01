import { _android, expect, test, type AndroidDevice, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { assertNoErrorBoundary, launchStudio } from '../e2e-web/helpers/studio-harness';
import { listenAtSpeakers, loudest } from '../e2e-web/helpers/speakers';
import { makeTransition } from '../e2e-web/helpers/pretended-services';

/** Web Lab in Android's own Chrome: a finger, the browser's own rule about sound, and what the screen shows. */

const URL_OF_THE_PAGE = process.env.WEB_LAB_URL ?? 'http://127.0.0.1:12865/lab/';
const DRUMS = '@signalsandsorcery/drum-generator', SYNTH = '@signalsandsorcery/synth-generator';
const KINDS = ['drum-fill', 'riser', 'filter-sweep', 'breakdown'] as const;

type Api = { electronAPI: {
  projectBinding: {
    getCurrentProject(): Promise<{ project: { id: string; name: string; activeSceneId: string } }>;
    createScene(name: string): Promise<{ sceneId: string }>;
    switchActiveScene(sceneId: string): Promise<unknown>;
    saveSceneChordProgression(params: object): Promise<unknown>;
  };
  deck: { setLoopBars(deckId: string, bars: number): Promise<unknown> };
  loopProject: { updateSceneDisplayName(sceneId: string, name: string): Promise<unknown> };
  pluginHost: { invoke<T>(pluginId: string, method: string, args: unknown[], sceneId: string): Promise<T> };
} };

let device: AndroidDevice, context: BrowserContext;

test.beforeAll(async () => {
  test.setTimeout(90_000);
  const devices = await _android.devices({ port: Number(process.env.ANDROID_ADB_SERVER_PORT ?? 5037) });
  const wanted = process.env.ANDROID_SERIAL;
  const found = wanted ? devices.find((one) => one.serial() === wanted) : devices[0];
  if (!found) throw new Error(`No Android device${wanted ? ` ${wanted}` : ''} answers.`);
  device = found;
  await device.shell('pm clear com.android.chrome'); // a browser that has never been here
  await new Promise((next) => setTimeout(next, 3000)); // Android ends it once more after that
  await device.shell('pm grant com.android.chrome android.permission.POST_NOTIFICATIONS'); // else Chrome's own question lies over the page
  context = await device.launchBrowser({ serviceWorkers: 'block', hasTouch: true });
});
test.afterAll(async () => { await context?.close(); await device?.close(); });

type Moment = { at: number; outputs: string[]; touched: boolean; level: number };
/** The page's own notes, ten a second from its start: a question from the test tool counts as a touch, so it cannot be asked. */
const diary = (page: Page): Promise<Moment[]> => page.evaluate(() => (window as unknown as { diary: Moment[] }).diary);

/** Where on the glass a control is, below Chrome's own bar. */
async function place(page: Page, control: Locator): Promise<{ x: number; y: number }> {
  const above = await measure(page), box = (await control.boundingBox())!, dots = await page.evaluate(() => devicePixelRatio);
  return { x: Math.round((box.x + box.width / 2) * dots), y: Math.round((box.y + box.height / 2) * dots + above) };
}
async function measure(page: Page): Promise<number> {
  await page.evaluate(() => {
    window.addEventListener('touchstart', ({ touches }) => { (window as unknown as { seen: number }).seen = touches[0]!.clientY; }, { capture: true, once: true, passive: true });
  });
  await device.shell('input swipe 540 1200 540 1300 300');
  await page.waitForFunction(() => (window as unknown as { seen?: number }).seen !== undefined);
  return page.evaluate(() => 1200 - (window as unknown as { seen: number }).seen * devicePixelRatio);
}

/** The brightest green of the master meter as the screen shows it, and how many points have it. */
const green = async (page: Page): Promise<number> => {
  const picture = (await page.getByTestId('master-meter-left').screenshot()).toString('base64');
  return page.evaluate(async (png) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height), drawing = canvas.getContext('2d')!;
    drawing.drawImage(bitmap, 0, 0);
    const { data } = drawing.getImageData(0, 0, bitmap.width, bitmap.height);
    let points = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i + 1]! > 110 && data[i + 1]! > data[i]! + 25) points += 1;
    return points;
  }, picture);
};

test('a song on a phone: the first tap brings the sound, a frozen scene plays, and after Save As every kind of transition is made', async ({}, info) => {
  const asked: string[] = [], refused: string[] = [], wrong: string[] = [];
  const equip = async (page: Page): Promise<Page> => {
    page.on('pageerror', (error) => wrong.push(error.message));
    await listenAtSpeakers(page);
    await page.addInitScript(() => {
      const made: AudioContext[] = [];
      window.AudioContext = class extends AudioContext { constructor(options?: AudioContextOptions) { super(options); made.push(this); } };
      const diary: Moment[] = [];
      setInterval(() => diary.push({ at: Math.round(performance.now()), outputs: made.map(({ state }) => state), touched: navigator.userActivation.hasBeenActive,
        level: Math.max(-120, ...(window as unknown as { heard(): number[] }).heard()) }), 100);
      Object.assign(window, { diary, __SAS_CLERK_GET_TOKEN__: async () => 'generated-session' });
    });
    await page.route(/\/v1\//, async (route) => {
      const { pathname } = new URL(route.request().url()), post = route.request().method() === 'POST';
      if (pathname === '/v1/lyria/transitions') {
        try { asked.push((await makeTransition(route)).request.type); } catch (error) { refused.push(String(error)); }
      } else if (pathname === '/v1/me') await route.fulfill({ json: { id: 'tester', plan: 'free' } });
      else if (pathname === '/v1/studio/projects') await route.fulfill({ json: post ? { meta: { id: '0b9da2ce-be9a-40ea-a7f3-c5004248183a', title: 'On The Phone', current_generation: 1 } } : { projects: [] } });
      else await route.fulfill({ json: { ok: true } });
    });
    return page;
  };
  let page = await equip(context.pages()[0] ?? await context.newPage());
  // The phone's own window: nothing sets its size.
  Object.assign(page, { setViewportSize: async () => undefined });
  const errors = await launchStudio(page, { url: URL_OF_THE_PAGE, e2eTestMode: true, dismissModal: false });
  const start = page.getByTestId('project-binding-modal');
  await expect(start).toBeVisible();
  await page.screenshot({ path: info.outputPath('start.png') });
  await start.getByRole('button', { name: /new project/i }).first().tap();
  await start.getByLabel('Project Name').fill('First Try');
  await start.getByLabel('Project Name').press('Enter'); // the keyboard's own key
  await expect(start).toBeHidden();
  const screen = await page.evaluate(() => ({ agent: navigator.userAgent, width: innerWidth, height: innerHeight, dots: devicePixelRatio, touch: navigator.maxTouchPoints }));
  info.annotations.push({ type: 'browser', description: JSON.stringify(screen) });
  console.log(JSON.stringify(screen));
  expect(screen.agent).toMatch(/Android 1\d.*Chrome\//);
  expect(screen.touch).toBeGreaterThan(0);
  await expect(page.getByTestId('mobile-stage-tabs').getByRole('tab')).toHaveCount(4);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing stands out at the side').toBe(true);

  // A song of two scenes; it is saved under a name, and then a part of it is made anew.
  const notes = (pitch: number) => ({ notes: Array.from({ length: 8 }, (_, beat) => ({ pitch, startBeat: beat, durationBeats: 0.8, velocity: 115 })) });
  const old = await page.evaluate(async ([drums, played]) => {
    const { projectBinding, pluginHost } = (window as unknown as Api).electronAPI;
    const scene = (await projectBinding.getCurrentProject()).project.activeSceneId;
    const { id } = await pluginHost.invoke<{ id: string }>(drums, 'createTrack', [{ name: 'Kick', role: 'kick' }], scene);
    await pluginHost.invoke(drums, 'writeMidiClip', [id, played], scene);
    return id;
  }, [DRUMS, notes(36)] as const);
  page.once('dialog', (dialog) => void dialog.accept('On The Phone'));
  await page.getByTitle('Project options', { exact: true }).tap();
  await page.getByRole('button', { name: 'Save As...', exact: true }).tap();
  let last = '';
  await expect.poll(async () => { // the copy is open once its id stays
    const { id, name } = await page.evaluate(async () => (await (window as unknown as Api).electronAPI.projectBinding.getCurrentProject()).project);
    const stays = id === last && name.includes('On The Phone');
    last = id;
    return stays;
  }, { intervals: [2000] }).toBe(true);
  const scenes = await page.evaluate(async ([drums, synth, old, kick, lead, bass]) => {
    const { projectBinding, pluginHost, deck, loopProject } = (window as unknown as Api).electronAPI;
    const part = async (plugin: string, scene: string, name: string, role: string, played: object) => {
      const { id } = await pluginHost.invoke<{ id: string }>(plugin, 'createTrack', [{ name, role }], scene);
      await pluginHost.invoke(plugin, 'writeMidiClip', [id, played], scene);
    };
    const chords = (sceneId: string, chord: string) => projectBinding.saveSceneChordProgression({ sceneId, chordProgression: { chords: Array.from({ length: 8 }, () => chord), barsPerChord: 1, key: { tonic: 'C', mode: 'minor' } } });
    const a = (await projectBinding.getCurrentProject()).project.activeSceneId;
    await pluginHost.invoke(drums, 'deleteTrack', [old], a);
    await loopProject.updateSceneDisplayName(a, 'Dark');
    await deck.setLoopBars('loop-a', 2);
    await chords(a, 'A:flatmaj7');
    await part(drums, a, 'Kick anew', 'kick', kick);
    await part(synth, a, 'Lead', 'lead', lead);
    const { sceneId: b } = await projectBinding.createScene('Light');
    await projectBinding.switchActiveScene(b);
    await deck.setLoopBars('loop-a', 2);
    await chords(b, 'C:min7');
    await part(synth, b, 'Bass', 'bass', bass);
    await projectBinding.switchActiveScene(a);
    return { a, b };
  }, [DRUMS, SYNTH, old, notes(36), notes(67), notes(48)] as const);
  await page.waitForTimeout(2000); // the page keeps the song by itself
  await errors.assertClean();

  // Another day: a tab of its own. Until the finger comes down on Play, nothing is asked of it.
  const before = page, finger = await place(page, page.getByTestId('deck-play-button'));
  page = await equip(await context.newPage());
  // Of an element in the console the test tool takes a closer look by itself, and that too counts as a touch.
  await page.addInitScript(() => { for (const say of ['debug', 'log', 'info', 'warn', 'error'] as const) console[say] = () => undefined; });
  await before.close();
  await page.goto(URL_OF_THE_PAGE, { waitUntil: 'commit' });
  await new Promise((next) => setTimeout(next, 15_000));
  await device.shell(`input tap ${finger.x} ${finger.y}`); // through Android: the browser cannot tell it from a finger
  await new Promise((next) => setTimeout(next, 5000));
  const kept = await diary(page), first = kept.findIndex(({ touched }) => touched);
  console.log(JSON.stringify([kept[first - 1], kept[first], kept[first + 5], kept.at(-1)]));
  expect(kept[first - 1]?.at, 'it stood there untouched').toBeGreaterThan(5000);
  expect(kept.slice(0, first).filter(({ outputs }) => outputs.includes('running')), 'nothing plays before the first tap').toEqual([]);
  expect(kept.slice(first).some(({ outputs }) => outputs.includes('running')), 'the first tap brings the sound').toBe(true);
  expect(Math.max(...kept.slice(first).map(({ level }) => level)), 'and the song is heard').toBeGreaterThan(-40);
  const play = page.getByTestId('deck-play-button');
  const center = await play.evaluate((button) => { const box = button.getBoundingClientRect(); return box.left + box.width / 2 - innerWidth / 2; });
  expect(Math.abs(center), 'Play is in the middle').toBeLessThanOrEqual(2);
  await expect(play).toHaveAttribute('aria-label', /Stop/i);
  await expect.poll(async () => Math.max(...await loudest(page, 900)), { message: 'the scene is heard' }).toBeGreaterThan(-40);
  await expect.poll(() => green(page), { message: 'the master meter is lit on the screen' }).toBeGreaterThan(20);
  await page.screenshot({ path: info.outputPath('playing.png') });
  await play.tap();
  await expect(play).toHaveAttribute('aria-label', /^Play$/i);
  await expect.poll(() => green(page), { message: 'and dark when it is silent' }).toBeLessThan(5);

  await page.getByTestId('mobile-stage-tab-scenes').tap();
  const cards = page.locator('.scene-picker-item');
  await expect(cards).toHaveCount(2);
  await expect(cards.nth(0)).toHaveAttribute('data-active', 'true');
  const freeze = page.getByTestId(`vertical-scene-nav-freeze-btn-${scenes.a}`);
  await freeze.tap();
  await expect(freeze).toHaveAccessibleName(/Unfreeze .*2\/2 frozen/i, { timeout: 90_000 });
  await play.tap();
  await expect(play).toHaveAttribute('aria-label', /Stop/i);
  await expect.poll(async () => Math.max(...await loudest(page, 900)), { message: 'the frozen scene is heard' }).toBeGreaterThan(-40);
  await play.tap();
  await expect(play).toHaveAttribute('aria-label', /^Play$/i);

  // Both ways to the transitions: the button at the top, and the one at the bottom left.
  const tab = page.getByTestId('transitions-tab');
  await page.getByTestId('mobile-transitions-btn').tap();
  await expect(tab).toBeVisible();
  await page.getByTestId('transitions-back-compose').tap();
  await expect(tab).toBeHidden();
  await page.getByTestId('mobile-footer-transitions-btn').tap();
  await expect(tab).toBeVisible();
  const pairs = page.getByTestId('transition-pair');
  await expect(pairs).toHaveCount(2);
  for (const [i, kind] of KINDS.entries()) {
    const pair = pairs.nth(i % 2), again = i >= 2;
    await pair.getByTestId('transition-kind').selectOption(kind);
    await pair.getByTestId('transition-make').tap();
    await expect(pair.getByTestId('transition-made'), `${kind}; refused: ${refused.join('; ') || 'nothing'}`).toHaveCount(again ? 2 : 1, { timeout: 120_000 });
  }
  expect(refused).toEqual([]);
  expect(asked).toEqual([...KINDS]);
  await pairs.nth(0).getByTestId('transition-listen').first().tap();
  await expect.poll(() => pairs.nth(0).locator('audio').evaluate((audio: HTMLAudioElement) => audio.currentTime), { message: 'the transition is listened to' }).toBeGreaterThan(0.2);
  await page.screenshot({ path: info.outputPath('transitions.png') });
  await assertNoErrorBoundary(page);
  expect(wrong).toEqual([]);
});
