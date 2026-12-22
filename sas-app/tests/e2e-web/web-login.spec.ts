import { expect, test } from '../e2e-electron/fixtures/web-fixture';

test('Web Clerk can be dismissed and retried, then opens projects even when a sign-in event is missed', async ({ webContext, webLabUrl }) => {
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
  const signIn = page.getByTestId('signup-gate-primary');
  await signIn.click({ timeout: 8000 });
  await page.getByText('Dismiss Clerk').click();
  await expect(page.getByText('Waiting for browser login...')).toHaveCount(0, { timeout: 2000 });
  await signIn.click();
  await expect(page.locator('dialog')).toHaveCSS('background-color', 'rgb(12, 16, 22)');
  await page.getByText('Finish Clerk').click();
  await expect(page.getByTestId('project-binding-modal')).toBeVisible({ timeout: 7000 });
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
  const signIn = page.getByTestId('signup-gate-primary');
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
