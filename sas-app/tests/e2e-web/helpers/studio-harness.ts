/**
 * Shared Playwright harness for unified Web & Electron Studio E2E specs.
 */
import { expect, type Locator, type Page } from '@playwright/test';
import { preloadedFixturePages } from '../../e2e-electron/fixtures/web-fixture';

export const DEFAULT_WEB_LAB_URL = process.env.WEB_LAB_URL || 'http://127.0.0.1:12865/lab/';
export const WEB_LAB_URL = DEFAULT_WEB_LAB_URL;

export async function enableE2ETestMode(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __E2E_TEST_MODE__?: boolean }).__E2E_TEST_MODE__ = true;
  });
}

/** A browser somebody has used before, whose list of songs is empty: no song opens by itself, as one does on a first visit. */
export async function usedBefore(page: Page): Promise<void> {
  const dropPreload = preloadedFixturePages.delete(page);
  await page.addInitScript((reset: boolean) => {
    const songs = 'studio:v2:guest:sas-browser-projects';
    if (reset && !sessionStorage.getItem('__sas_preload_cleared')) {
      sessionStorage.setItem('__sas_preload_cleared', '1');
      localStorage.clear();
      localStorage.setItem(songs, '[]');
    } else if (localStorage.getItem(songs) === null) {
      localStorage.setItem(songs, '[]');
    }
  }, dropPreload);
}

export async function bootstrapWorkstation(page: Page): Promise<void> {
  await enableE2ETestMode(page);
  await page.goto(WEB_LAB_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('body', { state: 'visible' });
  await dismissProjectModal(page);
}

export interface StudioLaunchOptions {
  url?: string;
  viewport?: { width: number; height: number };
  e2eTestMode?: boolean;
  dismissModal?: boolean;
}

export interface StudioErrorCollector {
  assertClean: () => Promise<void>;
}

export interface MockGeminiContractOptions {
  genre?: string;
  bpm?: number;
  bars?: number;
  timeSignature?: string;
  key?: { tonic: string; mode: 'major' | 'minor' };
  chords?: string[];
}

/**
 * The page has started the app: its interface exists. The Web build installs it after its own asynchronous start
 * (sign-in state, then the app's code), which is later than `domcontentloaded`. Until 2026-12-22 tests that used the
 * interface straight after a load passed only because the page was still waiting for an outside font server.
 */
export async function studioStarted(page: Page): Promise<void> {
  await page.waitForFunction(
    () => Boolean((window as unknown as { electronAPI?: { binding?: unknown } }).electronAPI?.binding),
    undefined,
    { timeout: 30000 },
  );
}

export async function dismissProjectModal(page: Page): Promise<void> {
  const modal = page.getByTestId('project-binding-modal');
  const appeared = await modal
    .waitFor({ state: 'visible', timeout: process.env.ANDROID_SERIAL ? 15_000 : 4000 })
    .then(() => true)
    .catch(() => false);
  if (!appeared) return;

  const newBtn = modal.getByRole('button', { name: /\+?\s*new project/i }).first();
  if (await newBtn.isVisible().catch(() => false)) {
    // The window closes by itself when the last project has opened meanwhile.
    // An emulated phone has no graphics chip, and its page stands still for seconds while the first Glyph is drawn.
    const pressed = await newBtn.click({ timeout: process.env.ANDROID_SERIAL ? 40_000 : 5000 }).then(() => true, () => false);
    if (!pressed) {
      await modal.waitFor({ state: 'hidden', timeout: 8000 });
      return;
    }
    const nameInput = modal.locator('input[type="text"]').first();
    if (
      await nameInput
        .waitFor({ state: 'visible', timeout: 2500 })
        .then(() => true)
        .catch(() => false)
    ) {
      await nameInput.fill('E2E Test Project');
      await nameInput.press('Enter');
    }
  }
  await modal.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});
}

