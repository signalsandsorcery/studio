import type { Page } from '@playwright/test';

/*
 * The 3D glyphs by what is drawn and not by what the page says: a glyph that could not be drawn in 3D becomes a flat picture
 * under the same label. So this counts the draws of every WebGL context, reads the pixels, and sees which contexts stay behind.
 */

type Seen = { live: number; made: number; draws: number; failed: string[]; renderer: string };
type Probe = { read(): Seen };
/** More scenes than the contexts a phone or WebKit allows at once. */
export const CARDS = 14;

/** Runs before the page's own code: every WebGL context the page asks for is followed from then on. */
export function follow(): void {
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

export const seen = (page: Page): Promise<Seen> => page.evaluate(() => (window as unknown as { glyphProbe: Probe }).glyphProbe.read());

/** What a picture holds: the part of it that is not clear, and how far its colours part. */
export const pixels = (page: Page, src: string): Promise<{ filled: number; spread: number }> => page.evaluate(async src => {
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
