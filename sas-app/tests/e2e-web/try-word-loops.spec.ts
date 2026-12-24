/**
 * The panel for loops from words, on a page built for trying it (STUDIO_TRY=loops-from-words). The service is this test's own:
 * it sends made sounds. Any other page skips these.
 */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { madeWav, type Part } from '../../src/shared/audio/loops-from-words/__tests__/made-sound';
import { listen } from '../flows/sample-track';
import { asked } from './helpers/pretended-services';
import { assertMobileBounds, launchStudio } from './helpers/studio-harness';

const PANEL = '@signalsandsorcery/prompted-loops';
const CHORDS = ['Am', 'F', 'C', 'G'];
type Lab = {
  electronAPI: {
    pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene?: string): Promise<unknown> };
    undo: { undo(): Promise<unknown>; redo(): Promise<unknown> };
    projectBinding: {
      getCurrentProject(): Promise<{ project: { activeSceneId: string } }>;
      saveTempo(bpm: number): Promise<{ success: boolean }>;
      saveSceneChordProgression(params: object): Promise<{ success: boolean }>;
    };
  };
  __SAS_BROWSER_AUDIO__: { setMuted(muted: boolean): unknown };
};
type Answer = { status: number; json?: unknown } | Part | 'never';

async function service(page: Page, answers: Answer[]) {
  const sent: Record<string, unknown>[] = [];
  const usage = (): object => ({ daily_remaining: 14 - sent.length, monthly_remaining: 90 });
  await page.route(/\/v1\//, async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/v1/me/usage') return route.fulfill({ json: { audio: usage() } });
    if (pathname === '/v1/me') return route.fulfill({ json: { id: 'tester', plan: 'free' } });
    if (pathname !== '/v1/lyria/generate') return route.fulfill({ json: {} });
    expect(request.headers().authorization).toBe('Bearer generated-session');
    sent.push(request.postDataJSON() as Record<string, unknown>);
    const answer = answers[Math.min(sent.length, answers.length) - 1];
    if (answer === 'never') return undefined;
    if ('status' in answer) return route.fulfill({ status: answer.status, json: answer.json ?? {} });
    return route.fulfill({ json: { audio_content: Buffer.from(madeWav(answer)).toString('base64'), prompt_used: 'made for a test', audio_usage_info: usage() } });
  });
  return sent;
}

async function openPanel(page: Page, url: string, viewport?: { width: number; height: number }) {
  await page.addInitScript(() => { Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async () => 'generated-session' }); });
  await launchStudio(page, { url, e2eTestMode: true, ...(viewport ? { viewport } : {}) });
  const scene = await page.evaluate(async (chords) => {
    const { projectBinding } = (window as unknown as Lab).electronAPI;
    const sceneId = (await projectBinding.getCurrentProject()).project.activeSceneId;
    await projectBinding.saveTempo(120);
    await projectBinding.saveSceneChordProgression({ sceneId, chordProgression: {
      key: { tonic: 'A', mode: 'minor' },
      chords: chords.flatMap((name) => Array.from({ length: 4 }, () => name)).map((name, position) => ({ root: name.replace('m', ''), quality: name.endsWith('m') ? 'min' : 'maj', position })),
    } });
    return sceneId;
  }, CHORDS);
  const section = page.getByTestId('accordion-section-prompted-loops');
  const present = await section.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false);
  test.skip(!present, 'This page was not built for trying the panel.');
  const header = section.locator('[aria-expanded]').first();
  if ((await header.getAttribute('aria-expanded')) === 'false') await header.click();
  await expect(section.getByTestId('word-loops-panel')).toBeVisible();
  const tracks = () => page.evaluate(({ panel, scene }) => (window as unknown as Lab).electronAPI.pluginHost.invoke(panel, 'getPluginSampleTracks', [], scene) as Promise<{ track: { id: string } }[]>, { panel: PANEL, scene });
  return { section, tracks };
}
const create = async (page: Page): Promise<void> => {
  await page.getByTestId('word-loops-words').fill('warm tape strings');
  await page.getByTestId('word-loops-create').click();
};

