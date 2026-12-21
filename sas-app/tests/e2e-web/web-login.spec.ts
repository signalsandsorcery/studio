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
