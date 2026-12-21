/**
 * Automated Web Studio functional smoke test (desktop 1280x800 + mobile 390x844).
 * Targets the built dist/browser app served at WEB_LAB_URL (default http://127.0.0.1:12865/studio/).
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';

const WEB_LAB_URL = process.env.WEB_LAB_URL || 'http://127.0.0.1:12865/studio/';

async function attachErrorCollectors(page: import('@playwright/test').Page) {
  const pageErrors: string[] = [];
  const consoleTypeErrors: string[] = [];
  const unhandledRejections: string[] = [];

  page.on('pageerror', (err) => {
    pageErrors.push(err?.message || String(err));
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error' && /TypeError/i.test(msg.text())) {
      consoleTypeErrors.push(msg.text());
    }
  });
  await page.addInitScript(() => {
    window.addEventListener('unhandledrejection', (ev) => {
      const w = window as unknown as { __pwUnhandledRejections?: string[] };
      w.__pwUnhandledRejections = w.__pwUnhandledRejections || [];
      w.__pwUnhandledRejections.push(String(ev.reason));
    });
  });

  return {
    assertClean: async () => {
      const fromPage = await page.evaluate(
        () => (window as unknown as { __pwUnhandledRejections?: string[] }).__pwUnhandledRejections ?? [],
      );
      unhandledRejections.push(...fromPage);
      expect(pageErrors).toEqual([]);
      expect(consoleTypeErrors).toEqual([]);
      expect(unhandledRejections).toEqual([]);
    },
  };
}

test.describe('Web Studio functional smoke @smoke @mobile', () => {
  test('desktop 1280x800: loads cleanly, Scene 1 renders, Drums Add Track & BrowserToastHost work', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const errors = await attachErrorCollectors(page);

    await page.goto(WEB_LAB_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('body', { state: 'visible' });

    // Real default 'Scene 1' renders (not empty, not legacy_scene)
    const sceneText = await page.locator('body').innerText();
    expect(sceneText).toContain('Scene 1');
    expect(sceneText).not.toContain('legacy_scene');

    // Drums 'Add Track' button is visible and clickable without throwing
    const addTrackBtn = page.getByRole('button', { name: /add track/i }).first();
    await expect(addTrackBtn).toBeVisible();
    await addTrackBtn.click();

    // Dispatching sas:plugin-toast renders visibly in BrowserToastHost
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent('sas:plugin-toast', {
          detail: {
            pluginId: '@signalsandsorcery/drum-generator',
            type: 'success',
            title: 'Smoke Toast',
            message: 'BrowserToastHost active',
          },
        }),
      );
    });
    const toast = page.getByRole('status').filter({ hasText: 'Smoke Toast' });
    await expect(toast).toBeVisible();

    await errors.assertClean();
  });

  test('mobile 390x844: zero horizontal overflow and contract prompt + Send button visible', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const errors = await attachErrorCollectors(page);

    await page.goto(WEB_LAB_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('body', { state: 'visible' });

    const metrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth);

    const promptInput = page
      .locator('[data-testid="contract-prompt-input"], [data-testid="contract-description-input"]')
      .first();
    await expect(promptInput).toBeVisible();

    const submitBtn = page
      .locator('[data-testid="contract-prompt-submit"], [data-testid="contract-description-submit"]')
      .first();
    await expect(submitBtn).toBeVisible();
    const box = await submitBtn.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      expect(box.width).toBeGreaterThan(0);
      expect(box.height).toBeGreaterThan(0);
    }

    await errors.assertClean();
  });
});