test('try-word-loops: words become loops that are heard, placed with one Undo, and there after a reload @web', async ({ page, webLabUrl }) => {
  test.setTimeout(120_000);
  const sent = await service(page, [{ chords: CHORDS, passes: 6, bpm: 120 }]);
  const { section, tracks } = await openPanel(page, webLabUrl);
  await expect(section.getByTestId('word-loops-left')).toContainText('14 left');
  await create(page);
  await expect(section.getByTestId('word-loop').first()).toBeVisible({ timeout: 60_000 });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ bpm: 120, key: 'A minor', generation: 'song' });
  await expect(section.getByTestId('word-loops-left')).toContainText('13 left');

  await page.evaluate(() => (window as unknown as Lab).__SAS_BROWSER_AUDIO__.setMuted(false));
  await section.getByTestId('word-loop-listen').first().click();
  await expect.poll(async () => (await listen(page, 'master', 700)).peakDb, { timeout: 8_000 }).toBeGreaterThan(-30);
  await section.getByTestId('word-loop-listen').first().click();
  await expect.poll(async () => (await listen(page, 'master', 700)).peakDb, { timeout: 8_000 }).toBeLessThan(-60);

  await section.getByTestId('word-loop-use').first().click();
  await expect(section.getByTestId('word-loop-track')).toHaveCount(1);
  expect(await tracks()).toHaveLength(1);
  await page.evaluate(() => (window as unknown as Lab).electronAPI.undo.undo());
  await expect(section.getByTestId('word-loop-track')).toHaveCount(0);
  await page.evaluate(() => (window as unknown as Lab).electronAPI.undo.redo());
  await expect(section.getByTestId('word-loop-track')).toHaveCount(1);

  await page.reload();
  await expect(page.getByTestId('word-loop-track')).toHaveCount(1, { timeout: 20_000 });
  await expect(page.getByTestId('word-loops-batch')).toHaveCount(1);
});

test('try-word-loops: what does not match is not offered, and a refusal and Stop are said in words @web', async ({ page, webLabUrl, diagnostics }) => {
  test.setTimeout(120_000);
  const sent = await service(page, [{ chords: ['Eb', 'Bbm', 'Gb', 'Db'], passes: 6, bpm: 120 }, { status: 503 }, 'never']);
  const { section } = await openPanel(page, webLabUrl);
  await create(page);
  await expect(section.getByTestId('word-loops-none')).toBeVisible({ timeout: 60_000 });
  await expect(section.getByTestId('word-loop-use')).toHaveCount(0);
  await create(page);
  await expect(section.getByRole('alert')).toContainText('does not count for today');
  asked(diagnostics, '/v1/lyria/generate', 503);
  await create(page);
  await expect(section.getByTestId('word-loops-working')).toBeVisible();
  await section.getByTestId('word-loops-stop').click();
  await expect(section.getByRole('alert')).toContainText('You stopped waiting');
  expect(sent).toHaveLength(3);
});

test('try-word-loops: on a phone everything is in one column and large enough for a thumb @web @mobile', async ({ page, webLabUrl }) => {
  test.setTimeout(120_000);
  await service(page, [{ chords: CHORDS, passes: 6, bpm: 120 }]);
  const { section } = await openPanel(page, webLabUrl, { width: 360, height: 800 });
  await create(page);
  await expect(section.getByTestId('word-loop').first()).toBeVisible({ timeout: 60_000 });
  await assertMobileBounds(page, { maxWidth: 360 });
  for (const id of ['word-loops-create', 'word-loop-listen', 'word-loop-use', 'word-loops-copy', 'word-loops-delete']) {
    expect((await section.getByTestId(id).first().boundingBox())!.height, id).toBeGreaterThanOrEqual(44);
  }
});

