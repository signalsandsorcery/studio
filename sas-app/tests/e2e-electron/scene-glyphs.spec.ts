import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { allow, compose, heard, silent, tool } from './tones';
import { CARDS, follow, pixels, seen } from '../flows/glyph-probe';

/*
 * The 3D glyphs on Desktop, measured by ../flows/glyph-probe.ts: they are drawn, and no context stays behind, on a computer
 * without a graphics card too.
 */

test.describe('the 3D glyphs of the scenes', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(180_000);

  test('are drawn in 3D on every card, the dock and the inspector, and leave no WebGL context behind', async ({ page, electronApp }, info) => {
    const errors: string[] = [];
    page.on('console', message => {
      if (message.type() === 'error' || /content security policy|webgl|shader|three\./i.test(message.text())) errors.push(message.text());
    });
    page.on('pageerror', error => errors.push(String(error)));
    await allow(electronApp);
    await page.context().addInitScript(follow);
    const { sceneId } = await compose(page, name => info.outputPath(name), [['synth', 480, 0.1]]);
    const keys = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];
    for (let i = 1; i < CARDS - 1; i++) { // a new project has one scene, and compose adds one
      const id = String((await tool(page, 'scene_create', { name: `Part ${i}` })).sceneId);
      await tool(page, 'scene_activate', { sceneId: id });
      const key = keys[i % keys.length]!;
      await tool(page, 'set_musical_context', { key: `${key} ${i % 2 ? 'minor' : 'major'}`, chords: i % 2 ? `${key}m - ${key}m` : `${key} - ${key}` });
    }
    await tool(page, 'scene_activate', { sceneId });

    const badges = page.locator('[data-testid*="-glyph-badge-"]');
    if (await badges.count() === 0) await page.getByText('Scenes', { exact: true }).first().click();
    await expect(badges).toHaveCount(CARDS, { timeout: 15_000 });
    // Without a graphics card Chromium gives no WebGL, and then the same glyphs are drawn flat, and say so.
    const webgl = await electronApp.evaluate(({ app }) => !/^(disabled|unavailable)/.test(app.getGPUFeatureStatus().webgl));
    const wanted = webgl ? 'three-3d' : 'fallback-2d';
    console.log('[glyphs] WebGL:', webgl);
    await expect(page.locator(`[data-testid*="-glyph-badge-"][data-glyph-renderer="${wanted}"]`)).toHaveCount(CARDS, { timeout: 15_000 });
    const drawn = await seen(page);
    const pictures = await badges.locator('img').evaluateAll(all => all.map(image => (image as HTMLImageElement).src));
    const cards = await Promise.all(pictures.map(src => pixels(page, src)));

    const dock = page.getByTestId('left-deck-scene-tab-glyph-dock');
    await expect(dock).toHaveAttribute('data-glyph-renderer', wanted, { timeout: 15_000 });
    const dockPixels = await pixels(page, await page.getByTestId('left-deck-scene-tab-glyph-dock-canvas').evaluate(canvas => (canvas as HTMLCanvasElement).toDataURL()));
    await page.waitForTimeout(1500);
    const idle = await seen(page);
    await expect.poll(async () => (await seen(page)).live, { timeout: 40_000, intervals: [1000] }).toBe(0).catch(() => undefined);
    const rested = await seen(page);

    await page.getByTestId('left-deck-scene-tab-glyph-dock-btn').click();
    const canvas = page.getByTestId('left-deck-scene-tab-glyph-inspector-canvas');
    const inspectorDraws = webgl && await expect.poll(async () => (await seen(page)).draws, { timeout: 15_000 }).toBeGreaterThan(idle.draws + 20).then(() => true, () => false);
    const open = await seen(page);
    // Its own picture where it can be read: a notice may lie over it. Only a WebGL canvas has to be photographed.
    const picture = async (): Promise<string> => await canvas.evaluate(node => node instanceof HTMLImageElement ? node.src
      : (node as HTMLCanvasElement).getContext('2d') ? (node as HTMLCanvasElement).toDataURL() : null)
      ?? `data:image/png;base64,${(await canvas.screenshot()).toString('base64')}`;
    const inspector = await pixels(page, await picture());
    await page.screenshot({ path: info.outputPath('glyphs.png') });

    // Play without the mouse, as the space bar does: a press outside the inspector closes it.
    const press = (): Promise<void> => page.getByTestId('deck-play-button').first().dispatchEvent('click');
    await press();
    await heard(page);
    const started = await seen(page);
    const still = await pixels(page, await picture());
    const playing = await seen(page);
    await press();
    await silent(page);
    const stopped = (await seen(page)).draws;
    const again = webgl && await expect.poll(async () => (await seen(page)).draws, { timeout: 15_000 }).toBeGreaterThan(stopped + 20).then(() => true, () => false);
    await page.getByTestId('left-deck-scene-tab-glyph-inspector-close').click();
    await expect(page.getByTestId('left-deck-scene-tab-glyph-inspector')).toHaveCount(0);
    await page.waitForTimeout(500);
    const closed = await seen(page);
    // Looked at again and again: each opening takes a context of its own, and none may wait for the garbage collector.
    for (let i = 0; webgl && i < CARDS; i++) {
      const { made } = await seen(page);
      await page.getByTestId('left-deck-scene-tab-glyph-dock-btn').click();
      await expect.poll(async () => (await seen(page)).made).toBeGreaterThan(made);
      await page.getByTestId('left-deck-scene-tab-glyph-inspector-close').click();
    }
    await page.waitForTimeout(500);
    const often = await seen(page);
    const devtools = await page.context().newCDPSession(page);
    await devtools.send('HeapProfiler.collectGarbage');
    const collected = await seen(page);
    console.log('[glyphs]', JSON.stringify({ drawn, idle, open, playing, closed, often, collected, cards, dockPixels, inspector, inspectorDraws, still, drawsPlaying: playing.draws - started.draws, again, errors }, null, 1));

    if (webgl) expect.soft(drawn.draws, 'the cards were drawn by WebGL').toBeGreaterThan(CARDS);
    for (const [i, card] of cards.entries()) {
      expect.soft(card.filled, `card ${i} is not clear`).toBeGreaterThan(0.3);
      expect.soft(card.spread, `card ${i} has colours`).toBeGreaterThan(8);
    }
    expect.soft(new Set(pictures).size, 'other scenes, other glyphs').toBeGreaterThan(CARDS / 2);
    expect.soft(dockPixels.spread).toBeGreaterThan(8);
    expect.soft(inspectorDraws, 'the inspector draws').toBe(webgl);
    expect.soft(inspector.spread).toBeGreaterThan(8);
    expect.soft(collected.failed, 'shaders').toEqual([]);
    expect.soft(idle.live, 'one context stays ready for the next card').toBeLessThanOrEqual(1);
    expect.soft(rested.live, 'and goes when none comes for half a minute').toBe(0);
    expect.soft(playing.live, 'contexts left once playback starts').toBe(0);
    expect.soft(playing.draws - started.draws, 'draws while it plays').toBe(0);
    expect.soft(still.spread, 'its picture stands in while it plays').toBeGreaterThan(8);
    expect.soft(again, 'the inspector is live again after Stop').toBe(webgl);
    expect.soft(closed.live, 'contexts left after the inspector').toBe(0);
    expect.soft(often.live, 'contexts left after opening it many times').toBe(0);
    if (webgl && process.platform === 'win32') expect.soft(open.renderer, 'Windows draws through Direct3D').toContain('Direct3D');
    expect.soft(errors.filter(text => !text.includes('GL Driver Message (OpenGL, Performance') && /content security policy|webgl|shader|three|glyph|unhandled/i.test(text))).toEqual([]);
  });
});
