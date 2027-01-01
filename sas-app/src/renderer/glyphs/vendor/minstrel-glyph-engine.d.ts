import type { CompiledLabGlyph } from '../glyph-compiler';

export interface LabInspector3DMotion {
  isPlaying?: boolean;
  progress?: number;
  barIndex?: number | null;
  audioPulse?: number;
  timeSec?: number;
}

export interface LabInspector3DHandle {
  setGlyph(nextGlyph: CompiledLabGlyph): void;
  renderFrame(motion?: LabInspector3DMotion): void;
  dispose(): void;
}

export function bakeLabGlyph3DDataUrl(
  labGlyph: CompiledLabGlyph,
  options?: { size?: number }
): Promise<string>;

export function disposeLabGlyph3DBaker(): void;

export function mountLabGlyphInspector3D(
  canvas: HTMLCanvasElement,
  initialLabGlyph: CompiledLabGlyph
): Promise<LabInspector3DHandle | null>;

export function compileFromLabGlyphRecipe(
  labGlyph: CompiledLabGlyph | Record<string, unknown>,
  index?: number
): Record<string, unknown>;

export function normalizeRunepactV1Manifest(
  manifest: Record<string, unknown>
): Record<string, unknown>;
