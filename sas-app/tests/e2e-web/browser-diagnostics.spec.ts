import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { launchStudio, mockGeminiContract } from './helpers/studio-harness';

test('developer diagnostics report silent Preview automatically and stop on opt-out', async ({ webContext, webLabUrl }) => {
  const page = await webContext.newPage();
  const batches: Array<{ session: string; events: Array<{ kind: string; value: number; seq: number }> }> = [];
  const origin = new URL(webLabUrl).origin;
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/studio')) return route.continue();
    if (url.pathname === '/v1/me') {
      return route.fulfill({ json: {
        id: 'fixture-user', clerk_user_id: 'fixture-subject', plan: 'free',
        email: 'private@example.invalid', studio_diagnostics_enabled: true,
      } });
    }
    if (url.pathname === '/v1/studio/diagnostics') {
      expect(route.request().headers().authorization).toBe('Bearer generated-session');
      batches.push(route.request().postDataJSON());
      return route.fulfill({ status: batches.length === 1 ? 503 : 204 });
    }
    return route.fulfill({ json: {} });
  });
  await mockGeminiContract(page, { bars: 4, chords: ['Em', 'C', 'G', 'D'] });
  await page.addInitScript(() => {
    Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async () => 'generated-session' });
    // Simulate a muted output bus without changing the Preview button or player.
    const connect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (this: AudioNode, target: AudioNode, ...args: number[]) {
      if (target instanceof AudioDestinationNode && this instanceof GainNode) this.gain.value = 0;
      return Reflect.apply(connect, this, [target, ...args]);
    } as typeof connect;
  });

  await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  const menu = page.getByRole('button', { name: 'Account menu' });
  await menu.click();
  const toggle = page.getByRole('checkbox', { name: /Share diagnostics/ });
  await expect(toggle).not.toBeChecked();
  expect(batches).toHaveLength(0);
  await toggle.check();
  await menu.click();
  await page.getByTestId('contract-description-input').fill('4 bars private-fixture funk 108 bpm');
  await page.getByTestId('contract-description-submit').click();
  await expect(page.getByTestId('chord-beat-0-0')).toHaveText('E:min');
  await page.getByTestId('chord-preview-button').click();
  const kinds = () => batches.slice(1).flatMap(batch => batch.events.map(event => event.kind));
  await expect.poll(kinds).toEqual(expect.arrayContaining([
    'session', 'contract_submit', 'api_duration', 'preview_click', 'preview_start', 'preview_silent',
  ]));
  expect(batches[1].events[0]).toEqual(batches[0].events[0]);
  expect(new Set(batches.map(batch => batch.session)).size).toBe(1);
  expect(JSON.stringify(batches)).not.toMatch(/private|fixture|generated-session|@/);
  for (const batch of batches) {
    expect(Object.keys(batch).sort()).toEqual(['events', 'session']);
    for (const event of batch.events) {
      expect(Object.keys(event).sort()).toEqual(['at', 'kind', 'seq', 'value']);
    }
  }
  await menu.click();
  await toggle.uncheck();
  const count = batches.length;
  await page.evaluate(() => window.dispatchEvent(new ErrorEvent('error', { message: 'private' })));
  await page.waitForTimeout(1400);
  expect(batches).toHaveLength(count);
});

test('ordinary signed-in accounts cannot enable diagnostics', async ({ webContext, webLabUrl }) => {
  const page = await webContext.newPage();
  const origin = new URL(webLabUrl).origin;
  let uploads = 0;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/studio')) return route.continue();
    if (url.pathname === '/v1/studio/diagnostics') uploads++;
    if (url.pathname === '/v1/me') {
      return route.fulfill({ json: { id: 'ordinary', plan: 'free' } });
    }
    return route.fulfill({ json: {} });
  });
  await page.addInitScript(() => {
    sessionStorage.setItem('sas-web-diagnostics:ordinary', 'on');
    Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async () => 'generated-session' });
  });
  await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  await page.getByRole('button', { name: 'Account menu' }).click();
  await expect(page.getByRole('button', { name: 'Logout' })).toBeVisible();
  await expect(page.getByText('Share diagnostics')).toHaveCount(0);
  expect(uploads).toBe(0);
});
