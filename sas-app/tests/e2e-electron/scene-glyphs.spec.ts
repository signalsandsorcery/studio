import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { allow, compose, heard, silent, tool } from './tones';

/*
 * The 3D glyphs on Desktop, by what is drawn and not by what the page says: a glyph that could not be drawn in 3D becomes
 * a flat picture under the same label. So this counts the draws of every WebGL context, reads the pixels, and asks that
 * no context stays behind, on a computer without a graphics card too.
 */

type Seen = { live: number; made: number; draws: number; failed: string[]; renderer: string };
type Probe = { read(): Seen };
const CARDS = 14; // more than the contexts a phone or WebKit allows at once

/** Runs before the page's own code: every WebGL context the page asks for is followed from then on. */
function follow(): void {
  type GL = WebGL2RenderingContext;
  const all: Array<{ ref: WeakRef<GL>; draws: number }> = [];
  const byContext = new WeakMap<GL, { draws: number }>();
  const failed: string[] = [];
  let renderer = '';
  for (const Canvas of [HTMLCanvasElement, OffscreenCanvas]) {
    const proto = Canvas.prototype as unknown as { getContext(...args: unknown[]): unknown };
    const real = proto.getContext;
    proto.getContext = function (...args: unknown[]): unknown {
      const context = real.apply(this, args);
      if (context instanceof WebGL2RenderingContext && !byContext.has(context)) {
        const entry = { ref: new WeakRef(context), draws: 0 };
        all.push(entry); byContext.set(context, entry);
        const info = context.getExtension('WEBGL_debug_renderer_info');
        if (info) renderer = String(context.getParameter(info.UNMASKED_RENDERER_WEBGL));
      }
      return context;
    };
  }
  const gl = WebGL2RenderingContext.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of ['drawElements', 'drawArrays', 'drawElementsInstanced', 'drawArraysInstanced']) {
    const real = gl[name]!;
    gl[name] = function (this: GL, ...args: unknown[]): unknown {
      const entry = byContext.get(this); if (entry) entry.draws++;
      return real.apply(this, args);
    };
  }
  const link = gl.linkProgram!;
  gl.linkProgram = function (this: GL, program: unknown): unknown {
    const answer = link.call(this, program);
    if (!this.getProgramParameter(program as WebGLProgram, this.LINK_STATUS) && !this.isContextLost()) {
      failed.push(this.getProgramInfoLog(program as WebGLProgram) ?? 'a program did not link');
    }
    return answer;
  };
  (window as unknown as { glyphProbe: Probe }).glyphProbe = { read: () => ({
    live: all.filter(({ ref }) => { const context = ref.deref(); return context !== undefined && !context.isContextLost(); }).length,
    made: all.length, draws: all.reduce((sum, { draws }) => sum + draws, 0), failed, renderer,
  }) };
}

const seen = (page: Page): Promise<Seen> => page.evaluate(() => (window as unknown as { glyphProbe: Probe }).glyphProbe.read());

/** What a picture holds: the part of it that is not clear, and how far its colours part. */
const pixels = (page: Page, src: string): Promise<{ filled: number; spread: number }> => page.evaluate(async src => {
  const image = new Image(); image.src = src; await image.decode();
  const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d')!; context.drawImage(image, 0, 0);
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  let filled = 0; const sum = [0, 0, 0], square = [0, 0, 0];
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3]! < 8) continue;
    filled++;
    for (let c = 0; c < 3; c++) { sum[c]! += data[i + c]!; square[c]! += data[i + c]! ** 2; }
  }
  const spread = Math.max(...sum.map((total, c) => Math.sqrt(Math.max(0, square[c]! / filled - (total / filled) ** 2))));
  return { filled: filled / (data.length / 4), spread };
}, src);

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
    await page.waitForTimeout(1500); // the drawer of the cards goes 0.4 s after its last card
    const idle = await seen(page);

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
    expect.soft(idle.live, 'contexts left after the cards').toBe(0);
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
