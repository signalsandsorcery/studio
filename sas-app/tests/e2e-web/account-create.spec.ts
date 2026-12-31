/** Create and Fills: what the model is sent through the account and what comes of its answer, and Fills without an account. The gateway is this test's own. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openPanel } from '../flows/studio-page';
import { launchStudio } from './helpers/studio-harness';

const DRUMS = '@signalsandsorcery/drum-generator';
const SYNTH = '@signalsandsorcery/synth-generator';
type Note = { pitch: number; velocity: number; startBeat: number; durationBeats: number };
type Lab = { electronAPI: { pluginHost: { invoke<T>(plugin: string, method: string, args?: unknown[], scene?: string): Promise<T> } } };
type Sent = { messages: { role: string; content: string }[] };
const note = (pitch: number, startBeat: number, durationBeats = 0.25): Note => ({ pitch, velocity: 100, startBeat, durationBeats });
const invoke = <T>(page: Page, plugin: string, method: string, args: unknown[] = [], scene?: string): Promise<T> =>
  page.evaluate(([p, m, a, s]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(p, m, a as unknown[], s as string | undefined), [plugin, method, args, scene] as const) as Promise<T>;

/** A signed-in page whose every request to the model is kept and answered with `reply`. */
async function signedIn(page: Page, webLabUrl: string, reply: (prompt: string, count: number) => object | Promise<object>): Promise<string[]> {
  const prompts: string[] = [];
  await page.route(/\/v1\//, async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/v1/me') return route.fulfill({ json: { id: 'tester', plan: 'free' } });
    if (pathname !== '/v1/gemini/chat/completions') return route.fulfill({ json: {} });
    expect(route.request().headers().authorization).toBe('Bearer generated-session');
    const prompt = (route.request().postDataJSON() as Sent).messages.find(({ role }) => role === 'user')?.content ?? '';
    prompts.push(prompt);
    return route.fulfill({ json: { choices: [{ message: { content: JSON.stringify(await reply(prompt, prompts.length)) } }] } });
  });
  await page.addInitScript(() => { Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async () => 'generated-session' }); });
  await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  return prompts;
}

async function kick(page: Page): Promise<{ id: string; sceneId: string }> {
  const track = await invoke<{ id: string; sceneId: string }>(page, DRUMS, 'createTrack', [{ name: 'Kick', role: 'kicks' }]);
  await invoke(page, DRUMS, 'writeMidiClip', [track.id, { notes: [note(60, 0), note(60, 2.75), note(60, 8)] }]);
  return track;
}

test('account-create: Create sends the notes of the other parts and keeps the answer @web', async ({ page, webLabUrl }) => {
  const prompts = await signedIn(page, webLabUrl, () => ({ notes: [note(40, 0, 1), note(43, 2.75, 1)] }));
  const { sceneId } = await kick(page);
  const bass = await invoke<{ id: string }>(page, SYNTH, 'createTrack', [{ name: 'Low', role: 'bass' }]);
  await openPanel(page, 'synths');
  const section = page.getByTestId('accordion-section-synths');
  await section.locator('textarea:visible,input[placeholder*="Describe"]:visible').first().fill('follow the kick');
  await section.getByTestId('sdk-generate-button').first().click();
  await expect.poll(async () => (await invoke<{ notes: Note[] }>(page, SYNTH, 'readMidiNotes', [bass.id], sceneId)).notes.map(({ startBeat }) => startBeat)).toEqual([0, 2.75]);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('User request: "follow the kick"');
  expect(prompts[0]).toContain('RHYTHM ANCHORS');
  expect(prompts[0]).toContain('{"pitch":60,"startBeat":2.75,"durationBeats":0.25,"velocity":100}');
});

