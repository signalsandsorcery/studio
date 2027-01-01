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

/** The same whatever the order of its keys: a song file gives them back in another order than they were saved in. */
function inOrder(_key: string, value: unknown): unknown {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value;
}

function sameDescriptor(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a, inOrder) === JSON.stringify(b, inOrder);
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

/** The history with its cursor at this sound, the newest when it is there twice; the same object when it is there already, or not listed. */
export function atSound<H extends SavedSoundHistory>(history: H, descriptor: unknown): H | SavedSoundHistory {
  const at = (index: number): boolean => index >= 0 && index < history.entries.length && sameDescriptor(history.entries[index].descriptor, descriptor);
  if (at(history.cursor)) return history;
  let cursor = history.entries.length - 1;
  while (cursor >= 0 && !at(cursor)) cursor -= 1;
  return cursor < 0 ? history : { entries: history.entries, cursor };
}
