/** No new 3D glyph is drawn while sound plays: making a WebGL context and its shaders can stop the page for most of a second. */
import type { CompiledLabGlyph } from '../glyph-compiler';

const bake = jest.fn(async (glyph: CompiledLabGlyph) => `picture of ${glyph.digest}`);
const disposeBaker = jest.fn();
jest.mock('../vendor/minstrel-glyph-engine', () => ({
  bakeLabGlyph3DDataUrl: bake,
  disposeLabGlyph3DBaker: disposeBaker,
  mountLabGlyphInspector3D: jest.fn(),
}));

import { areThreeGlyphsHeld, getThreeGlyphDataUrlCached, holdThreeGlyphs, requestThreeGlyphDataUrl } from '../three-glyph-bridge';

const glyph = (digest: string): CompiledLabGlyph => ({ digest }) as CompiledLabGlyph;
const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 20));

beforeAll(() => {
  Object.defineProperty(window.navigator, 'userAgent', { value: 'a browser', configurable: true });
  jest.spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue({ isContextLost: () => false, getExtension: () => null } as unknown as RenderingContext);
});
afterEach(() => { holdThreeGlyphs(false); bake.mockClear(); disposeBaker.mockClear(); });

describe('a 3D glyph that is asked for', () => {
  it('is drawn at once in silence, only once, and releases the offscreen baker when Play starts', async () => {
    expect(await requestThreeGlyphDataUrl(glyph('a'))).toBe('picture of a');
    expect(await requestThreeGlyphDataUrl(glyph('a'))).toBe('picture of a');
    expect(bake).toHaveBeenCalledTimes(1);
    holdThreeGlyphs(true);
    await settle();
    expect(disposeBaker).toHaveBeenCalledTimes(1);
  });

  it('waits for the end of the sound, and is drawn then', async () => {
    holdThreeGlyphs(true);
    const asked = requestThreeGlyphDataUrl(glyph('b'));
    await settle();
    expect([areThreeGlyphsHeld(), bake.mock.calls.length, getThreeGlyphDataUrlCached(glyph('b'))]).toEqual([true, 0, null]);
    holdThreeGlyphs(false);
    expect(await asked).toBe('picture of b');
  });

  it('waits when Play comes between two pictures', async () => {
    bake.mockImplementationOnce(async one => { holdThreeGlyphs(true); return `picture of ${one.digest}`; });
    const [first, second] = [requestThreeGlyphDataUrl(glyph('c')), requestThreeGlyphDataUrl(glyph('d'))];
    expect(await first).toBe('picture of c');
    await settle();
    expect(bake).toHaveBeenCalledTimes(1);
    holdThreeGlyphs(false);
    expect(await second).toBe('picture of d');
  });

  it('is not drawn when nobody wants it any more, also if the sound began again at once', async () => {
    holdThreeGlyphs(true);
    const unwanted = new AbortController();
    const [gone, kept] = [requestThreeGlyphDataUrl(glyph('e'), 128, unwanted.signal), requestThreeGlyphDataUrl(glyph('f'))];
    await settle();
    unwanted.abort();
    holdThreeGlyphs(false);
    holdThreeGlyphs(true);
    await settle();
    expect(bake).not.toHaveBeenCalled();
    holdThreeGlyphs(false);
    expect([await gone, await kept]).toEqual(['', 'picture of f']);
    expect(bake).toHaveBeenCalledTimes(1);
  });
});