test('account-create: the model hears what kind of sound a synth part asks for, and the page API gets its answer @web', async ({ page, webLabUrl }) => {
  const prompts = await signedIn(page, webLabUrl, () => ({ notes: [note(60, 0, 1)] }));
  const { id, sceneId } = await invoke<{ id: string; sceneId: string }>(page, SYNTH, 'createTrack', [{ name: 'Keys', role: 'lead' }]);
  await openPanel(page, 'synths');
  const section = page.getByTestId('accordion-section-synths');
  await section.locator('textarea:visible,input[placeholder*="Describe"]:visible').first().fill('a warm piano ballad');
  await section.getByTestId('sdk-generate-button').first().click();
  await expect.poll(async () => (await invoke<{ notes: Note[] }>(page, SYNTH, 'readMidiNotes', [id], sceneId)).notes.length).toBe(1);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('Classified preset category: Pianos');

  const answer = await page.evaluate(() => (window as unknown as { electronAPI: { gateway: { geminiChatCompletion(request: object): Promise<unknown> } } })
    .electronAPI.gateway.geminiChatCompletion({ messages: [{ role: 'user', content: 'asked by a script' }] }));
  expect(prompts[1]).toBe('asked by a script');
  expect(JSON.stringify(answer)).toContain('durationBeats');
});

test('account-create: Stop cuts the request to the model off, and the track keeps its notes @web', async ({ page, webLabUrl }) => {
  await signedIn(page, webLabUrl, () => ({ notes: [] }));
  // The model thinks for ever.
  let asked = 0;
  await page.route(/\/v1\/gemini\/chat\/completions/, () => { asked += 1; });
  const cutOff: string[] = [];
  page.on('requestfailed', (request) => { if (request.url().includes('/v1/gemini/')) cutOff.push(request.failure()?.errorText ?? ''); });
  const { id, sceneId } = await kick(page);
  await openPanel(page, 'drums');
  const row = page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${id}"]`);
  await row.getByPlaceholder(/describe/i).fill('busier');
  await row.getByTestId('sdk-generate-button').click();
  await page.getByTestId('track-regenerate-confirm-confirm').click();
  await expect.poll(() => asked).toBe(1);
  await row.getByTestId('sdk-stop-generating').click();
  await expect.poll(() => cutOff.length, { message: 'the service sees it' }).toBe(1);
  await expect(row.getByTestId('sdk-generate-button')).toBeEnabled();
  expect((await invoke<{ notes: Note[] }>(page, DRUMS, 'readMidiNotes', [id], sceneId)).notes.map(({ startBeat }) => startBeat)).toEqual([0, 2.75, 8]);
  expect(asked, 'nothing asks again').toBe(1);
});

test('account-create: three fills answer the groove, differ from one another and stay after a reload @web', async ({ page, webLabUrl }) => {
  const prompts = await signedIn(page, webLabUrl, (_, count) => ({
    name: `Rush ${count}`, lengthBars: 1, parts: [{ role: 'kicks', notes: [note(60, 0), note(60, 15), note(60, 15.5)] }],
  }));
  const { id, sceneId } = await kick(page);
  await openPanel(page, 'drums');
  await page.getByTestId('drum-fills-cta').click();
  const rows = page.locator('[data-testid^="drum-fill-row-"]');
  await expect(rows).toHaveCount(3);
  expect(prompts).toHaveLength(3);
  expect(prompts[0]).toMatch(/"?startBeat"?:\s*2\.75/);
  expect(prompts[2]).toContain('Rush 2');
  const tracks = await invoke<{ id: string; altGroupId?: string }[]>(page, DRUMS, 'getPluginTracks', [], sceneId);
  const fills = tracks.filter((track) => track.id !== id);
  expect(fills).toHaveLength(3);
  expect(new Set(fills.map(({ altGroupId }) => altGroupId)).size, 'one group, so one plays each time round').toBe(1);
  expect(fills[0].altGroupId).toBeTruthy();
  for (const fill of fills) {
    // Only the last bar: the note the model put on the first beat is taken out.
    expect((await invoke<{ notes: Note[] }>(page, DRUMS, 'readMidiNotes', [fill.id], sceneId)).notes.map(({ startBeat }) => startBeat)).toEqual([15, 15.5]);
  }
  await page.reload();
  await openPanel(page, 'drums');
  await expect(rows).toHaveCount(3);
});

