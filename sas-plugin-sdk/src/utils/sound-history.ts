/**
 * A track's sound history as it is saved in the scene (`track:<id>:soundHistory`). The panels write it through
 * `useSoundHistory`; the app's assistant commands write it with the same rules, from an identical copy of this file.
 */

export interface SavedSound {
  label: string;
  descriptor: unknown;
  favorite?: boolean;
}

export interface SavedSoundHistory {
  entries: readonly SavedSound[];
  /** Index of the sound that is applied now; -1 when there is none. */
  cursor: number;
}

/** Entries kept per track; favorites are never dropped. */
export const SOUND_HISTORY_MAX = 24;

function sameDescriptor(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/** Saved data as a history, with the cursor inside it. Anything else is an empty history. */
export function readSoundHistory(saved: unknown): SavedSoundHistory {
  const state = saved as { entries?: unknown; cursor?: unknown } | null | undefined;
  const entries = Array.isArray(state?.entries) ? [...(state.entries as SavedSound[])] : [];
  const raw = typeof state?.cursor === 'number' ? state.cursor : entries.length - 1;
  return { entries, cursor: entries.length === 0 ? -1 : Math.min(Math.max(raw, 0), entries.length - 1) };
}

/** The history with this sound added and applied; the same object when that sound is applied already. */
export function withSound<H extends SavedSoundHistory>(
  history: H,
  descriptor: unknown,
  label: string,
  max: number = SOUND_HISTORY_MAX,
): H | SavedSoundHistory {
  const current = history.entries[history.cursor];
  if (current && sameDescriptor(current.descriptor, descriptor)) return history;
  const entries: SavedSound[] = [...history.entries, { descriptor, label }];
  while (entries.length > max) {
    const oldest = entries.findIndex((entry) => !entry.favorite);
    if (oldest === -1) break;
    entries.splice(oldest, 1);
  }
  return { entries, cursor: entries.length - 1 };
}