export async function launchStudio(
  page: Page,
  opts: StudioLaunchOptions = {},
): Promise<StudioErrorCollector> {
  await usedBefore(page);
  // A size that the test chose before stays. Only the fixture's own 1440x900 becomes the usual small desktop window.
  const now = page.viewportSize();
  const chosen = now && !(now.width === 1440 && now.height === 900) ? now : { width: 1280, height: 800 };
  await page.setViewportSize(opts.viewport ?? chosen);

  const pageErrors: string[] = [];
  const consoleTypeErrors: string[] = [];

  page.on('pageerror', (err) => {
    pageErrors.push(err?.message || String(err));
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error' && /TypeError/i.test(msg.text())) {
      consoleTypeErrors.push(msg.text());
    }
  });

  await page.addInitScript((enableE2E: boolean) => {
    if (enableE2E) {
      (window as unknown as { __E2E_TEST_MODE__?: boolean }).__E2E_TEST_MODE__ = true;
    }
    window.addEventListener('unhandledrejection', (ev) => {
      const w = window as unknown as { __pwUnhandledRejections?: string[] };
      w.__pwUnhandledRejections = w.__pwUnhandledRejections || [];
      w.__pwUnhandledRejections.push(String(ev.reason));
    });
  }, opts.e2eTestMode ?? false);

  await page.goto(opts.url || DEFAULT_WEB_LAB_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('body', { state: 'visible' });
  await studioStarted(page);

  if (opts.dismissModal !== false) {
    await dismissProjectModal(page);
  }

  return {
    assertClean: async () => {
      const unhandledRejections = await page.evaluate(
        () => (window as unknown as { __pwUnhandledRejections?: string[] }).__pwUnhandledRejections ?? [],
      );
      expect(pageErrors).toEqual([]);
      expect(consoleTypeErrors).toEqual([]);
      expect(unhandledRejections).toEqual([]);
    },
  };
}

export async function mockGeminiContract(
  page: Page,
  contract: MockGeminiContractOptions = {},
): Promise<void> {
  const payload = {
    genre: contract.genre ?? 'funk',
    bpm: contract.bpm ?? 108,
    bars: contract.bars ?? 8,
    timeSignature: contract.timeSignature ?? '4/4',
    key: contract.key ?? { tonic: 'E', mode: 'minor' as const },
    chords: contract.chords ?? ['Em7', 'A7', 'Em7', 'A7', 'Cmaj7', 'B7', 'Em7', 'B7'],
  };

  await page.route('**/v1/gemini/chat/completions', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify(payload),
            },
          },
        ],
      }),
    });
  });
}

export async function expandGeneratorPanel(
  page: Page,
  panelName: string | RegExp,
): Promise<void> {
  const toggle = page.getByRole('button', { name: panelName }).first();
  await expect(toggle).toBeVisible();
  const expanded = await toggle.getAttribute('aria-expanded');
  if (expanded === 'false') {
    await toggle.click();
  }
}

export async function addTrackAndCreate(
  page: Page,
  opts: { panel?: string | RegExp; prompt?: string } = {},
): Promise<void> {
  if (opts.panel) {
    await expandGeneratorPanel(page, opts.panel);
  }
  const addTrackBtn = page.getByRole('button', { name: /add track/i }).first();
  await expect(addTrackBtn).toBeVisible();
  await addTrackBtn.click();

  if (opts.prompt) {
    const promptInput = page.getByTestId('sdk-prompt-input').last();
    if (await promptInput.isVisible().catch(() => false)) {
      await promptInput.fill(opts.prompt);
      const createBtn = page.getByTestId('sdk-generate-button').last();
      if (await createBtn.isVisible().catch(() => false)) {
        await createBtn.click();
      }
    }
  }
}

/**
 * The control has stopped moving. For about 0.7 s after a load, and after a track is added, the page still lays itself
 * out: a press can go down on a button and come up beside it, and then no click happens (seen on Firefox).
 */
export async function still(control: Locator): Promise<void> {
  let last = '';
  await expect.poll(async () => {
    const box = JSON.stringify(await control.boundingBox());
    const same = box === last;
    last = box;
    return same;
  }, { intervals: [700], message: 'The control keeps moving' }).toBe(true);
}

