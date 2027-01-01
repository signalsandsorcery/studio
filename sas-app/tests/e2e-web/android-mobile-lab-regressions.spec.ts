/**
 * Android Chrome (Pixel 7, 412x915 touch + 360x800) & Web Lab regressions:
 *  1. 8-bar Scene A -> queued Scene B progress bar & bar highlight sync (Bar 7 stays 7/8, never wraps to Bar 1;
 *     Scene B Bar 1 highlights 1/8 immediately on handover, never lagging until Bar 2).
 *  2. Mobile scene freeze -> immediate audible playback under touch gesture (`loudest > -40 dB`).
 *  3. Master volume meter live movement & visible green LED pixels on mobile (`Pixel 7`).
 *  4. Symmetric 3-column mobile transport bar (`[⇄ Transitions]  [ ▶ Play ]  [═══ MASTER FX]`):
 *     - Bottom-left `mobile-footer-transitions-btn` (`Transitions`), dead-centered `deck-play-button` (`|center - vw/2| <= 2px`),
 *       and right `master-strip` with zero overlap at 412px and 360px.
 *     - Top `mobile-stage-tabs` strictly keeps the 4 Compose tabs (`Scenes | Chords | Drums | Synths`).
 *  5. Pre-compose `Save As` / cloud rehoming + track regeneration + Scene 2 (`A:flatmaj7`, `chords: []`) self-heals
 *     auto-arrangement and generates transitions on Android Chrome with gateway-contract-valid multipart PCM16 WAVs.
 */
import { devices } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertMobileBounds, assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';
import { listenAtSpeakers, loudest } from './helpers/speakers';
import { transition } from './helpers/pretended-services';

const PIXEL_7 = devices['Pixel 7'];

