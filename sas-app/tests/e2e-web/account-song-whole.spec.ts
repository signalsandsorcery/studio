/**
 * A song in the account, in two browsers: what the first one stores, the second one opens, with every track. Each commit
 * replaces the whole song in the account, so a new tempo must not store it without its tracks.
 */
import type { BrowserContext, Page } from '@playwright/test';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';

type Answer = { success: boolean; projectId?: string; error?: string };
type Lab = {
  electronAPI: {
    binding: {
      newProject(song: { name: string }): Promise<Answer>;
      openProject(id: string): Promise<Answer>;
      saveProject(): Promise<Answer & { filePath?: string }>;
    };
    projectBinding: {
      getCurrentProject(): Promise<{ project: { tempo?: number } | null }>;
      getTracks(): Promise<{ tracks: { name: string }[] }>;
      saveTempo(bpm: number): Promise<Answer>;
    };
    pluginHost: { invoke(pluginId: string, method: string, args: unknown[]): Promise<unknown> };
  };
};
type Song = { title: string; generation: number; last: Record<string, unknown> };

/** The account as far as these calls go: a commit replaces the whole song, and only on the generation it names. */
function account() {
  const songs = new Map<string, Song>();
  const detail = (id: string) => {
    const { title, generation, last } = songs.get(id)!;
    return { ...last, meta: { id, title, current_generation: generation, updated_at: '2027-01-02T00:00:00Z' } };
  };
  const answer = (method: string, path: string, body: Record<string, unknown>): { status?: number; json: unknown } => {
    const [, id, commit] = /^\/v1\/studio\/projects(?:\/([^/]+))?(\/commit)?$/.exec(path) ?? [];
    if (!id && method === 'POST') {
      const made = `cloud-${songs.size + 1}`;
      songs.set(made, { title: String(body.title), generation: 1, last: {} });
      return { status: 201, json: detail(made) };
    }
    if (!id) return { json: { projects: [...songs.keys()].map((key) => detail(key).meta) } };
    const song = songs.get(id);
    if (!song) return { status: 404, json: {} };
    if (!commit) return { json: detail(id) };
    if (body.expected_generation !== song.generation) return { status: 409, json: {} };
    Object.assign(song, { generation: song.generation + 1, last: body });
    return { json: { generation: song.generation } };
  };
  return { songs, answer };
}

async function signedIn(context: BrowserContext, lab: string, cloud: ReturnType<typeof account>): Promise<Page> {
  const page = await context.newPage();
  const origin = new URL(lab).origin;
  await page.route('**/*', (route) => {
    const request = route.request();
    const { origin: from, pathname } = new URL(request.url());
    if (from !== origin) return route.abort();
    if (pathname.startsWith('/lab')) return route.continue();
    if (pathname === '/s/_/config.json') return route.fulfill({ json: { clerk: { scriptUrl: '/fixture.js', publishableKey: 'fixture' } } });
    if (pathname === '/fixture.js') {
      return route.fulfill({ contentType: 'application/javascript', body: `window.Clerk = {
        async load() { this.user = { id: 'alice' }; }, addListener() {}, session: { getToken: async () => 'alice' }, signOut: async () => {} };` });
    }
    if (pathname === '/v1/me') return route.fulfill({ json: { id: 'alice', plan: 'free' } });
    if (pathname.startsWith('/v1/studio/projects')) return route.fulfill(cloud.answer(request.method(), pathname, (request.postDataJSON() ?? {}) as Record<string, unknown>));
    return route.fulfill({ status: 503, json: {} });
  });
  await page.addInitScript(() => { (window as unknown as { __E2E_TEST_MODE__: boolean }).__E2E_TEST_MODE__ = true; });
  await page.goto(lab);
  await page.waitForFunction(() => Boolean((window as unknown as Partial<Lab>).electronAPI?.binding), undefined, { timeout: 30_000 });
  return page;
}
const tracks = (page: Page): Promise<string[]> =>
  page.evaluate(async () => (await (window as unknown as Lab).electronAPI.projectBinding.getTracks()).tracks.map(({ name }) => name));

