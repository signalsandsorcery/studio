
import type { SiblingSceneContext } from '../../music-engine/services/contract-description-extractor';
import { collapseStoredChords, type StoredChordEntry } from '../../shared/utils/chord-grid';

/**
 * Collapse a per-beat chord array into a compact, human-readable progression
 * string for the contract-generation prompt.
 *
 * Chords are persisted one entry per beat (a 4-bar scene = 16 entries), so a
 * naive join would read "Am - Am - Am - Am - F - ...". Segmentation goes
 * through the shared chord-grid collapse (so sub-bar changes each get their
 * own label), then consecutive duplicate LABELS are dropped — preserving the
 * legacy behaviour of merging a chord that continues across a gap in sparse
 * rows. The result is the progression the listener actually hears, e.g.
 * "Am - F - C - G". Returns undefined when there is nothing to show so
 * callers can omit the field entirely.
 */
export function collapseChordProgression(
  chords: StoredChordEntry[] | null | undefined,
): string | undefined {
  if (!chords || chords.length === 0) return undefined;
  const labels: string[] = [];
  for (const seg of collapseStoredChords(chords)) {
    const label = `${seg.root}${seg.quality}`;
    if (labels[labels.length - 1] !== label) labels.push(label);
  }
  return labels.length > 0 ? labels.join(' - ') : undefined;
}

/**
 * Gather the musical context of the OTHER scenes in the current project so the
 * contract-generation LLM can pick a key + chord progression that fits the
 * rest of the piece (same / relative / parallel / dominant key; never the
 * identical chords). `excludeSceneId` is the scene being created or
 * regenerated — it is skipped so a regenerate never sees its own previous key.
 * Scenes that do not have a key yet are skipped.
 *
 * Never throws: on any DB error it returns [] so contract generation simply
 * degrades to the no-context behaviour (a first scene's free choice).
 */
export async function gatherSiblingScenes(
  excludeSceneId?: string,
): Promise<SiblingSceneContext[]> {
  // The project's scenes were the retired music DB's (D-672): the binding service, binding no project, lists none.
  void excludeSceneId;
  return [];
}