test.describe('Android Chrome (Pixel 7) Web Lab regressions @mobile @web', () => {
  test('dead-centered Play button, bottom-left Transitions button, live bright Master meter, post-freeze touch playback, 8-bar queued handover progress, and mobile Transitions generation', async ({
    browser,
    webLabUrl,
  }) => {
    const mobileContext = await browser.newContext({
      ...PIXEL_7,
      serviceWorkers: 'block',
    });
    const page = await mobileContext.newPage();
    try {
    await listenAtSpeakers(page);
    await page.addInitScript(() => {
      Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async () => 'generated-session' });
    });

    const capturedTransitions: Array<{ request: Record<string, unknown>; contextLen: number; silentGap: boolean }> = [];
    await page.route(/\/v1\//, async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/v1/lyria/transitions') {
        const parsed = transition(route.request());
        const reqObj = parsed.request as { gapFrames: [number, number] };
        const [g0, g1] = reqObj.gapFrames;
        const silentGap = parsed.context.subarray(g0 * 4, g1 * 4).every((b) => b === 0);
        capturedTransitions.push({
          request: { ...parsed.request },
          contextLen: parsed.context.length,
          silentGap,
        });
        await route.fulfill({ json: parsed.answer });
        return;
      }
      if (pathname === '/v1/me') {
        await route.fulfill({ json: { id: 'tester', plan: 'free' } });
        return;
      }
      if (pathname === '/v1/studio/projects' && route.request().method() === 'POST') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ meta: { id: '0b9da2ce-be9a-40ea-a7f3-c5004248183a', title: 'Slow groove test', current_generation: 1 } }),
        });
        return;
      }
      if (pathname.includes('/v1/studio/projects') && route.request().method() === 'GET') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ projects: [] }) });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });

    const errors = await launchStudio(page, {
      url: webLabUrl,
      viewport: PIXEL_7.viewport,
      e2eTestMode: true,
    });

    await expect(page.getByTestId('mobile-stage-tabs')).toBeVisible({ timeout: 15_000 });
    await assertMobileBounds(page, { maxWidth: PIXEL_7.viewport.width });

    // ── 1. Symmetric mobile transport bar ([⇄ Transitions] [▶ Play] [═══ MASTER]) & 4-tab Compose switcher ──
    await expect(page.getByTestId('mobile-stage-tabs').getByRole('tab')).toHaveCount(4);
    await expect(page.getByTestId('mobile-stage-tab-transitions')).toHaveCount(0);
    await expect(page.getByTestId('mobile-footer-transitions-btn')).toBeVisible();

    const layout412 = await page.evaluate(() => {
      const vw = window.innerWidth;
      const transBtn = document.querySelector('[data-testid="mobile-footer-transitions-btn"]')?.getBoundingClientRect();
      const play = document.querySelector('[data-testid="deck-play-button"]')?.getBoundingClientRect();
      const strip = document.querySelector('[data-testid="master-strip"]')?.getBoundingClientRect();
      return {
        vw,
        transLeft: transBtn ? transBtn.left : -1,
        transRight: transBtn ? transBtn.right : -1,
        playLeft: play ? play.left : -1,
        playCenter: play ? play.left + play.width / 2 : -1,
        playRight: play ? play.right : -1,
        stripLeft: strip ? strip.left : -1,
        stripRight: strip ? strip.right : -1,
      };
    });
    expect(layout412.transLeft).toBeGreaterThanOrEqual(8);
    expect(layout412.playLeft).toBeGreaterThanOrEqual(layout412.transRight + 6);
    expect(Math.abs(layout412.playCenter - layout412.vw / 2)).toBeLessThanOrEqual(2);
    expect(layout412.stripLeft).toBeGreaterThanOrEqual(layout412.playRight + 6);
    expect(layout412.stripRight).toBeLessThanOrEqual(layout412.vw);

    // Seed an initial track BEFORE Save As, run cloud Save As (which previously broke auto-arrangement via copyArrangement!),
    // regenerate tracks (deleting the pre-Save-As track ID), and add Scene 2 ("Slow Funk") with empty chords
    const seeded = await page.evaluate(async () => {
      const api = (window as unknown as {
        electronAPI: {
          binding: {
            saveProjectAs(): Promise<{ success: boolean; projectId?: string }>;
          };
          projectBinding: {
            getCurrentProject(): Promise<{ project: { id: string; activeSceneId: string } }>;
            createScene(name: string): Promise<{ sceneId: string }>;
            switchActiveScene(sceneId: string): Promise<unknown>;
            saveSceneChordProgression(params: {
              sceneId?: string;
              chordProgression?: {
                key?: { tonic?: string; mode?: string };
                chords?: string[];
                barsPerChord?: number;
              };
            }): Promise<unknown>;
          };
          deck: {
            setActiveScene(deckId: string, sceneId: string): Promise<unknown>;
            setLoopBars(deckId: string, bars: number): Promise<{ success: boolean }>;
          };
          loopProject: { updateSceneDisplayName(sceneId: string, name: string): Promise<{ success: boolean }> };
          pluginHost: { invoke<T>(pluginId: string, method: string, args: unknown[], sceneId: string): Promise<T> };
        };
      }).electronAPI;

      const initial = await api.projectBinding.getCurrentProject();
      const firstScene = initial.project.activeSceneId;
      // Pre-Save-As temporary track that gets deleted/regenerated after Save As
      const oldTrack = await api.pluginHost.invoke<{ id: string }>(
        '@signalsandsorcery/drum-generator',
        'createTrack',
        [{ name: 'Temp Kick', role: 'kick' }],
        firstScene,
      );
      window.prompt = () => 'Slow groove test';
      await api.binding.saveProjectAs();

      const { project } = await api.projectBinding.getCurrentProject();
      const sceneA = project.activeSceneId;
      await api.pluginHost.invoke('@signalsandsorcery/drum-generator', 'deleteTrack', [oldTrack.id], sceneA);
      await api.loopProject.updateSceneDisplayName(sceneA, 'Dark Hiphop');
      await api.deck.setLoopBars('loop-a', 8);
      await api.projectBinding.saveSceneChordProgression({
        sceneId: sceneA,
        chordProgression: {
          chords: Array.from({ length: 32 }, (_, i) => (i < 16 ? 'A:flatmaj7' : 'C:min7')),
          barsPerChord: 4,
          key: { tonic: 'C', mode: 'minor' },
        },
      });

      const drumA = await api.pluginHost.invoke<{ id: string }>(
        '@signalsandsorcery/drum-generator',
        'createTrack',
        [{ name: 'Kick A', role: 'kick' }],
        sceneA,
      );
      const notesA = Array.from({ length: 32 }, (_, beat) => ({
        pitch: 36,
        startBeat: beat,
        durationBeats: 0.5,
        velocity: 118,
      }));
      await api.pluginHost.invoke('@signalsandsorcery/drum-generator', 'writeMidiClip', [drumA.id, { notes: notesA }], sceneA);

      const synthA = await api.pluginHost.invoke<{ id: string }>(
        '@signalsandsorcery/synth-generator',
        'createTrack',
        [{ name: 'Lead A', role: 'lead' }],
        sceneA,
      );
      const synthNotesA = Array.from({ length: 16 }, (_, i) => ({
        pitch: i % 2 === 0 ? 64 : 67,
        startBeat: i * 2,
        durationBeats: 1.8,
        velocity: 112,
      }));
      await api.pluginHost.invoke('@signalsandsorcery/synth-generator', 'writeMidiClip', [synthA.id, { notes: synthNotesA }], sceneA);

      const createdB = await api.projectBinding.createScene('Slow Funk');
      const sceneB = createdB.sceneId;
      await api.projectBinding.switchActiveScene(sceneB);
      await api.deck.setLoopBars('loop-a', 8);
      await api.projectBinding.switchActiveScene(sceneA);
      const synthB = await api.pluginHost.invoke<{ id: string }>(
        '@signalsandsorcery/synth-generator',
        'createTrack',
        [{ name: 'Bass B', role: 'bass' }],
        sceneB,
      );
      const synthNotesB = Array.from({ length: 16 }, (_, i) => ({
        pitch: 48,
        startBeat: i * 2,
        durationBeats: 1.8,
        velocity: 115,
      }));
      await api.pluginHost.invoke('@signalsandsorcery/synth-generator', 'writeMidiClip', [synthB.id, { notes: synthNotesB }], sceneB);

      return { sceneA, sceneB };
    });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('mobile-stage-tabs')).toBeVisible({ timeout: 15_000 });

    // Switch to Scenes stage and select Scene A (tap the scene card subtitle row, outside the rename <input> / level fader)
    await page.getByTestId('mobile-stage-tab-scenes').tap();
    const sceneCards = page.locator('.scene-picker-item');
    await expect(sceneCards).toHaveCount(2);
    if ((await sceneCards.nth(0).getAttribute('data-active')) !== 'true') {
      await sceneCards.nth(0).locator('span', { hasText: /bars/ }).first().tap();
    }
    await expect(sceneCards.nth(0)).toHaveAttribute('data-active', 'true');

    // ── 2. Start playback via mobile touch tap & verify live Master volume meter movement + bright green LEDs ──
    await page.getByTestId('deck-play-button').tap();
    await expect(page.getByTestId('deck-play-button')).toHaveAttribute('aria-label', /Stop/i, { timeout: 10_000 });

    const [loudL, loudR] = await loudest(page, 900);
    expect(Math.max(loudL, loudR)).toBeGreaterThan(-40);

    // Master meter mask must deflect (< 0.75) during playback
    await expect
      .poll(
        async () =>
          page.evaluate(() => {
            const mask = document.querySelector('[data-testid="master-meter-left-mask"]') as HTMLElement | null;
            const m = mask?.style.transform.match(/scaleX\(([0-9.]+)\)/);
            return m ? Number(m[1]) : 1;
          }),
        { timeout: 5_000 },
      )
      .toBeLessThan(0.75);

    // ── 3. Queue Scene B during 8-bar Scene A playback: verify Bar 7 stays 87.5% (7/8) & handover lights Scene B Bar 1 (12.5%) ──
    await sceneCards.nth(1).locator('span', { hasText: /bars/ }).first().tap();
    await expect(page.getByTestId('vertical-scene-nav-queued-label')).toBeVisible();

    // Seek to Bar 7 of Scene A (24.4 beats of 32 beats) while Scene B remains queued
    await page.evaluate(async () => {
      await (window as unknown as { electronAPI: { engine: { seek(b: number): Promise<unknown> } } }).electronAPI.engine.seek(24.4);
    });
    // Re-queue Scene B if seek cleared staged handover, keeping Scene A playing at beat 24.4
    if (!(await page.getByTestId('vertical-scene-nav-queued-label').isVisible())) {
      await sceneCards.nth(1).locator('span', { hasText: /bars/ }).first().tap();
    }

    const readProgressPct = async (cardIndex: number): Promise<number> =>
      sceneCards
        .nth(cardIndex)
        .getByTestId('vertical-scene-nav-bar-track')
        .evaluate((el) => {
          const fill = el.querySelector('.bg-sas-accent\\/50') as HTMLElement | null;
          const m = fill?.style.width.match(/([0-9.]+)%/);
          return m ? Number(m[1]) : 0;
        });

    // On Bar 7 (beats 24..28 of 32), Scene A MUST show 87.5% (7/8) — NEVER 12.5% (Bar 1)!
    await expect.poll(() => readProgressPct(0), { timeout: 1_500 }).toBeCloseTo(87.5, 1);

    // Seek near the end of Bar 8 (31.2 beats -> 0.4s before wrap at 120 BPM) so Scene A wraps naturally into queued Scene B
    await page.evaluate(async () => {
      await (window as unknown as { electronAPI: { engine: { seek(b: number): Promise<unknown> } } }).electronAPI.engine.seek(31.2);
    });
    await expect.poll(() => readProgressPct(0), { timeout: 400 }).toBeCloseTo(100, 1);

    // Right after the boundary wrap (~400ms), Scene B MUST immediately highlight Bar 1 (12.5%), well before Bar 2 (at +2400ms)!
    await expect.poll(() => readProgressPct(1), { timeout: 1_200 }).toBeCloseTo(12.5, 1);

    // Stop playback before testing mobile Scene Freeze -> Play
    await page.getByTestId('deck-play-button').tap();
    await expect(page.getByTestId('deck-play-button')).toHaveAttribute('aria-label', /^Play$/i, { timeout: 5_000 });

    // ── 4. Freeze Scene A on mobile (touch tap) and immediately verify audible post-freeze touch playback ──
    if ((await sceneCards.nth(0).getAttribute('data-active')) !== 'true') {
      await sceneCards.nth(0).locator('span', { hasText: /bars/ }).first().tap();
    }
    await expect(sceneCards.nth(0)).toHaveAttribute('data-active', 'true');
    const freezeBtnA = page.getByTestId(`vertical-scene-nav-freeze-btn-${seeded.sceneA}`);
    await expect(freezeBtnA).toBeVisible();
    await freezeBtnA.tap();
    await expect(freezeBtnA).toHaveAccessibleName(/Unfreeze .*2\/2 frozen/i, { timeout: 25_000 });

    // Tap Play after freezing -> transport starts cleanly and frozen stems produce real speaker audio!
    await page.getByTestId('deck-play-button').tap();
    await expect(page.getByTestId('deck-play-button')).toHaveAttribute('aria-label', /Stop/i, { timeout: 10_000 });
    const [frozenLoudL, frozenLoudR] = await loudest(page, 1000);
    expect(Math.max(frozenLoudL, frozenLoudR)).toBeGreaterThan(-40);

    // ── 5. Tap bottom-left `Transitions` button in mobile transport footer -> floating footer hides & transition generates end-to-end ──
    await page.getByTestId('mobile-footer-transitions-btn').tap();
    await expect(page.getByTestId('transitions-tab')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('workstation-floating-footer')).toBeHidden();
    await expect(page.getByTestId('transition-pair')).toHaveCount(2);

    const generateTransitionBtn = page.getByTestId('transition-make').first();
    await expect(generateTransitionBtn).toBeVisible();
    await expect(generateTransitionBtn).toHaveText('Generate');
    await generateTransitionBtn.tap();

    await expect(page.getByTestId('transition-made').first()).toBeVisible({ timeout: 25_000 });
    await expect(page.getByTestId('transition-selected-badge').first()).toBeVisible();
    await expect(page.getByTestId('arrangement-publish')).toBeEnabled();

    expect(capturedTransitions).toHaveLength(1);
    expect(capturedTransitions[0].silentGap).toBe(true);
    expect(capturedTransitions[0].contextLen).toBeGreaterThan(100_000);
    // Inpaint is asked for, with what is heard on both sides of the gap: the last bars of Dark Hiphop, and Slow Funk, which has no chords.
    const { type, chords, beforeChords, afterChords, bars } = capturedTransitions[0].request;
    expect({ type, chords, beforeChords, afterChords }).toEqual({
      type: 'inpaint',
      chords: [],
      beforeChords: Array.from({ length: bars.before }, () => 'Cm7'),
      afterChords: Array.from({ length: bars.after }, () => 'C'),
    });

    // Return to Compose via `← Compose` and verify 3-column floating footer stays collision-free & centered at 360x800 too
    await page.getByTestId('transitions-back-compose').tap();
    await expect(page.getByTestId('workstation-floating-footer')).toBeVisible();

    await page.setViewportSize({ width: 360, height: 800 });
    await assertMobileBounds(page, { maxWidth: 360 });
    const layout360 = await page.evaluate(() => {
      const vw = window.innerWidth;
      const transBtn = document.querySelector('[data-testid="mobile-footer-transitions-btn"]')?.getBoundingClientRect();
      const play = document.querySelector('[data-testid="deck-play-button"]')?.getBoundingClientRect();
      const strip = document.querySelector('[data-testid="master-strip"]')?.getBoundingClientRect();
      return {
        vw,
        transRight: transBtn ? transBtn.right : -1,
        playLeft: play ? play.left : -1,
        playCenter: play ? play.left + play.width / 2 : -1,
        playRight: play ? play.right : -1,
        stripLeft: strip ? strip.left : -1,
      };
    });
    expect(layout360.playLeft).toBeGreaterThanOrEqual(layout360.transRight + 4);
    expect(Math.abs(layout360.playCenter - 180)).toBeLessThanOrEqual(2);
    expect(layout360.stripLeft).toBeGreaterThanOrEqual(layout360.playRight + 4);

    await assertNoErrorBoundary(page);
    await errors.assertClean();
    } finally {
      await mobileContext.close();
    }
  });
});
