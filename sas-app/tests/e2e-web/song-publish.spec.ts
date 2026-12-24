/** Publish… in the Arranger: what is sent to the music site, the link, the list of the project's songs, and Take down. The site is this test's own. */
import { createHash } from 'node:crypto';
import type { Page } from '@playwright/test';
import { test, expect, type WebLabDiagnostics } from '../e2e-electron/fixtures/web-fixture';
import { launchStudio } from './helpers/studio-harness';

const BASS = '@signalsandsorcery/bass-generator';
const ID = 'abcdefghij012345';
type Lab = { electronAPI: {
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene?: string): Promise<unknown> };
  projectBinding: {
    getCurrentProject(): Promise<{ project: { id: string; activeSceneId: string } }>;
    createScene(name: string): Promise<{ success: boolean; sceneId: string }>;
  };
} };
interface Manifest {
  requiredFeatures: string[];
  assets: Record<string, { path: string; frames: number; sha256: string }>;
  song: { scenes: Record<string, { displayName: string; asset: string }> };
}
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

/** The test's own site refused these requests on purpose. Takes exactly them back; any other refusal still fails the test. */
function asked(diagnostics: WebLabDiagnostics, path: string, status: number): void {
  const mine = diagnostics.httpErrors.filter((error) => new URL(error.url).pathname === path && error.status === status);
  expect(mine).toHaveLength(1);
  diagnostics.httpErrors.splice(diagnostics.httpErrors.indexOf(mine[0]), 1);
  // Both browsers log the refused request once as well.
  const logged = diagnostics.consoleErrors.findIndex((text) => text.startsWith('Failed to load resource') && text.includes(String(status)));
  if (logged >= 0) diagnostics.consoleErrors.splice(logged, 1);
}

/** Two scenes with a bass, arranged one after the other, and the dialog open. */
async function open(page: Page, url: string, signedIn = true): Promise<void> {
  if (signedIn) await page.addInitScript(() => { Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async () => 'generated-session' }); });
  await launchStudio(page, { url, e2eTestMode: true });
  await page.evaluate(async (bass) => {
    const { pluginHost, projectBinding } = (window as unknown as Lab).electronAPI;
    const first = (await projectBinding.getCurrentProject()).project.activeSceneId;
    const { sceneId: second } = await projectBinding.createScene('Drop');
    for (const [scene, pitch] of [[first, 40], [second, 45]] as const) {
      const { id } = await pluginHost.invoke(bass, 'createTrack', [{ name: 'Low' }], scene) as { id: string };
      await pluginHost.invoke(bass, 'writeMidiClip', [id, { notes: [0, 4, 8, 12].map((startBeat) => ({ pitch, velocity: 110, startBeat, durationBeats: 2 })) }], scene);
    }
  }, BASS);
  await page.getByRole('button', { name: 'Show arranger' }).click();
  await page.getByTestId('arrangement-start').click();
  await page.getByTestId('arrangement-publish').click();
}

function read({ bytes }: Sent): { manifest: Manifest; files: Map<string, Buffer> } {
  const files = new Map<string, Buffer>();
  for (let at = 0; bytes.readUInt32LE(at) === 0x04034b50;) {
    const [size, name] = [bytes.readUInt32LE(at + 18), bytes.readUInt16LE(at + 26)];
    files.set(bytes.subarray(at + 30, at + 30 + name).toString(), bytes.subarray(at + 30 + name, at + 30 + name + size));
    at += 30 + name + size;
  }
  return { files, manifest: JSON.parse(files.get('manifest.json')!.toString()) as Manifest };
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
  const { manifest, files } = read(seen.songs[0]);
  const scenes = Object.values(manifest.song.scenes);
  expect(scenes.length).toBeGreaterThanOrEqual(3);
  expect(scenes.map(({ displayName }) => displayName)).toContain('Drop');
  for (const { path, sha256 } of Object.values(manifest.assets)) expect(createHash('sha256').update(files.get(path)!).digest('hex')).toBe(sha256);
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
