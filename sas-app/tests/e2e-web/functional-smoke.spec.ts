/**
 * Automated Web Studio functional smoke test (desktop 1280x800 + mobile 390x844).
 * Targets the built dist/browser app served at WEB_LAB_URL (default http://127.0.0.1:12865/studio/).
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/studio-harness';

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

    await bootstrapWorkstation(page);

    // Real default 'Scene 1' renders (not empty, not legacy_scene)
    const sceneText = await page.locator('body').innerText();
    expect(sceneText).toMatch(/\bScene 1\b/i);
    expect(sceneText).not.toMatch(/legacy_scene/i);

    // Drums 'Add Track' button is visible and clickable without throwing
    await page.getByTestId('contract-description-input').fill('4 bars funk 120 bpm');
    await page.getByTestId('contract-description-submit').click();
    await expect(page.getByTestId('chord-display')).toBeVisible();
    const addTrackBtn = page.getByTestId('accordion-section-drums').getByRole('button', { name: /^add\b/i }).first();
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

    // Electron-only window controls (minimize/maximize/close) hidden in browser mode
    await expect(page.locator('button svg path[d="M3 10h14v1H3z"]')).toHaveCount(0);
    await expect(page.locator('button svg rect[width="14"][height="14"]')).toHaveCount(0);

    // Desktop-only Settings sections hidden in browser mode
    const settingsBtn = page.getByRole('button', { name: /settings/i }).first();
    await expect(settingsBtn).toBeVisible();
    await settingsBtn.click();
    await expect(page.getByText('Manage Plugins')).toBeVisible();
    await expect(page.getByText('General Settings')).toHaveCount(0);
    await expect(page.getByText('Developer Tools — sas CLI')).toHaveCount(0);
    await expect(page.getByText('Diagnostics', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Audio In / Out')).toBeVisible();
    await expect(page.getByText('File Locations')).toHaveCount(0);
    await page.keyboard.press('Escape');

    await errors.assertClean();
  });

  test('desktop 1280x800: offline contract prompt persists C minor / 140 BPM across reload', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const errors = await attachErrorCollectors(page);

    await bootstrapWorkstation(page);

    const promptInput = page
      .locator(
        '[data-testid="contract-prompt-input"], [data-testid="contract-description-input"], input[placeholder*="Describe your scene" i], textarea[placeholder*="Describe your scene" i]',
      )
      .first();
    await expect(promptInput).toBeVisible();
    await promptInput.fill('dark dubstep 140 bpm');

    const submitBtn = page
      .locator('[data-testid="contract-prompt-submit"], [data-testid="contract-description-submit"]')
      .first();
    await expect(submitBtn).toBeVisible();
    await submitBtn.click();

    await expect(page.locator('body')).toContainText(/140\s*BPM/i);
    await expect(page.locator('body')).toContainText(/C\s*minor/i);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('body', { state: 'visible' });
    await expect(page.locator('body')).toContainText(/140\s*BPM/i);
    await expect(page.locator('body')).toContainText(/C\s*minor/i);

    await errors.assertClean();
  });

  test('mobile 390x844: zero horizontal overflow, Connected badge inside viewport, and contract prompt + Send button visible', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const errors = await attachErrorCollectors(page);

    await page.goto(WEB_LAB_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('body', { state: 'visible' });

    const metrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth);

    // Electron-only window controls hidden on mobile browser mode too
    await expect(page.locator('button svg path[d="M3 10h14v1H3z"]')).toHaveCount(0);
    await expect(page.locator('button svg rect[width="14"][height="14"]')).toHaveCount(0);

    // The badge, a green dot on a phone, must fit within the 390px mobile viewport
    const connectedBadge = page.getByRole('button', { name: 'All Systems Connected' });
    await expect(connectedBadge).toBeVisible();
    const badgeBox = await connectedBadge.boundingBox();
    expect(badgeBox).not.toBeNull();
    if (badgeBox) {
      expect(badgeBox.x).toBeGreaterThanOrEqual(0);
      expect(badgeBox.x + badgeBox.width).toBeLessThanOrEqual(390);
    }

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