test('account: a new tempo keeps the tracks of the song for the next browser @web', async ({ webContext, webLabUrl, browser }) => {
  test.setTimeout(120_000);
  const cloud = account();
  const first = await signedIn(webContext, webLabUrl, cloud);
  const id = await first.evaluate(async () => {
    const { electronAPI: api } = window as unknown as Lab;
    const made = await api.binding.newProject({ name: 'Whole' });
    if (!made.success || !made.projectId) throw new Error(made.error ?? 'no song');
    for (const name of ['Low', 'High']) await api.pluginHost.invoke('@signalsandsorcery/synth-generator', 'createTrack', [{ name, meta: { presetId: 'bass-funky-pluck' } }]);
    return made.projectId;
  });
  expect(cloud.songs.has(id), 'the song is in the account').toBe(true);
  expect((await tracks(first)).sort()).toEqual(['High', 'Low']);
  expect(await first.evaluate(() => (window as unknown as Lab).electronAPI.binding.saveProject())).toMatchObject({ success: true, filePath: 'Cloud' });
  const saved = cloud.songs.get(id)!.generation;
  expect(await first.evaluate(() => (window as unknown as Lab).electronAPI.projectBinding.saveTempo(97))).toMatchObject({ success: true });
  await expect.poll(() => cloud.songs.get(id)!.generation, { message: 'the tempo is stored in the account' }).toBe(saved + 1);

  const other = await browser.newContext();
  try {
    const second = await signedIn(other, webLabUrl, cloud);
    expect(await second.evaluate((song) => (window as unknown as Lab).electronAPI.binding.openProject(song), id)).toMatchObject({ success: true });
    expect((await tracks(second)).sort(), 'every track is there in another browser').toEqual(['High', 'Low']);
    expect((await second.evaluate(() => (window as unknown as Lab).electronAPI.projectBinding.getCurrentProject())).project?.tempo).toBe(97);
  } finally {
    await other.close();
  }
});

test('account: Save over a newer version in the account says on the page that only this browser has it @web', async ({ webContext, webLabUrl }) => {
  test.setTimeout(60_000);
  const cloud = account();
  const page = await signedIn(webContext, webLabUrl, cloud);
  const id = await page.evaluate(async () => (await (window as unknown as Lab).electronAPI.binding.newProject({ name: 'Twice' })).projectId!);
  await expect(page.getByTestId('master-fx-toggle')).toBeVisible();
  cloud.songs.get(id)!.generation += 1; // saved in another browser
  await page.keyboard.press('ControlOrMeta+s');
  const words = page.getByText(/newer version of this song/);
  await expect(words).toContainText('use Save As');
  await expect(page.getByText('Saved in this browser only')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save As…' })).toBeVisible();
  await expect(page.getByText(/^Saved to /)).toHaveCount(0);
  expect(cloud.songs.get(id)!.last, 'the newer version was not replaced').toEqual({});

  // The way out that it names: this version becomes a song of its own in the account.
  page.once('dialog', (question) => void question.accept('Mine too'));
  await page.getByRole('button', { name: 'Save As…' }).click();
  await expect.poll(() => [...cloud.songs.values()].map(({ title, generation }) => `${title} ${generation}`)).toEqual(['Twice 2', 'Mine too 2']);
  await expect(page.getByText(/^Saved to Cloud/)).toBeVisible();
  expect(cloud.songs.get(id)!.last, 'still not replaced').toEqual({});
});

test('account: a newer version there and unsaved changes here are asked about in the list of songs @web', async ({ webContext, webLabUrl }) => {
  test.setTimeout(90_000);
  const cloud = account();
  const page = await signedIn(webContext, webLabUrl, cloud);
  const id = await page.evaluate(async () => {
    const { electronAPI: api } = window as unknown as Lab;
    const made = (await api.binding.newProject({ name: 'Two places' })).projectId!;
    const add = (name: string): Promise<unknown> => api.pluginHost.invoke('@signalsandsorcery/synth-generator', 'createTrack', [{ name, meta: { presetId: 'bass-funky-pluck' } }]);
    await add('Low');
    await api.binding.saveProject();
    await add('Not saved');
    await api.binding.newProject({ name: 'Other' });
    return made;
  });
  cloud.songs.get(id)!.generation += 1; // saved in another browser
  await page.getByTitle('Project options').click();
  await page.getByTestId('project-menu-open').click();
  await page.locator('.project-selector-row').filter({ hasText: 'Two places' }).getByText('Two places').click();
  const question = page.getByRole('dialog', { name: /Two versions of/ });
  await expect(question).toContainText('changes that were not saved to your account');
  await question.getByRole('button', { name: 'Open the one from this browser' }).click();
  await expect(question).toHaveCount(0);
  await expect.poll(() => tracks(page)).toEqual(['Low', 'Not saved']);
});
