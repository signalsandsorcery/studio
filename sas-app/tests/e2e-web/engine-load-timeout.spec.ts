/**
 * The Grimoire WASM load has a timeout and a visible error (browserGrimoireControl, browserMain): a missing engine
 * module no longer leaves a blank page or a silent console line.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('engine-load: a missing WASM engine shows why and the app still opens @web', async ({ page }) => {
  test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the Grimoire Web build');
  await page.route('**/studio/sampler/grimoire_web_sampler.wasm*', (route) => route.fulfill({ status: 404, body: '' }));
  const errors = await launchStudio(page, { e2eTestMode: true });
  const notice = page.getByTestId('engine-load-error');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('HTTP 404');
  await notice.click();
  await expect(notice).toHaveCount(0);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
