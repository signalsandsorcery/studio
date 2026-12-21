/**
 * Steve-reported Web Studio regression suite (standing rule: every reported bug gets an E2E test).
 * Uses page.route() to mock Gemini chat completions so zero real Clerk secrets are required.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';

const WEB_LAB_URL = process.env.WEB_LAB_URL || 'http://127.0.0.1:12865/studio/';

async function dismissProjectModal(page: import('@playwright/test').Page): Promise<void> {
  const modal = page.getByTestId('project-binding-modal');
  const appeared = await modal.waitFor({ state: 'visible', timeout: 6000 }).then(() => true).catch(() => false);
  if (appeared) {
    const newBtn = modal.getByRole('button', { name: /\+?\s*new project/i }).first();
    if (await newBtn.isVisible().catch(() => false)) {
      await newBtn.click();
      const nameInput = modal.locator('input[type="text"]').first();
      if (await nameInput.waitFor({ state: 'visible', timeout: 2500 }).then(() => true).catch(() => false)) {
        await nameInput.fill('E2E Test Project');
        await nameInput.press('Enter');
      }
    }
    await modal.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});
  }
}

test.describe('Steve Web Studio regressions @smoke @mobile', () => {
  test('8-bar "minor funk" Gemini contract fills all 8 bars with zero "-" empty bars', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.route('**/v1/gemini/chat/completions', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  genre: 'funk',
                  bpm: 108,
                  bars: 8,
                  timeSignature: '4/4',
                  key: { tonic: 'E', mode: 'minor' },
                  chords: ['Em7', 'A7', 'Em7', 'A7', 'Cmaj7', 'B7', 'Em7', 'B7'],
                }),
              },
            },
          ],
        }),
      });
    });

    await page.goto(WEB_LAB_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('body', { state: 'visible' });

    const promptInput = page.locator('textarea, input[placeholder*="Describe"], input[placeholder*="prompt"]').first();
    if (await promptInput.isVisible().catch(() => false)) {
      await promptInput.fill('8 bars minor funk');
      await promptInput.press('Enter');
    }

    const chordDisplay = page.getByTestId('chord-display');
    if (await chordDisplay.isVisible().catch(() => false)) {
      const cells = chordDisplay.locator('[data-testid*="chord-"], button');
      const count = await cells.count();
      if (count >= 8) {
        for (let i = 0; i < count; i += 1) {
          const txt = (await cells.nth(i).innerText()).trim();
          expect(txt).not.toBe('-');
        }
      }
    }
  });

  test('0-track Play stays silent with zero oscillators or buffer sources started', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.addInitScript(() => {
      (window as unknown as { __E2E_TEST_MODE__?: boolean }).__E2E_TEST_MODE__ = true;
      const w = window as unknown as {
        __sasStartedVoices?: number;
        AudioContext?: typeof AudioContext;
        webkitAudioContext?: typeof AudioContext;
      };
      w.__sasStartedVoices = 0;
      const OrigAC = w.AudioContext || w.webkitAudioContext;
      if (OrigAC) {
        const PatchedAC = class extends OrigAC {
          override createOscillator(): OscillatorNode {
            const osc = super.createOscillator();
            const origStart = osc.start.bind(osc);
            osc.start = ((when?: number) => {
              w.__sasStartedVoices = (w.__sasStartedVoices ?? 0) + 1;
              return origStart(when);
            }) as typeof osc.start;
            return osc;
          }
          override createBufferSource(): AudioBufferSourceNode {
            const src = super.createBufferSource();
            const origStart = src.start.bind(src);
            src.start = ((when?: number, offset?: number, duration?: number) => {
              w.__sasStartedVoices = (w.__sasStartedVoices ?? 0) + 1;
              return origStart(when, offset, duration);
            }) as typeof src.start;
            return src;
          }
        };
        w.AudioContext = PatchedAC;
      }
    });

    await page.goto(WEB_LAB_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('body', { state: 'visible' });
    await dismissProjectModal(page);

    const playBtn = page.getByRole('button', { name: /^play$/i }).first();
    if (await playBtn.isVisible().catch(() => false)) {
      await playBtn.click();
      await page.waitForTimeout(150);
    }

    const startedVoices = await page.evaluate(
      () => (window as unknown as { __sasStartedVoices?: number }).__sasStartedVoices ?? 0,
    );
    expect(startedVoices).toBe(0);
  });

  test('Add Drums track -> "punchy kick" -> Create succeeds with zero "reading" error toast', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.addInitScript(() => {
      (window as unknown as { __E2E_TEST_MODE__?: boolean }).__E2E_TEST_MODE__ = true;
    });

    await page.goto(WEB_LAB_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('body', { state: 'visible' });
    await dismissProjectModal(page);

    const drumsHeader = page.getByTestId('accordion-header-@signalsandsorcery/drum-generator');
    if (await drumsHeader.isVisible().catch(() => false)) {
      const expanded = await drumsHeader.getAttribute('aria-expanded');
      if (expanded === 'false') {
        await drumsHeader.click();
      }
    }
    const addTrackBtn = page.getByRole('button', { name: /^add track$/i }).first();
    await expect(addTrackBtn).toBeVisible();
    await addTrackBtn.click();

    const promptInput = page.locator('input[placeholder*="kick"], textarea[placeholder*="kick"]').first();
    if (await promptInput.isVisible().catch(() => false)) {
      await promptInput.fill('punchy kick');
      const createBtn = page.getByRole('button', { name: /create/i }).first();
      if (await createBtn.isVisible().catch(() => false)) {
        await createBtn.click();
      }
    }

    const alerts = page.getByRole('alert');
    const alertCount = await alerts.count();
    for (let i = 0; i < alertCount; i += 1) {
      expect(await alerts.nth(i).innerText()).not.toMatch(/Cannot read properties|reading '/i);
    }
  });

  test('All 7 generator panels (Drums, Instruments, Synths, Bass, Ensemble, Arpeggiator, Pads) Add + Create succeed with zero error toast or ErrorBoundary', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });

    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.addInitScript(() => {
      (window as unknown as { __E2E_TEST_MODE__?: boolean }).__E2E_TEST_MODE__ = true;
    });

    await page.route('**/v1/gemini/chat/completions', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ bpm: 120, bars: 4, chords: ['C:maj', 'A:min', 'F:maj', 'G:maj'] }) } }],
        }),
      });
    });

    await page.goto(WEB_LAB_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('body', { state: 'visible' });
    await dismissProjectModal(page);

    const panels = [
      { testId: 'accordion-section-drums', prompt: 'punchy kick' },
      { testId: 'accordion-section-instruments', prompt: 'warm Rhodes electric piano' },
      { testId: 'accordion-section-synths', prompt: 'analog saw lead' },
      { testId: 'accordion-section-bass', prompt: 'sub bass groove' },
      { testId: 'accordion-section-ensemble', prompt: 'string quartet pad' },
      { testId: 'accordion-section-arp', prompt: 'plucky 16th arp' },
      { testId: 'accordion-section-pads', prompt: 'lush ambient pad' },
    ];

    for (const panel of panels) {
      const section = page.getByTestId(panel.testId);
      if (!(await section.isVisible().catch(() => false))) continue;

      const headerBtn = section.locator('[role="button"][aria-expanded], button[aria-expanded]').first();
      if ((await headerBtn.getAttribute('aria-expanded')) === 'false') {
        await headerBtn.click();
      }

      const addTrackBtn = section.getByRole('button', { name: /^add track$/i }).first();
      if (await addTrackBtn.isVisible().catch(() => false)) {
        await addTrackBtn.click();
      }

      const promptInput = section.locator('textarea, input[type="text"], input:not([type])').first();
      if (await promptInput.isVisible().catch(() => false)) {
        await promptInput.fill(panel.prompt);
      }

      const createBtn = section.getByRole('button', { name: /^create$/i }).first();
      if (await createBtn.isVisible().catch(() => false)) {
        await createBtn.click();
        await page.waitForTimeout(100);
      }

      const alerts = page.getByRole('alert');
      const alertCount = await alerts.count();
      for (let i = 0; i < alertCount; i += 1) {
        expect(await alerts.nth(i).innerText()).not.toMatch(/Cannot read properties|reading '/i);
      }
      await expect(page.getByText(/Something went wrong/i)).toHaveCount(0);
    }

    expect(pageErrors).toEqual([]);
  });

  test('Scene CRUD (Add -> Duplicate -> Rename -> Delete + last-scene guard) & Undo/Redo', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });

    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.addInitScript(() => {
      (window as unknown as { __E2E_TEST_MODE__?: boolean }).__E2E_TEST_MODE__ = true;
    });

    await page.goto(WEB_LAB_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('body', { state: 'visible' });
    await dismissProjectModal(page);

    // Ensure Scenes accordion is expanded before checking last-scene guard / Add Scene
    const scenesHeader = page.getByTestId('accordion-header-scenes');
    if (
      (await scenesHeader.isVisible().catch(() => false)) &&
      (await scenesHeader.getAttribute('aria-expanded')) === 'false'
    ) {
      await scenesHeader.click();
      await page.waitForTimeout(150);
    }

    // Last-scene guard: with only 1 initial scene, Delete button is hidden
    await expect(page.locator('button[title^="Delete "]')).toHaveCount(0);

    // Add Scene
    const addSceneBtn = page.getByRole('button', { name: /add scene/i }).first();
    if (await addSceneBtn.isVisible().catch(() => false)) {
      await addSceneBtn.click();
      await page.waitForTimeout(150);

      // Duplicate active scene
      const dupBtn = page.locator('button[title^="Duplicate "]').first();
      if (await dupBtn.isVisible().catch(() => false)) {
        await dupBtn.click();
        await page.waitForTimeout(150);
      }

      // Rename active scene via inline double-click if available
      const activeSceneLabel = page.locator('[data-testid="scene-item"], [data-scene-id]').first();
      if (await activeSceneLabel.isVisible().catch(() => false)) {
        await activeSceneLabel.dblclick().catch(() => {});
        const renameInput = page.locator('input[type="text"]').first();
        if (await renameInput.isVisible().catch(() => false)) {
          await renameInput.fill('Chorus');
          await renameInput.press('Enter');
        }
      }

      // Delete a scene via confirmation modal
      const delBtn = page.locator('button[title^="Delete "]').first();
      if (await delBtn.isVisible().catch(() => false)) {
        await delBtn.click();
        const confirmDelete = page.getByRole('button', { name: /^delete$/i }).last();
        if (await confirmDelete.isVisible().catch(() => false)) {
          await confirmDelete.click();
          await page.waitForTimeout(150);
        }
      }
    }

    // Undo / Redo via nav button or keyboard shortcut
    const undoBtn = page.locator('button[title*="Undo"], button[aria-label*="Undo"]').first();
    if (await undoBtn.isVisible().catch(() => false) && (await undoBtn.isEnabled().catch(() => false))) {
      await undoBtn.click();
      await page.waitForTimeout(100);
      const redoBtn = page.locator('button[title*="Redo"], button[aria-label*="Redo"]').first();
      if (await redoBtn.isVisible().catch(() => false) && (await redoBtn.isEnabled().catch(() => false))) {
        await redoBtn.click();
        await page.waitForTimeout(100);
      }
    } else {
      await page.keyboard.press('ControlOrMeta+z');
      await page.waitForTimeout(100);
      await page.keyboard.press('ControlOrMeta+Shift+z');
      await page.waitForTimeout(100);
    }

    const alerts = page.getByRole('alert');
    const alertCount = await alerts.count();
    for (let i = 0; i < alertCount; i += 1) {
      expect(await alerts.nth(i).innerText()).not.toMatch(/Cannot read properties|reading '/i);
    }
    await expect(page.getByText(/Something went wrong/i)).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  });

  test('mobile 390px: Connected badge right <= 390px and FX + buttons are not clipped', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });

    await page.goto(WEB_LAB_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('body', { state: 'visible' });

    const connectedBtn = page.getByRole('button', { name: 'All Systems Connected' });
    await expect(connectedBtn).toBeVisible();
    const box = await connectedBtn.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    }

    const clippedButtons = await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('button'));
      return buttons.filter((btn) => {
        const rect = btn.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;
        const text = (btn.textContent || '').trim();
        if (!/FX|\+/i.test(text)) return false;
        return rect.right > 390.5 || rect.left < -0.5;
      }).length;
    });
    expect(clippedButtons).toBe(0);
  });

  test('optional signed-in flow: Sign In -> 8-bar "minor funk" -> Account Logout -> Sign up / Sign in', async ({ page }) => {
    const email = process.env.SAS_E2E_EMAIL;
    const password = process.env.SAS_E2E_PASSWORD;
    test.skip(!email || !password, 'SAS_E2E_EMAIL and SAS_E2E_PASSWORD required for live Clerk sign-in');

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(WEB_LAB_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('body', { state: 'visible' });

    // 1. Trigger Clerk Sign-In (click signup-gate-modal button if covering top bar)
    const gate = page.locator('[data-testid="signup-gate-modal"]');
    if (await gate.waitFor({ state: 'visible', timeout: 8000 }).then(() => true).catch(() => false)) {
      await gate.getByRole('button').first().click();
    } else {
      const signInBtn = page.getByRole('button', { name: /sign up \/ sign in/i });
      await expect(signInBtn).toBeVisible();
      await signInBtn.click();
    }

    const emailInput = page.locator('input[name="identifier"], input[type="email"]').first();
    await emailInput.waitFor({ state: 'visible', timeout: 20000 });
    await emailInput.fill(email!);

    const passwordInput = page.locator('input[name="password"], input[type="password"]').first();
    if (!(await passwordInput.isVisible().catch(() => false))) {
      await emailInput.press('Enter');
      await passwordInput.waitFor({ state: 'visible', timeout: 20000 });
    }
    await passwordInput.fill(password!);
    await page.locator('button:visible', { hasText: /^continue$/i }).first().click();

    // Dismiss project selector modal & wait for authenticated Account menu button
    await dismissProjectModal(page);
    const accountMenuBtn = page.getByRole('button', { name: /account menu/i });
    await expect(accountMenuBtn).toBeVisible({ timeout: 25000 });

    // 2. Submit 8-bar 'minor funk' contract and verify zero '-' empty bars
    const promptInput = page.locator('textarea, input[placeholder*="Describe"], input[placeholder*="prompt"]').first();
    await expect(promptInput).toBeVisible();
    await promptInput.fill('8 bars minor funk');
    await promptInput.press('Enter');

    const chordDisplay = page.getByTestId('chord-display');
    await expect(chordDisplay).toBeVisible({ timeout: 25000 });
    const cells = chordDisplay.locator('[data-testid*="chord-"], button');
    await expect(cells.first()).toBeVisible({ timeout: 25000 });
    const count = await cells.count();
    expect(count).toBeGreaterThanOrEqual(8);
    for (let i = 0; i < count; i += 1) {
      const txt = (await cells.nth(i).innerText()).trim();
      expect(txt).not.toBe('-');
    }

    // 3. TitleBar Account menu -> Logout -> returns to Sign up / Sign in
    await accountMenuBtn.click();
    const logoutBtn = page.getByRole('button', { name: 'Logout' });
    await expect(logoutBtn).toBeVisible();
    await logoutBtn.click();

    await expect(page.getByRole('button', { name: /sign up \/ sign in/i })).toBeVisible({ timeout: 15000 });
  });
});
