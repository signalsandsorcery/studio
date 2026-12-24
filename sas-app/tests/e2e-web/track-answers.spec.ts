/** What a track says when a step failed or has nothing to show, where it says it, and that nothing is lost by it. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openPanel, SYNTH } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { launchStudio } from './helpers/studio-harness';

type Lab = { electronAPI: { pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[]): Promise<T> } } };
const invoke = <T>(page: Page, method: string, ...args: unknown[]): Promise<T> => page.evaluate(
  ([plugin, name, list]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(plugin, name, list), [SYNTH, method, args] as const) as Promise<T>;
const NOTE = { pitch: 60, startBeat: 0, durationBeats: 4, velocity: 100 };
const pitches = async (page: Page, id: string): Promise<number[]> =>
  (await invoke<{ notes: { pitch: number }[] }>(page, 'readMidiNotes', id)).notes.map(({ pitch }) => pitch);

/** A track with one note, its row on the screen. */
async function lead(page: Page) {
  const { id } = await invoke<{ id: string }>(page, 'createTrack', { name: 'Lead', role: 'lead' });
  await invoke(page, 'writeMidiClip', id, { notes: [NOTE] });
  await openPanel(page, 'synths');
  const row = page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${id}"]`);
  await expect(row).toBeVisible();
  return { id, row };
}

test('track-answers: a Create that failed is marked on its row with the reason, the notes stay, and the next one clears it @web', async ({ page, webLabUrl, diagnostics }) => {
  let down = true;
  await page.route(/\/v1\//, (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/v1/me') return route.fulfill({ json: { id: 'tester', plan: 'free' } });
    if (pathname !== '/v1/gemini/chat/completions') return route.fulfill({ json: {} });
    return down ? route.fulfill({ status: 503, json: { error: 'down' } })
      : route.fulfill({ json: { choices: [{ message: { content: JSON.stringify({ notes: [{ ...NOTE, pitch: 67 }] }) } }] } });
  });
  await page.addInitScript(() => { Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async () => 'generated-session' }); });
  await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  const { id, row } = await lead(page);
  await row.getByTestId('sdk-prompt-input').fill('a warm lead');
  const create = async (): Promise<void> => {
    await row.getByTestId('sdk-generate-button').click();
    // The track has notes: Studio asks before it replaces them.
    const confirm = page.locator('[data-testid*=regenerate-confirm][data-testid$=overlay]').first();
    if (await confirm.waitFor({ timeout: 1500 }).then(() => true, () => false)) {
      await confirm.getByRole('button', { name: /confirm|replace|continue|yes|create|regenerate/i }).first().click();
    }
  };
  await create();
  const mark = row.getByTestId('sdk-error-indicator');
  await expect(mark).toBeVisible({ timeout: 20_000 });
  const reason = await mark.getAttribute('title');
  expect(reason, 'in words, not a number or a name of the code').toMatch(/^[A-Z][^{}]{15,}\.$/);
  expect(await pitches(page, id), 'the notes it had').toEqual([60]);
  down = false;
  await create();
  await expect.poll(() => pitches(page, id)).toEqual([67]);
  await expect(mark).toHaveCount(0);
  // The refused request is this test's own.
  diagnostics.httpErrors.splice(0, diagnostics.httpErrors.length, ...diagnostics.httpErrors.filter(({ status }) => status !== 503));
  diagnostics.consoleErrors.splice(0, diagnostics.consoleErrors.length, ...diagnostics.consoleErrors.filter((text) => !/status of 503 |Studio API 503 on \/v1\//.test(text)));
});

test('track-answers: a freeze that failed says why in the Freeze tab, the track stays live, and the next one works @web', async ({ page }) => {
  test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the Grimoire Web build');
  await openNewProject(page, 'Freeze');
  const { id, row } = await lead(page);
  await row.getByTestId('sdk-plugin-button').click();
  await row.getByTestId('sdk-drawer-tab-freeze').click();
  // The disk is full when the rendered sound is written: to a file, or to the database where a browser has no files.
  await page.evaluate(() => {
    const full = () => new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    const { createWritable } = FileSystemFileHandle.prototype;
    const { put } = IDBObjectStore.prototype;
    FileSystemFileHandle.prototype.createWritable = async () => { throw full(); };
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
      if (this.name === 'wav') throw full();
      return put.apply(this, args);
    };
    Object.assign(window, { mend: () => {
      FileSystemFileHandle.prototype.createWritable = createWritable;
      IDBObjectStore.prototype.put = put;
    } });
  });
  const freeze = row.getByTestId('sdk-freeze-primary');
  await freeze.click();
  await expect(row.getByTestId('sdk-freeze-error')).toHaveText("Your browser's storage is full, so the track was not frozen. It plays live as before.");
  expect(await invoke<{ frozen: boolean }>(page, 'getTrackFreezeState', id)).toMatchObject({ frozen: false });
  expect(await pitches(page, id)).toEqual([60]);
  await page.evaluate(() => { (window as unknown as { mend(): void }).mend(); });
  await freeze.click();
  await expect.poll(async () => (await invoke<{ frozen: boolean }>(page, 'getTrackFreezeState', id)).frozen, { timeout: 20_000 }).toBe(true);
  await expect(row.getByTestId('sdk-freeze-error')).toHaveCount(0);
});

test('track-answers: the History tab of a new track says how it fills @web', async ({ page }) => {
  await openNewProject(page, 'History');
  const { row } = await lead(page);
  await row.getByTestId('sdk-plugin-button').click();
  await row.getByTestId('sdk-drawer-tab-history').click();
  await expect(row.getByTestId('sdk-history-empty')).toHaveText('No sounds yet — shuffle to build history.');
  await row.getByTestId('sdk-shuffle-button').click();
  await expect(row.getByTestId('sdk-history-entry').first()).toBeVisible();
  await expect(row.getByTestId('sdk-history-empty')).toHaveCount(0);
});
