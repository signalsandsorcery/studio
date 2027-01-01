/**
 * Studio / Web Lab Bridge to the Shared Three.js 3D Glyph Engine
 *
 * Lazily loads `./vendor/minstrel-glyph-engine` (bundled from the exact Three.js WebGPU / WebGL2 / TSL
 * prototype engine running on Minstrel) ONLY in real browser runtimes, keeping Jest `jsdom` tests
 * synchronous and preserving Tier-0 DAW Audio Priority (`0` persistent WebGL contexts during playback,
 * recording, freezing, or bouncing).
 */

import type { CompiledLabGlyph } from './glyph-compiler';
import type { LabInspector3DHandle, LabInspector3DMotion } from './vendor/minstrel-glyph-engine';

export type { LabInspector3DHandle, LabInspector3DMotion };

interface MinstrelGlyphEngineModule {
  bakeLabGlyph3DDataUrl(
    labGlyph: CompiledLabGlyph,
    options?: { size?: number }
  ): Promise<string>;
  disposeLabGlyph3DBaker?(): void;
  mountLabGlyphInspector3D(
    canvas: HTMLCanvasElement,
    initialLabGlyph: CompiledLabGlyph
  ): Promise<LabInspector3DHandle | null>;
}

const threeDataUrlCache = new Map<string, string>();
const MAX_CACHE_ENTRIES = 160;
let enginePromise: Promise<MinstrelGlyphEngineModule | null> | null = null;

let webgl2: boolean | null = null;

/** Asked once, on a canvas of its own whose context is given back at once. Without a graphics card there may be none. */
function hasWebGL2(): boolean {
  if (webgl2 === null) {
    try {
      const context = document.createElement('canvas').getContext('webgl2');
      webgl2 = context !== null && !context.isContextLost();
      context?.getExtension('WEBGL_lose_context')?.loseContext();
    } catch {
      webgl2 = false;
    }
  }
  return webgl2;
}

/** Whether glyphs are drawn in 3D here; where they are not, the 2D drawing takes their place everywhere. */
export function canUseThreeGlyphEngine(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
  if (/jsdom|happy-dom/i.test(ua)) return false;
  return hasWebGL2();
}

function loadEngine(): Promise<MinstrelGlyphEngineModule | null> {
  if (!canUseThreeGlyphEngine()) return Promise.resolve(null);
  if (!enginePromise) {
    enginePromise = import('./vendor/minstrel-glyph-engine')
      .then((mod) => mod as unknown as MinstrelGlyphEngineModule)
      .catch(() => null);
  }
  return enginePromise;
}

function makeCacheKey(glyph: CompiledLabGlyph, size: number): string {
  return `${size}|${glyph.digest}`;
}

export function getThreeGlyphDataUrlCached(glyph: CompiledLabGlyph, size = 128): string | null {
  return threeDataUrlCache.get(makeCacheKey(glyph, size)) ?? null;
}

let held = false;
let release: () => void = () => undefined;
let free: Promise<void> = Promise.resolve();
let last: Promise<unknown> = Promise.resolve();

/**
 * While sound plays no new 3D picture is drawn: a WebGL context and its shaders can stop the whole page for most of a
 * second (on Windows, through Direct3D). The flat drawing stands in, and what was asked for meanwhile is drawn afterwards.
 */
export function holdThreeGlyphs(hold: boolean): void {
  if (hold === held) return;
  held = hold;
  if (hold) {
    free = new Promise(resolve => { release = resolve; });
    if (enginePromise) void enginePromise.then((eng) => eng?.disposeLabGlyph3DBaker?.());
  } else {
    release();
  }
}

export function areThreeGlyphsHeld(): boolean {
  return held;
}

/** One at a time, so that a Play between two pictures holds the second. Empty when nobody wants it any more. */
export function requestThreeGlyphDataUrl(glyph: CompiledLabGlyph, size = 128, signal?: AbortSignal): Promise<string> {
  const hit = threeDataUrlCache.get(makeCacheKey(glyph, size));
  if (hit) return Promise.resolve(hit);
  const mine = last.then(async () => {
    while (held && !signal?.aborted) await free;
    return signal?.aborted ? '' : bake(glyph, size);
  });
  last = mine.catch(() => undefined);
  return mine;
}

async function bake(glyph: CompiledLabGlyph, size: number): Promise<string> {
  const key = makeCacheKey(glyph, size);
  const hit = threeDataUrlCache.get(key);
  if (hit) return hit;

  const engine = await loadEngine();
  if (!engine) return '';
  const url = await engine.bakeLabGlyph3DDataUrl(glyph, { size });
  if (url) {
    if (threeDataUrlCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = threeDataUrlCache.keys().next().value;
      if (oldest !== undefined) threeDataUrlCache.delete(oldest);
    }
    threeDataUrlCache.set(key, url);
  }
  return url;
}

export async function mountThreeGlyphInspector(
  canvas: HTMLCanvasElement,
  glyph: CompiledLabGlyph
): Promise<LabInspector3DHandle | null> {
  const engine = await loadEngine();
  if (!engine) return null;
  return engine.mountLabGlyphInspector3D(canvas, glyph);
}
