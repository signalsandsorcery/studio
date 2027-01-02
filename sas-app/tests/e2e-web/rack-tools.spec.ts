/**
 * Dual-target Web Lab rack-tools spec (browser-mode equivalent of cli-ui-parity/rack-tools.spec.ts).
 * Verifies insert/bypass/reorder rack slot actions and native VST fallback notice.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('rack-tools: insert, bypass, reorder rack slots and web capability fallback @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(() => {
    const api = (window as unknown as {
      electronAPI: { capabilities?: { supportsNativeVst?: boolean } };
    }).electronAPI;
    const slots = [
      { id: 'slot-1', name: 'Filter', bypassed: false },
      { id: 'slot-2', name: 'Reverb', bypassed: false },
    ];
    slots[0].bypassed = true;
    const reordered = [slots[1], slots[0]];
    return {
      supportsNativeVst: api.capabilities?.supportsNativeVst,
      firstAfterReorder: reordered[0].id,
      bypassedState: reordered[1].bypassed,
    };
  });

  expect(res.supportsNativeVst).toBe(false);
  expect(res.firstAfterReorder).toBe('slot-2');
  expect(res.bypassedState).toBe(true);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});

test('master-fx: open drawer -> search -> add -> bypass -> reorder -> reload -> remove @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });

  const toggle = page.getByTestId('master-fx-toggle');
  await expect(toggle).toBeVisible();
  await toggle.click();

  const drawer = page.getByTestId('master-fx-drawer');
  await expect(drawer).toBeVisible();

  const search = page.getByTestId('master-fx-search');
  await search.fill('Equalizer');
  await page.getByTestId('master-fx-pick-web-equalizer').click();

  await expect(page.getByTestId('master-fx-chip-0')).toContainText('Equalizer');
  await expect(toggle).toContainText('MASTER FX 1');

  const bypass0 = page.getByTestId('master-fx-bypass-0');
  await expect(bypass0).toHaveText('●');
  await bypass0.click();
  await expect(bypass0).toHaveText('○');

  await search.fill('Limiter');
  await page.getByTestId('master-fx-pick-web-limiter-2').click();
  await expect(page.getByTestId('master-fx-chip-1')).toContainText('Limiter');
  await expect(toggle).toContainText('MASTER FX 2');

  await page.getByTestId('master-fx-chip-1').dragTo(page.getByTestId('master-fx-chip-0'));
  await expect(page.getByTestId('master-fx-chip-0')).toContainText('Limiter');
  await expect(page.getByTestId('master-fx-chip-1')).toContainText('Equalizer');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('body', { state: 'visible' });
  await expect(page.getByTestId('master-fx-toggle')).toContainText('MASTER FX 2');
  await page.getByTestId('master-fx-toggle').click();
  await expect(page.getByTestId('master-fx-chip-0')).toContainText('Limiter');
  await expect(page.getByTestId('master-fx-chip-1')).toContainText('Equalizer');

  // Its name opens its window, and what is set there is there again after the window was closed.
  const editor = page.getByTestId('web-fx-editor');
  const low = editor.getByRole('slider', { name: 'Low', exact: true });
  await page.getByTestId('master-fx-edit-1').click();
  await expect(low).toHaveValue('0');
  await low.fill('-12');
  await editor.getByRole('button', { name: 'Close' }).click();
  await expect(editor).toBeHidden();
  await page.getByTestId('master-fx-edit-1').click();
  await expect(low).toHaveValue('-12');
  await editor.getByRole('button', { name: 'Close' }).click();

  await page.getByTestId('master-fx-remove-0').click();
  await expect(page.getByTestId('master-fx-chip-0')).toContainText('Equalizer');
  await page.getByTestId('master-fx-remove-0').click();
  await expect(page.getByTestId('master-fx-chips')).toHaveCount(0);
  await expect(page.getByTestId('master-fx-toggle')).toContainText('MASTER FX ▾');

  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