/**
 * Type a new track's prompt and press Create. The panel loads itself again about half a second after a track is added:
 * the words must stay. Create asks no question on a new track; if it did, no part would be made and the caller fails.
 */
export async function createTrackPart(field: Locator, create: Locator, prompt: string): Promise<void> {
  await field.fill(prompt);
  await still(create);
  await expect(field, 'the typed words stay').toHaveValue(prompt);
  await create.click();
}

export async function assertNoErrorBoundary(page: Page): Promise<void> {
  await expect(page.getByTestId('error-boundary')).toHaveCount(0);
  const bodyText = await page.locator('body').innerText();
  expect(bodyText).not.toMatch(/Something went wrong|Application Error/i);
}

export async function assertMobileBounds(
  page: Page,
  opts: { maxWidth?: number } = {},
): Promise<void> {
  const maxWidth = opts.maxWidth ?? 390;
  // A note that slides in from the side is outside for a moment. What stays outside fails.
  await expect(async () => {
    const metrics = await page.evaluate((limit: number) => {
      const doc = document.documentElement;
      const clippedButtons: string[] = [];
      for (const btn of Array.from(document.querySelectorAll('button'))) {
        const rect = btn.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (rect.right > limit + 1 || rect.left < -1) {
          clippedButtons.push(`${(btn.textContent || '').trim()}@${Math.round(rect.left)}..${Math.round(rect.right)}`);
        }
      }
      return {
        scrollWidth: doc.scrollWidth,
        clientWidth: doc.clientWidth,
        clippedButtons,
      };
    }, maxWidth);

    expect(metrics.scrollWidth).toBeLessThanOrEqual(maxWidth);
    expect(metrics.clippedButtons).toEqual([]);
  }).toPass({ timeout: 5_000 });
}

type SongCalls = Window & { electronAPI: { arrangement: {
  enterMode(): Promise<{ ok: boolean; error?: string; data?: { doc: object | null } }>;
  play(fromSeconds?: number): Promise<{ ok: boolean; error?: string }>;
  stop(rewind?: boolean): Promise<{ ok: boolean; error?: string }>;
  getPosition(): Promise<{ ok: boolean; data?: { playing: boolean } }>;
} } };

/**
 * The page plays the song: its scenes one after the other. Studio on the Web has no timeline and no Play button for the
 * song, but the song itself is there, in transitions and in every file. So these three go through the page's own calls.
 */
export async function startArrangement(page: Page): Promise<void> {
  const reply = await page.evaluate(() => (window as unknown as SongCalls).electronAPI.arrangement.enterMode());
  expect(reply, 'the song is there').toMatchObject({ ok: true, data: { doc: expect.anything() } });
  // The page may open it by itself just now: then the button is gone, and there is nothing to press.
  const open = page.getByRole('button', { name: 'Show arranger' });
  await expect(async () => { if (await open.isVisible()) await open.click({ timeout: 1000 }); }).toPass({ timeout: 15_000 });
}
export async function playSong(page: Page, fromSeconds?: number, timeout = 20_000): Promise<void> {
  const reply = await page.evaluate((from) => (window as unknown as SongCalls).electronAPI.arrangement.play(from), fromSeconds);
  expect(reply, 'the song is played').toMatchObject({ ok: true });
  await songIs(page, true, timeout);
}
export async function stopSong(page: Page): Promise<void> {
  expect(await page.evaluate(() => (window as unknown as SongCalls).electronAPI.arrangement.stop()), 'the song is stopped').toMatchObject({ ok: true });
  await songIs(page, false);
}
export async function songIs(page: Page, playing: boolean, timeout = 20_000): Promise<void> {
  await expect.poll(async () => (await page.evaluate(() => (window as unknown as SongCalls).electronAPI.arrangement.getPosition())).data?.playing ?? false,
    { message: playing ? 'the song plays' : 'the song has stopped', timeout }).toBe(playing);
}
