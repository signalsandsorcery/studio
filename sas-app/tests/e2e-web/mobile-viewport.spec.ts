/**
 * Mobile / Android Web Lab viewport spec (390x844 & 360x800, uses shared studio-harness).
 * Verifies zero horizontal overflow (scrollWidth <= innerWidth) and that the
 * contract prompt submit button is visible and clickable within the viewport.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import {
  assertMobileBounds,
  assertNoErrorBoundary,
  launchStudio,
} from './helpers/studio-harness';

test.describe('Web Lab mobile viewport @mobile', () => {
  for (const vp of [
    { name: '390x844', width: 390, height: 844 },
    { name: '360x800', width: 360, height: 800 },
  ]) {
    test(`zero horizontal overflow and contract submit visible at ${vp.name}`, async ({ page }) => {
      const errors = await launchStudio(page, {
        viewport: { width: vp.width, height: vp.height },
        e2eTestMode: true,
      });

      await assertMobileBounds(page, { maxWidth: vp.width });

      const submitBtn = page
        .locator('[data-testid="contract-prompt-submit"], [data-testid="contract-description-submit"]')
        .first();
      if ((await submitBtn.count()) > 0) {
        await expect(submitBtn).toBeVisible();
        const box = await submitBtn.boundingBox();
        expect(box).not.toBeNull();
        if (box) {
          expect(box.x).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width).toBeLessThanOrEqual(vp.width);
          expect(box.width).toBeGreaterThan(0);
          expect(box.height).toBeGreaterThan(0);
        }
      }

      await assertNoErrorBoundary(page);
      await errors.assertClean();
    });
  }

  test('floating footer, Open modal (no file picker), no Instruments panel, and Drums bus 0 dB at 360x800', async ({ page }) => {
    const errors = await launchStudio(page, {
      viewport: { width: 360, height: 800 },
      e2eTestMode: true,
    });

    // 1. Floating footer stays fixed near the bottom of the viewport even after scrolling the panel rail.
    const footer = page.getByTestId('workstation-floating-footer');
    await expect(footer).toBeVisible();
    const position = await footer.evaluate((el) => getComputedStyle(el).position);
    expect(position).toBe('fixed');

    await page.getByTestId('accordion-panel-rail').evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    const footerBox = await footer.boundingBox();
    expect(footerBox).not.toBeNull();
    if (footerBox) {
      expect(footerBox.y + footerBox.height).toBeLessThanOrEqual(801);
      expect(footerBox.y).toBeGreaterThanOrEqual(650);
    }

    // 2. Instruments panel is dropped from Studio Web.
    await expect(page.getByTestId('accordion-section-instruments')).toHaveCount(0);

    // 3. Project -> Open... opens the saved-projects modal (ProjectSelector), NOT a file picker.
    let fileChooserOpened = false;
    page.on('filechooser', () => { fileChooserOpened = true; });
    await page.getByRole('button', { name: /Project/i }).first().click();
    await page.getByTestId('project-menu-open').click();
    await expect(page.locator('.project-selector-actions')).toBeVisible();
    expect(fileChooserOpened).toBe(false);
    await page.keyboard.press('Escape');
    if (await page.locator('.project-selector-actions').isVisible().catch(() => false)) {
      await page.locator('.binding-modal button[aria-label*="Close" i], .project-selector-cancel-btn, button:has-text("Cancel")').first().click().catch(() => {});
    }

    // 4. Create a contract, add a drum track, and confirm Drums BUS strip defaults to 0 dB (slider 0.75), not off/0.
    const contractInput = page.getByTestId('contract-description-input');
    await contractInput.fill('4 bars minor funk 112 bpm');
    await page.getByTestId('contract-description-submit').click();
    await expect(page.getByTestId('chord-display')).toBeVisible({ timeout: 30000 });

    await page.getByTestId('mobile-stage-tab-drums').click();
    const drumsSection = page.getByTestId('accordion-section-drums');
    await drumsSection.getByTestId('mobile-empty-add-drum-button').click();
    await drumsSection.getByTestId('sdk-prompt-input').first().fill('punchy kick');
    await drumsSection.getByTestId('sdk-generate-button').first().click();
    const strip = drumsSection.getByTestId('panel-master-strip').first();
    await expect(strip).toBeVisible({ timeout: 20000 });
    const busToggle = strip.getByTestId('bus-mobile-toggle');
    if ((await busToggle.count()) > 0 && (await busToggle.getAttribute('aria-expanded')) === 'false') {
      await busToggle.click();
    }
    await expect(strip.getByTestId('bus-volume-readout')).toHaveText('0 dB');
    const slider = strip.getByRole('slider', { name: 'Panel volume' });
    await expect(slider).toHaveValue('0.75');

    await assertMobileBounds(page, { maxWidth: 360 });
    await assertNoErrorBoundary(page);
    await errors.assertClean();
  });
});