test('account-create: without an account the built-in fills play over the last bar, each its own @web', async ({ page }) => {
  await launchStudio(page, { e2eTestMode: true });
  const { id, sceneId } = await kick(page);
  await openPanel(page, 'drums');
  await page.getByTestId('drum-fills-cta').click();
  await expect(page.locator('[data-testid^="drum-fill-row-"]')).toHaveCount(3);
  const fills = (await invoke<{ id: string }[]>(page, DRUMS, 'getPluginTracks', [], sceneId)).filter((track) => track.id !== id);
  const starts = await Promise.all(fills.map(async (fill) => (await invoke<{ notes: Note[] }>(page, DRUMS, 'readMidiNotes', [fill.id], sceneId)).notes.map(({ startBeat }) => startBeat)));
  expect(starts.flat().every((at) => at >= 12 && at < 16)).toBe(true);
  expect(new Set(starts.map(String)).size).toBe(3);
});

/** A signed-in page as a musician has it, with the sign-in screen that the test mode of the others leaves out. */
async function asMusician(page: Page, webLabUrl: string, answer: (path: string, signIn: string) => { status?: number; json: object }): Promise<string[]> {
  const asked: string[] = [];
  await page.route(/\/v1\//, (route) => {
    const { pathname } = new URL(route.request().url());
    const signIn = route.request().headers().authorization ?? '';
    asked.push(`${pathname} ${signIn}`);
    return route.fulfill(answer(pathname, signIn));
  });
  await page.addInitScript(() => { Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async (renew?: boolean) => (renew ? 'new-session' : 'old-session') }); });
  await launchStudio(page, { url: webLabUrl });
  return asked;
}
/** The service's refusals that a test asked for, and what the browser and Studio print about them, are no fault of the page. Any other one still is. */
function expectRefusals(seen: { httpErrors: { url: string; status: number }[]; consoleErrors: string[] }, status: number): void {
  const others = seen.httpErrors.filter((one) => one.status !== status || !new URL(one.url).pathname.startsWith('/v1/'));
  expect(others.length).toBeLessThan(seen.httpErrors.length);
  seen.httpErrors.splice(0, seen.httpErrors.length, ...others);
  const said = new RegExp(`status of ${status} |Studio API ${status} on /v1/`);
  seen.consoleErrors.splice(0, seen.consoleErrors.length, ...seen.consoleErrors.filter((text) => !said.test(text)));
}
const askModel = (page: Page) => page.evaluate(() => (window as unknown as { electronAPI: { gateway: { geminiChatCompletion(request: object): Promise<{ success: boolean }> } } })
  .electronAPI.gateway.geminiChatCompletion({ messages: [{ role: 'user', content: 'x' }] }));

test('account-create: a service that is down keeps nobody out of their songs @web', async ({ page, webLabUrl, diagnostics }) => {
  const asked = await asMusician(page, webLabUrl, () => ({ status: 503, json: {} }));
  await expect.poll(() => asked.some((one) => one.startsWith('/v1/me '))).toBe(true);
  await expect(page.getByTestId('accordion-header-scenes').first()).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(page.getByTestId('signup-gate-modal')).toHaveCount(0);
  expectRefusals(diagnostics, 503);
});

test('account-create: a sign-in that ran out is renewed unseen, and asked for when that fails @web', async ({ page, webLabUrl, diagnostics }) => {
  let over = false;
  const asked = await asMusician(page, webLabUrl, (path, signIn) => {
    if (path === '/v1/me') return { json: { id: 'tester', email: 'tester', plan: 'free' } };
    return over || signIn !== 'Bearer new-session' ? { status: 401, json: {} } : { json: { choices: [] } };
  });
  await expect.poll(() => asked.some((one) => one.startsWith('/v1/me '))).toBe(true);
  expect(await askModel(page)).toMatchObject({ success: true });
  await expect(page.getByTestId('signup-gate-modal')).toHaveCount(0);
  over = true;
  expect(await askModel(page)).toMatchObject({ success: false });
  await expect(page.getByTestId('signup-gate-modal')).toHaveAttribute('data-variant', 'reauth');
  await expect(page.getByText('Session Expired').first()).toBeVisible();
  expectRefusals(diagnostics, 401);
});

