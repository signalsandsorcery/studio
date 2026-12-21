/**
 * Pure helper syncing active scene / generated contract chord progressions
 * into BrowserAudioEngine.setChordProgression().
 */

export interface ChordTargetEngine {
  setChordProgression(chords: string[]): { success: boolean; count: number };
}

export interface SceneWithChords {
  id: string;
  chordProgression?: {
    chords?: unknown;
  } | null;
}

export function extractSceneChordSymbols(scene?: SceneWithChords | null): string[] {
  const raw = scene?.chordProgression?.chords;
  if (!Array.isArray(raw)) return [];
  return raw.filter((c): c is string => typeof c === 'string' && c.trim().length > 0);
}

export function syncActiveSceneChords(opts: {
  audioEngine: ChordTargetEngine;
  scenes: SceneWithChords[];
  activeSceneId?: string | null;
}): string[] {
  const target =
    (opts.activeSceneId ? opts.scenes.find((s) => s.id === opts.activeSceneId) : undefined) ??
    opts.scenes[0] ??
    null;
  const chords = extractSceneChordSymbols(target);
  opts.audioEngine.setChordProgression(chords);
  return chords;
}

export function syncGeneratedContractChords(opts: {
  audioEngine: ChordTargetEngine;
  result?: { success?: boolean; chords?: unknown } | null;
}): string[] | null {
  if (!opts.result?.success || !Array.isArray(opts.result.chords)) return null;
  const chords = opts.result.chords.filter(
    (c): c is string => typeof c === 'string' && c.trim().length > 0,
  );
  if (chords.length === 0) return null;
  opts.audioEngine.setChordProgression(chords);
  return chords;
}