test('try-word-loops: this page and the normal one, in one browser, leave each other\'s songs and sounds alone @web', async ({ page, webLabUrl }) => {
  test.setTimeout(180_000);
  const normal = new URL('..', webLabUrl).href;
  const other = await page.request.get(normal).then(async (answer) => (answer.ok() ? answer.text() : ''));
  test.skip(!other.includes('/studio/assets/') || other.includes('/studio/try/'), 'The normal page is not on this address.');
  const songsAsked: string[] = [];
  page.on('request', (request) => { if (request.url().includes('/v1/studio/projects')) songsAsked.push(page.url()); });
  /** What a page lists, and the names of the sounds it keeps. The test page's own folder is not the normal page's. */
  const held = () => page.evaluate(async () => {
    const { binding } = (window as unknown as { electronAPI: { binding: { listProjects(): Promise<{ projects: { id: string; name: string }[] }> } } }).electronAPI;
    const files: string[] = [];
    const look = async (folder: FileSystemDirectoryHandle, path: string): Promise<void> => {
      for await (const [name, entry] of (folder as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
        if (entry.kind === 'directory' && name === 'try') continue;
        if (entry.kind === 'directory') await look(entry as FileSystemDirectoryHandle, `${path}${name}/`);
        else files.push(path + name);
      }
    };
    // A browser without such files keeps the sounds in databases.
    await navigator.storage.getDirectory().then((folder) => look(folder, ''), () => undefined);
    const tried = location.pathname.startsWith('/studio/try/');
    for (const { name } of await indexedDB.databases()) {
      if (name!.startsWith('try:') !== tried) continue;
      const answer = <T>(request: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
      const database = await answer(indexedDB.open(name!.replace('try:', '')));
      for (const store of Array.from(database.objectStoreNames)) files.push(...(await answer(database.transaction(store).objectStore(store).getAllKeys())).map((key) => `${name}/${store}/${String(key)}`));
      database.close();
    }
    return { songs: (await binding.listProjects()).projects.map(({ id, name }) => `${name} ${id}`).sort(), files: files.sort() };
  });
  const make = (name: string) => page.evaluate((name) => (window as unknown as { electronAPI: { binding: { newProject(as: { name: string }): Promise<unknown> } } }).electronAPI.binding.newProject({ name }), name);

  await service(page, [{ chords: CHORDS, passes: 6, bpm: 120 }]);
  await launchStudio(page, { url: normal, e2eTestMode: true });
  await make('Song of the normal page');
  const before = await held();
  expect(before.songs.join()).toContain('Song of the normal page');

  const { section } = await openPanel(page, webLabUrl);
  expect((await held()).songs.join()).not.toContain('Song of the normal page');
  await create(page);
  await section.getByTestId('word-loop-use').first().click({ timeout: 60_000 });
  await expect(section.getByTestId('word-loop-track')).toHaveCount(1);
  const tried = await held();
  expect(tried.files.length, 'the placed loop is a stored sound').toBeGreaterThan(0);

  await launchStudio(page, { url: normal, e2eTestMode: true, dismissModal: false });
  expect(await held()).toEqual(before);

  await launchStudio(page, { url: webLabUrl, e2eTestMode: true, dismissModal: false });
  await expect(section.getByTestId('word-loop-track')).toHaveCount(1, { timeout: 20_000 });
  expect(await held()).toEqual(tried);
  await page.evaluate(() => (window as unknown as Lab).__SAS_BROWSER_AUDIO__.setMuted(false));
  await page.evaluate(() => (window as unknown as { __SAS_BROWSER_AUDIO__: { play(): Promise<unknown> } }).__SAS_BROWSER_AUDIO__.play());
  await expect.poll(async () => (await listen(page, 'master', 700)).peakDb, { timeout: 8_000 }).toBeGreaterThan(-40);
  // Signed in, the normal page asks for the songs of the account. This page never does.
  expect(songsAsked.length).toBeGreaterThan(0);
  expect(songsAsked.filter((url) => url.startsWith(webLabUrl))).toEqual([]);
});
