import { expect, test } from '../e2e-electron/fixtures/web-fixture';

test('Web Clerk can be dismissed and retried, then shows the song again even when a sign-in event is missed', async ({ webContext, webLabUrl }) => {
  const page = await webContext.newPage();
  const origin = new URL(webLabUrl).origin;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/studio')) return route.continue();
    if (url.pathname === '/s/_/config.json') {
      return route.fulfill({ json: { clerk: { scriptUrl: '/clerk-fixture.js', publishableKey: 'fixture' } } });
    }
    if (url.pathname === '/clerk-fixture.js') {
      return route.fulfill({ contentType: 'application/javascript', body: `
        window.Clerk = {
          async load(options) {
            this.appearance = options?.appearance;
            if (sessionStorage.getItem('signedIn')) this.user = { id: 'fixture' };
          },
          addListener() {},
          session: { getToken: async () => window.Clerk.user?.id },
          openSignIn() {
            const dialog = document.createElement('dialog');
            dialog.style.background = this.appearance?.variables?.colorBackground;
            dialog.innerHTML = '<button>Dismiss Clerk</button><button>Finish Clerk</button>';
            dialog.onclick = e => {
              if (e.target.textContent === 'Finish Clerk') {
                sessionStorage.setItem('signedIn', 'true');
                this.user = { id: 'fixture' };
              }
              dialog.remove();
            };
            document.body.appendChild(dialog);
            dialog.showModal();
          }
        };
      ` });
    }
    if (url.pathname === '/v1/me') return route.fulfill({ json: { id: 'fixture', plan: 'free' } });
    if (url.pathname === '/v1/studio/projects') return route.fulfill({ json: { projects: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto(webLabUrl + '#/workstation');
  const signIn = page.getByRole('button', { name: 'Sign up / Sign in' });
  await signIn.click({ timeout: 8000 });
  await page.getByText('Dismiss Clerk').click();
  await expect(page.getByText('Waiting for browser login...')).toHaveCount(0, { timeout: 2000 });
  await signIn.click();
  await expect(page.locator('dialog')).toHaveCSS('background-color', 'rgb(12, 16, 22)');
  const loaded = page.waitForEvent('load');
  await page.getByText('Finish Clerk').click();
  await loaded;
  await expect(page.getByTestId('contract-description-input')).toBeVisible({ timeout: 7000 });
  await expect(page.getByTestId('project-binding-modal')).toHaveCount(0);
  await expect(page.getByTestId('signup-gate-modal')).toHaveCount(0);
  await expect(page).toHaveURL(/#\/workstation$/);
});

// With "noopener" a real browser's window.open returns null even when the tab opens, so the
// page must not call that "popup blocked". This is the fallback for a tab where Clerk's
// in-page dialog cannot load (here: its config is missing).
test('Web sign-in falls back to a new tab without claiming the pop-up was blocked @web', async ({ webContext, webLabUrl }) => {
  const origin = new URL(webLabUrl).origin;
  await webContext.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/studio')) return route.continue();
    if (url.pathname === '/sign-in') {
      return route.fulfill({ contentType: 'text/html', body: '<title>Sign in</title><h1>Gateway sign-in</h1>' });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  const page = await webContext.newPage();
  await page.goto(webLabUrl + '#/workstation');
  const signIn = page.getByRole('button', { name: 'Sign up / Sign in' });
  await expect(signIn).toBeVisible({ timeout: 8000 });

  const opened = webContext.waitForEvent('page');
  await signIn.click();
  const tab = await opened;
  // A tab opened with "noopener" has no address at all until its first navigation commits.
  await tab.waitForURL(url => url.pathname === '/sign-in');
  const address = new URL(tab.url());
  expect(address.origin + address.pathname).toBe(origin + '/sign-in');
  expect(address.searchParams.get('redirect_url')).toBe(page.url());
  // "noopener": the new tab has no way back to Studio's window.
  expect(await tab.evaluate(() => window.opener)).toBeNull();

  await expect(page.getByText('Sign-in opens in a new tab')).toBeVisible();
  await expect(page.getByTestId('signup-gate-login-error')).toHaveCount(0);
  await expect(page.getByText('Waiting for browser login...')).toHaveCount(0);
  await expect(signIn).toBeVisible();
});

test('Copy login link puts the sign-in address on the clipboard, and says so when it cannot @web', async ({ webContext, webLabUrl }) => {
  const page = await webContext.newPage();
  const origin = new URL(webLabUrl).origin;
  let stalled = false;
  await page.addInitScript(() => {
    const lab = window as unknown as { __copied: string[]; __refuseCopy?: boolean };
    lab.__copied = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => {
      if (lab.__refuseCopy) throw new DOMException('Write permission denied.', 'NotAllowedError');
      lab.__copied.push(text);
    } } });
  });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/studio')) return route.continue();
    if (url.pathname === '/s/_/config.json') {
      return route.fulfill({ json: { clerk: { scriptUrl: '/clerk-fixture.js', publishableKey: 'fixture' } } });
    }
    // The sign-in script fails at first, then stalls: its dialog does not come, so the page waits and offers the link.
    if (url.pathname === '/clerk-fixture.js') return stalled ? undefined : route.abort();
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto(webLabUrl + '#/workstation');
  const signIn = page.getByRole('button', { name: 'Sign up / Sign in' });
  await expect(signIn).toBeVisible({ timeout: 8000 });
  stalled = true;
  await signIn.click();
  await page.evaluate(() => { (window as unknown as { __refuseCopy?: boolean }).__refuseCopy = true; });
  await page.getByRole('button', { name: 'Copy login link' }).click();
  const failed = page.getByRole('button', { name: 'The link could not be copied. Try again' });
  await expect(failed).toBeVisible();
  await page.evaluate(() => { (window as unknown as { __refuseCopy?: boolean }).__refuseCopy = false; });
  await failed.click();
  await expect(page.getByRole('button', { name: 'Link copied' })).toBeVisible();
  const copied = await page.evaluate(() => (window as unknown as { __copied: string[] }).__copied);
  expect(copied).toHaveLength(1);
  const address = new URL(copied[0]);
  expect(address.origin + address.pathname).toBe(origin + '/sign-in');
  expect(address.searchParams.get('redirect_url')).toBe(page.url());
});

test('A sign-in service that does not answer leaves words on the page, not a blank one, and Studio opens when it does @web', async ({ webContext, webLabUrl }) => {
  const page = await webContext.newPage();
  const origin = new URL(webLabUrl).origin;
  let answer!: () => void;
  const answered = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/studio')) return route.continue();
    if (url.pathname === '/s/_/config.json') {
      return route.fulfill({ json: { clerk: { scriptUrl: '/clerk-fixture.js', publishableKey: 'fixture' } } });
    }
    if (url.pathname === '/clerk-fixture.js') {
      await answered;
      return route.fulfill({ contentType: 'application/javascript', body:
        'window.Clerk = { async load() {}, addListener() {}, session: null, openSignIn() {} };' });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto(webLabUrl + '#/workstation', { waitUntil: 'commit' });
  const slow = page.getByTestId('sign-in-slow');
  await expect(slow).toBeVisible({ timeout: 8000 });
  await expect(slow).toContainText('waiting for the sign-in service');
  await expect(slow.getByRole('button', { name: 'Reload' })).toBeVisible();
  // No project is opened before Studio knows whose it is.
  await expect(page.getByTestId('contract-description-input')).toHaveCount(0);
  answer();
  await expect(page.getByTestId('contract-description-input')).toBeVisible({ timeout: 8000 });
  await expect(slow).toHaveCount(0);
});
