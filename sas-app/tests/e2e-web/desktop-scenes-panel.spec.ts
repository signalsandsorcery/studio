/**
 * Regression guard for Desktop Web Lab Scene panel & footer Click removal:
 * 1. In full-width desktop layout (>= 640px), `data-mobile-stage` is absent, Scenes opens
 *    alongside Contract on launch and stays open when adding scenes so multiple scenes remain
 *    visible, and when collapsed (by toggling, opening another panel, or persisted localStorage
 *    across reload), clicking the Scenes header or footer SceneTab reliably re-opens the Scene
 *    panel without snapping back to Contract.
 * 2. Resizing between desktop (1440x900) and mobile (390x844) while Scenes is open transitions
 *    cleanly into the mobile `Scenes` stage (never blank) and back to desktop layout.
 * 3. Neither `web-metronome-toggle` nor `desktop-metronome-toggle` ("Click") renders in the
 *    bottom-left transport footer.
 */
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { launchStudio } from './helpers/studio-harness';

test('desktop Web Lab opens Scenes panel, keeps multiple scenes visible on Add Scene, survives reload and resize, and has no footer Click button @web', async ({ page }) => {
  const errors = await launchStudio(page, {
    viewport: { width: 1440, height: 900 },
    e2eTestMode: true,
  });

  const workstation = page.getByTestId('loop-workstation');
  const scenesSection = page.getByTestId('accordion-section-scenes');
  const scenesHeader = page.getByTestId('accordion-header-scenes');
  const chordsHeader = page.getByTestId('accordion-header-chords');
  const sceneRows = scenesSection.getByTestId('vertical-scene-nav-scene');
  const addSceneBtn = scenesSection.getByTestId('vertical-scene-nav-add-btn');

  // No footer "Click" button in bottom-left transport bar, while the SceneTab Glyph dock remains present.
  await expect(page.getByTestId('web-metronome-toggle')).toHaveCount(0);
  await expect(page.getByTestId('desktop-metronome-toggle')).toHaveCount(0);
  await expect(page.getByTestId('left-deck-scene-tab-glyph-dock-canvas')).toBeVisible();

  // Web Lab must expose ONLY Scenes + the 3 core panels (Contract, Drums, Synths) — never Electron local panels.
  const renderedPanels = await page.evaluate(() =>
    [...document.querySelectorAll('[data-testid^="accordion-section-"]')].map((el) =>
      el.getAttribute('data-testid'),
    ),
  );
  expect(renderedPanels).toEqual([
    'accordion-section-scenes',
    'accordion-section-chords',
    'accordion-section-drums',
    'accordion-section-synths',
  ]);

  // Desktop layout must not carry `data-mobile-stage` or show `mobile-stage-tabs`.
  await expect(workstation).not.toHaveAttribute('data-mobile-stage');
  await expect(page.getByTestId('mobile-stage-tabs')).toBeHidden();

  // Initial desktop launch opens Scenes alongside Contract.
  await expect(scenesHeader).toHaveAttribute('aria-expanded', 'true');
  await expect(chordsHeader).toHaveAttribute('aria-expanded', 'true');
  await expect(addSceneBtn).toBeVisible();
  await expect(sceneRows).toHaveCount(1);

  // Simulate a browser with persisted collapsed Scenes (`scenes: false, chords: true`) across reload,
  // then verify clicking the collapsed Scenes header on desktop opens it and keeps it open.
  await scenesHeader.click();
  await expect(scenesHeader).toHaveAttribute('aria-expanded', 'false');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(workstation).toBeVisible();
  await expect(scenesHeader).toHaveAttribute('aria-expanded', 'false');

  await scenesHeader.click();
  await expect(scenesHeader).toHaveAttribute('aria-expanded', 'true');
  await page.waitForTimeout(250);
  await expect(scenesHeader).toHaveAttribute('aria-expanded', 'true');
  await expect(addSceneBtn).toBeVisible();

  // Adding a second scene on desktop keeps Scenes open alongside Contract so multiple scenes are visible.
  await addSceneBtn.click();
  await expect(sceneRows).toHaveCount(2);
  await expect(scenesHeader).toHaveAttribute('aria-expanded', 'true');
  await expect(chordsHeader).toHaveAttribute('aria-expanded', 'true');
  await expect(sceneRows.nth(0)).toBeVisible();
  await expect(sceneRows.nth(1)).toBeVisible();

  // Adding a third scene also keeps Scenes open with all three listed.
  await addSceneBtn.click();
  await expect(sceneRows).toHaveCount(3);
  await expect(scenesHeader).toHaveAttribute('aria-expanded', 'true');

  // Opening Drums collapses Scenes and shows the multi-scene count subtitle on the desktop header;
  // clicking the Scenes header again re-opens the Scene panel cleanly with all 3 scenes visible.
  await page.getByTestId('accordion-header-@signalsandsorcery/drum-generator').click();
  await expect(scenesHeader).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('accordion-subtitle-scenes')).toContainText('3 scenes');

  await scenesHeader.click();
  await expect(scenesHeader).toHaveAttribute('aria-expanded', 'true');
  await expect(chordsHeader).toHaveAttribute('aria-expanded', 'false');
  for (let i = 0; i < 3; i++) {
    await expect(sceneRows.nth(i)).toBeVisible();
  }

  // Shrinking the browser below 640px while Scenes is open transitions cleanly into the mobile
  // `Scenes` stage (never a blank workstation) with the `Scenes` tab selected and count = 3.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(workstation).toHaveAttribute('data-mobile-stage', 'scenes');
  await expect(page.getByTestId('mobile-stage-tab-scenes')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('mobile-stage-count-scenes')).toHaveText('3');
  await expect(scenesSection).toBeVisible();
  const mobileScenesBox = await scenesSection.boundingBox();
  expect(mobileScenesBox?.height ?? 0).toBeGreaterThan(150);
  await expect(page.getByTestId('web-metronome-toggle')).toHaveCount(0);

  // Widening back to full desktop width restores desktop layout cleanly.
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(workstation).not.toHaveAttribute('data-mobile-stage');
  await expect(page.getByTestId('mobile-stage-tabs')).toBeHidden();
  await expect(scenesHeader).toHaveAttribute('aria-expanded', 'true');
  await expect(sceneRows).toHaveCount(3);

  await errors.assertClean();
});
