/** The 3D glyphs in a browser, measured by ../flows/glyph-probe.ts: each scene has its own, and no WebGL context stays behind. */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { CARDS, follow, pixels, seen } from '../flows/glyph-probe';
import { openNewProject } from './helpers/page-host';

type Scenes = { electronAPI: { projectBinding: { createScene(name: string): Promise<{ success: boolean }> } } };

test('scene-glyphs: every card, the dock and the inspector are drawn, and leave no WebGL context behind @web', async ({ page }, info) => {
  test.setTimeout(120_000);
  await page.addInitScript(follow);
  await openNewProject(page, 'Glyphs');
  await page.evaluate(async (cards) => {
    const { projectBinding } = (window as unknown as Scenes).electronAPI;
    for (let i = 1; i < cards; i += 1) if (!(await projectBinding.createScene(`Part ${i}`)).success) throw Error(`no scene ${i}`);
  }, CARDS);
  const scenes = page.getByTestId('accordion-header-scenes');
  if ((await scenes.getAttribute('aria-expanded')) === 'false') await scenes.click();

  const badges = page.locator('[data-testid*="-glyph-badge-"]');
  await expect(badges).toHaveCount(CARDS, { timeout: 15_000 });
  // A browser without WebGL draws the same glyphs flat, and says so.
  const webgl = await page.evaluate(() => {
    const context = document.createElement('canvas').getContext('webgl2');
    context?.getExtension('WEBGL_lose_context')?.loseContext(); // this one is ours, and is not to be counted
    return !!context;
  });
  const wanted = webgl ? 'three-3d' : 'fallback-2d';
  await expect(page.locator(`[data-testid*="-glyph-badge-"][data-glyph-renderer="${wanted}"]`)).toHaveCount(CARDS, { timeout: 20_000 });
  const drawn = await seen(page);
  const pictures = await badges.locator('img').evaluateAll((all) => all.map((image) => (image as HTMLImageElement).src));
  expect(pictures).toHaveLength(CARDS);
  for (const [i, src] of pictures.entries()) {
    const card = await pixels(page, src);
    expect.soft(card.filled, `card ${i} is not clear`).toBeGreaterThan(0.3);
    expect.soft(card.spread, `card ${i} has colours`).toBeGreaterThan(8);
  }
  await expect(page.getByTestId('left-deck-scene-tab-glyph-dock')).toHaveAttribute('data-glyph-renderer', wanted, { timeout: 15_000 });

  await page.waitForTimeout(1500); // the drawer of the cards goes 0.4 s after its last card
  const idle = await seen(page);
  await page.getByTestId('left-deck-scene-tab-glyph-dock-btn').click();
  const canvas = page.getByTestId('left-deck-scene-tab-glyph-inspector-canvas');
  await expect(canvas).toBeVisible();
  if (webgl) await expect.poll(async () => (await seen(page)).draws, { message: 'the inspector draws', timeout: 15_000 }).toBeGreaterThan(idle.draws + 20);
  const inspector = await pixels(page, `data:image/png;base64,${(await canvas.screenshot({ path: info.outputPath('inspector.png') })).toString('base64')}`);
  await page.getByTestId('left-deck-scene-tab-glyph-inspector-close').click();
  // Looked at again and again: each opening takes a context of its own, and none may wait for the garbage collector.
  for (let i = 0; webgl && i < CARDS; i += 1) {
    const { made } = await seen(page);
    await page.getByTestId('left-deck-scene-tab-glyph-dock-btn').click();
    await expect.poll(async () => (await seen(page)).made).toBeGreaterThan(made);
    await page.getByTestId('left-deck-scene-tab-glyph-inspector-close').click();
  }
  await page.waitForTimeout(500);
  const often = await seen(page);
  console.log('[glyphs]', JSON.stringify({ webgl, drawn, idle, often, inspector }));

  if (webgl) expect.soft(drawn.draws, 'the cards were drawn by WebGL').toBeGreaterThan(CARDS);
  expect.soft(inspector.spread, 'the inspector has colours').toBeGreaterThan(8);
  expect.soft(often.failed, 'shaders').toEqual([]);
  expect.soft(idle.live, 'contexts left after the cards').toBe(0);
  expect.soft(often.live, 'contexts left after opening it many times').toBe(0);
});
