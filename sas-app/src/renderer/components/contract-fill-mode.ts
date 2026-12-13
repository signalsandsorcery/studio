/**
 * #585: whether the composer's contract description may write a contract for the active scene, and how much of it.
 * The same rule as the core's set_musical_context (core-app-data-handlers.ts `contractFillRefusal`), so the UI and the
 * tools agree (D-499):
 *
 * - `'free'`: the scene has no tracks: the contract is written as it always was (bars, meter, tempo, chords, genre).
 * - `'locked'`: the scene has tracks and a contract (a genre or a contract prompt, and chords): nothing may change.
 * - `'genreOnly'`: tracks, no contract, but chords: only the missing genre/description is filled in; the chords, bars,
 *   meter and tempo the tracks may follow stay.
 * - `'fill'`: tracks, no contract, no chords: key, chords and genre are filled in; bars, meter and tempo stay.
 */
export type ContractFillMode = 'free' | 'locked' | 'genreOnly' | 'fill';

interface SceneLike {
  genre?: string | null;
  contractPrompt?: string | null;
  chordProgression?: { chords?: unknown[] | null } | null;
}

export function contractFillMode(scene: SceneLike | null | undefined, trackCount: number): ContractFillMode {
  if (trackCount === 0 || !scene) return 'free';
  const hasChords = (scene.chordProgression?.chords?.length ?? 0) > 0;
  const described = !!(scene.genre || scene.contractPrompt);
  if (described && hasChords) return 'locked';
  return hasChords ? 'genreOnly' : 'fill';
}
