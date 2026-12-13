/**
 * Friendly layer handles — the ONE naming vocabulary every surface shares
 * (Steve, 2026-08-06: "a readable unique name for each track … like kick1;
 * the role alone could cause confusion").
 *
 * A handle is <singular-family><n>: kick1, kick2, bass1, arp3 … numbered in
 * stem_refs order ACROSS THE WHOLE PROJECT (scenes included), so every layer
 * has a unique, meaningful, speakable name. Deterministic function of the
 * manifest — the grid rows, the LLM matrix/edit prompts, the lowered
 * contract's stem_refs.name, and the Ableton export track names all derive
 * from here and therefore always agree.
 */
import type { BundleManifest } from './manifest';
import { RHYTHM_HANDLE_BASE } from './rhythm';
import { normalizeRole } from './theory';

/** Families whose plural token reads badly with a number ("kicks1"). */
const SINGULAR: Record<string, string> = {
  kicks: 'kick',
  snares: 'snare',
  hats: 'hat',
  cymbals: 'cymbal',
  drums: 'drum',
  '808s': '808',
  pads: 'pad',
  vocals: 'vocal',
  bells: 'bell',
  chords: 'chord',
  atmospheres: 'atmo',
};

export function handleBase(role: string | null | undefined): string {
  const family = normalizeRole(role) ?? 'layer';
  return SINGULAR[family] ?? family;
}

/**
 * stem ref id ("s_<scene>_<i>") → handle ("kick2"), in manifest order.
 * Always numbered (kick1 even when unique) so names stay stable when a
 * second layer of the same family appears later.
 */
export function assignLayerHandles(manifest: BundleManifest): Map<string, string> {
  const counts = new Map<string, number>();
  const handles = new Map<string, string>();
  for (const scene of manifest.scenes) {
    scene.stems.forEach((stem, i) => {
      // Mix-asset stems are not layers — they get palette handles
      // (hit1, riser2 …) from assets.ts, and must not absorb a family
      // number here (an fx-role asset would shift every real fx handle).
      if (stem.asset_kind === 'hit' || stem.asset_kind === 'riser' || stem.asset_kind === 'shot') {
        return;
      }
      // Rhythm (brain-0.20.0): a generic-role stem the waveform classified
      // is named for its JOB — beat1, top2, perc1, fx1.
      const base = stem.rhythm_stamp?.role
        ? RHYTHM_HANDLE_BASE[stem.rhythm_stamp.class]
        : handleBase(stem.role);
      const n = (counts.get(base) ?? 0) + 1;
      counts.set(base, n);
      handles.set(`s_${scene.scene_id}_${i}`, `${base}${n}`);
    });
  }
  return handles;
}

/**
 * Scene-based SECTION handles: the letter identifies the SOURCE SCENE in
 * manifest order (A = first scene), the number counts that scene's sections
 * in timeline order — A1, B1, B2. Deterministic from (manifest, sceneIds),
 * so every surface (grid, prompts, ops, feedback lines) can recompute the
 * same addresses, including for snapshots that predate the stamped field.
 */
export function assignSectionHandles(
  manifest: BundleManifest,
  sceneIds: string[]
): string[] {
  const letterBySceneId = new Map<string, string>();
  manifest.scenes.forEach((s, i) => {
    letterBySceneId.set(s.scene_id, i < 26 ? String.fromCharCode(65 + i) : `S${i + 1}`);
  });
  const counts = new Map<string, number>();
  return sceneIds.map((sceneId) => {
    const letter = letterBySceneId.get(sceneId) ?? '?';
    const n = (counts.get(letter) ?? 0) + 1;
    counts.set(letter, n);
    return `${letter}${n}`;
  });
}
