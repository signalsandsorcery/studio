/** Somebody who was never here: a song is open, a part sounds, and the song is still there after signing in. */
import type { Page } from '@playwright/test';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { apiReady, project, tracks } from '../flows/studio-page';

type Web = { electronAPI: { binding: { listProjects(): Promise<{ projects: { id: string; name: string }[] }> } } };
const BASS = '@signalsandsorcery/bass-generator';
const parts = async (page: Page) => (await tracks(page, BASS)).map(({ name }) => name);
const songs = (page: Page) => page.evaluate(async () => (await (window as unknown as Web).electronAPI.binding.listProjects()).projects.map(({ id }) => id));

/** The page with a sign-in service that lets anybody in at once, and a server on which the account has these songs. */
async function studio(page: Page, address: string, onServer: { id: string; title: string }[] = []): Promise<void> {
  const origin = new URL(address).origin;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/studio')) return route.continue();
    if (url.pathname === '/s/_/config.json') return route.fulfill({ json: { clerk: { scriptUrl: '/clerk-fixture.js', publishableKey: 'fixture' } } });
    if (url.pathname === '/clerk-fixture.js') {
      return route.fulfill({ contentType: 'application/javascript', body: `
        let changed = () => {};
        const be = id => { id ? localStorage.setItem('fixture', id) : localStorage.removeItem('fixture'); window.Clerk.user = id ? { id } : null; changed(); };
        window.Clerk = {
          async load() { const id = localStorage.getItem('fixture'); this.user = id ? { id } : null; },
          addListener(fn) { changed = fn; },
          session: { getToken: async () => window.Clerk.user?.id },
          openSignIn: () => be('anna'),
          signOut: async () => be(null),
        };` });
    }
    if (url.pathname === '/v1/me') return route.fulfill({ json: { id: 'anna', email: 'anna@example.com', tier: 'free' } });
    if (url.pathname === '/v1/studio/projects' && route.request().method() === 'GET') return route.fulfill({ json: { projects: onServer } });
    return route.fulfill({ status: 503, json: {} });
  });
  await page.goto(address);
  await apiReady(page);
}

/** Describes the scene and makes a bass part, as a newcomer does. */
async function firstPart(page: Page): Promise<void> {
  const description = page.locator('[data-testid="contract-description-input"], [placeholder^="Describe your scene"]').first();
  await description.click();
  await page.keyboard.type('Warm lofi');
  await page.keyboard.press('Enter');
  const bass = page.getByTestId('accordion-section-bass');
  // Until the description is saved, Add Track leads back to it; the Drums panel says when that is.
  await expect(page.getByTestId('accordion-section-drums').getByRole('button', { name: 'Import Track' })).toBeEnabled({ timeout: 20_000 });
  await bass.getByRole('button', { name: 'Add Bassline' }).click();
  await expect(bass.getByTestId('sdk-track-row-wrapper')).toHaveCount(1);
  await bass.getByTestId('sdk-prompt-input').first().fill('round and slow');
  await bass.getByTestId('sdk-generate-button').first().click();
}

test('a visitor is in a song at once, and hears that a new part waits behind its M', async ({ webContext, webLabUrl }) => {
  const page = await webContext.newPage();
  await studio(page, webLabUrl);
  await expect(page.getByTestId('project-binding-modal')).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByTestId('signup-gate-modal')).toHaveCount(0);
  await expect.poll(async () => (await songs(page)).length, { timeout: 15_000 }).toBe(1);
  await firstPart(page);
  const said = page.getByTestId('browser-toast-item');
  await expect(said.filter({ hasText: 'Made. Tap M to hear it.' })).toBeVisible({ timeout: 20_000 });
  await expect(said.filter({ hasText: 'These notes are an example' })).toBeVisible();
  expect((await parts(page))[0]).toBe('Bass 1');
  // Another page of the same browser opens that song and makes no second one.
  await page.reload();
  await apiReady(page);
  await expect.poll(async () => (await parts(page))[0]).toBe('Bass 1');
  expect(await songs(page)).toHaveLength(1);
});

test('whoever signs in from that page has the song in the own list, and the next visitor does not', async ({ webContext, webLabUrl }) => {
  const page = await webContext.newPage();
  await studio(page, webLabUrl, [{ id: 'hers', title: 'From the server' }]);
  await expect.poll(async () => (await songs(page)).length, { timeout: 15_000 }).toBe(1);
  await firstPart(page);
  await expect.poll(async () => (await parts(page))[0], { timeout: 20_000 }).toBe('Bass 1');
  const [mine] = await songs(page), prompt = (await project(page)).scenes[0].contract_prompt;
  expect(prompt).toBe('Warm lofi');

  const signedIn = page.waitForEvent('load');
  await page.getByRole('button', { name: 'Sign up / Sign in' }).click();
  await signedIn;
  await apiReady(page);
  await expect.poll(async () => (await parts(page))[0], { timeout: 20_000 }).toBe('Bass 1');
  expect((await project(page)).scenes[0].contract_prompt).toBe('Warm lofi');
  expect((await songs(page)).sort()).toEqual(['hers', mine].sort());

  const signedOut = page.waitForEvent('load');
  await page.evaluate(() => (window as unknown as { __SAS_CLERK_LOGOUT__(): Promise<void> }).__SAS_CLERK_LOGOUT__());
  await signedOut;
  await apiReady(page);
  await expect.poll(async () => (await songs(page)).length, { timeout: 15_000 }).toBe(1);
  expect(await songs(page)).not.toContain(mine);
  expect(await parts(page)).toEqual([]);
});
