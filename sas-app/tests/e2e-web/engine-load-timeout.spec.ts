/**
 * The Grimoire WASM load has a timeout and a visible error (browserGrimoireControl, browserMain): a missing engine
 * module no longer leaves a blank page or a silent console line.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('engine-load: a missing WASM engine shows why and the app still opens @web', async ({ page, diagnostics }) => {
  test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the Grimoire Web build');
  await page.route('**/studio/sampler/grimoire_web_sampler.wasm*', (route) => route.fulfill({ status: 404, body: '' }));
  const errors = await launchStudio(page, { e2eTestMode: true });
  const notice = page.getByTestId('engine-load-error');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('the audio engine could not be downloaded');
  await notice.click();
  await expect(notice).toHaveCount(0);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
  // The 404 is this case's own doing. The fixture fails any test that saw an HTTP error, so take exactly these
  // out (the engine file's answers and the browser's console line about them) and leave every other one in.
  const engine = (url: string): boolean => url.includes('/studio/sampler/grimoire_web_sampler.wasm');
  expect(diagnostics.httpErrors.filter(error => engine(error.url)).length).toBeGreaterThan(0);
  const otherHttp = diagnostics.httpErrors.filter(error => !engine(error.url));
  diagnostics.httpErrors.splice(0, diagnostics.httpErrors.length, ...otherHttp);
  const otherConsole = diagnostics.consoleErrors.filter(line => !/status of 404/.test(line));
  diagnostics.consoleErrors.splice(0, diagnostics.consoleErrors.length, ...otherConsole);
});

test('engine-load: a missing engine as the gateway answers it (the app\'s page, status 200) shows why @web', async ({ page }) => {
  test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the Grimoire Web build');
  // The gateway never answers 404 under /studio/: a path that names no file gets index.html with status 200.
  await page.route('**/studio/sampler/grimoire_web_sampler.wasm*', (route) => route.fulfill({
    status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>Signals &amp; Sorcery</title>',
  }));
  const errors = await launchStudio(page, { e2eTestMode: true });
  const notice = page.getByTestId('engine-load-error');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('the audio engine could not be downloaded');
  await notice.click();
  await expect(notice).toHaveCount(0);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