test('account-create: a used-up allowance says how much was used, and how to get more @web', async ({ page, webLabUrl, diagnostics }) => {
  await signedIn(page, webLabUrl, () => ({}));
  await page.route('**/v1/gemini/chat/completions', (route) => route.fulfill({
    status: 429, json: { detail: { error: 'limit', message: 'Used up.', tier: 'free', daily_used: 81000, daily_limit: 80000, monthly_used: 90000, monthly_limit: 900000 } },
  }));
  expect(await askModel(page)).toMatchObject({ success: false, error: 'Used up.' });
  await expect(page.getByText('Daily Token Limit Reached')).toBeVisible();
  await expect(page.getByText(/81,000 of 80,000 daily tokens/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Upgrade to Paid' })).toBeVisible();
  expectRefusals(diagnostics, 429);
});

test('account-create: a plan bought in another tab counts when the musician comes back @web', async ({ page, webLabUrl }) => {
  const asked = await asMusician(page, webLabUrl, () => ({ json: { id: 'tester', email: 'tester', plan: 'free' } }));
  const profiles = () => asked.filter((one) => one.startsWith('/v1/me ')).length;
  await expect.poll(profiles).toBeGreaterThan(0);
  const before = profiles();
  await page.evaluate(() => { window.dispatchEvent(new Event('blur')); });
  await page.waitForTimeout(5500);
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
  await expect.poll(profiles).toBeGreaterThan(before);
});

for (const [name, width, height] of [['a wide window', 1440, 900], ['a phone', 390, 844]] as const) {
  test(`account-create: while Drums or Synths makes a part, Create waits in both, on ${name} @web`, async ({ page, webLabUrl }) => {
    await page.setViewportSize({ width, height });
    let answer = (): void => undefined;
    const prompts = await signedIn(page, webLabUrl, () => new Promise((done) => { answer = () => done({ role: 'kick', notes: [note(60, 0)] }); }));
    for (const plugin of [DRUMS, SYNTH]) await invoke(page, plugin, 'createTrack', [{ name: 'New' }]);
    const parts = Object.fromEntries((['drums', 'synths'] as const).map((panel) => {
      const section = page.getByTestId(`accordion-section-${panel}`);
      return [panel, { words: section.getByTestId('sdk-prompt-input').first(), create: section.getByTestId('sdk-generate-button').first(), stop: section.getByTestId('sdk-stop-generating').first() }];
    }));
    for (const panel of ['drums', 'synths']) {
      await openPanel(page, panel);
      await parts[panel]!.words.fill('one note');
      await expect(parts[panel]!.create).toBeEnabled();
    }
    for (const [made, other] of [['drums', 'synths'], ['synths', 'drums']] as const) {
      await openPanel(page, made);
      const { length } = prompts;
      await parts[made]!.create.click();
      await expect.poll(() => prompts.length).toBe(length + 1);
      await openPanel(page, other);
      await expect(parts[other]!.create).toBeDisabled();
      await expect(parts[other]!.create).toHaveAttribute('title', 'Another part is being made. Wait until it is ready, or stop it.');
      await parts[other]!.words.press('Enter');
      if (made === 'drums') {
        await openPanel(page, made);
        await parts[made]!.stop.click();
      } else answer();
      await openPanel(page, other);
      await expect(parts[other]!.create).toBeEnabled({ timeout: 15_000 });
      expect(prompts, 'Enter asked for nothing').toHaveLength(length + 1);
    }
  });
}
