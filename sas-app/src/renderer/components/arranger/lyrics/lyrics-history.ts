/**
 * Undo and Redo of the song's words. The project's own history does not hold them (they are kept beside the
 * arrangement, not in it), so the Lyrics tab keeps its edits for as long as the app runs: what each one changed, before
 * and after. An edit is only taken back while the words still are what it made of them.
 */
import type { SongLyricsView } from '../../../../shared/types/song-lyrics.types';
import type { SongLyricsHint } from '../../../../shared/types/song-lyrics.types';

/** What a musician can change of one section. */
export interface SectionWords { lines: string[]; locks: number[]; role: string | null; sameAs: string | null; hints: SongLyricsHint[] }
export interface Words { description: string; sections: Record<string, SectionWords> }
export interface LyricsStep { before: Words; after: Words; /** Edits of one visit to one field are one step. */ visit: string | null }
export interface LyricsHistory { past: LyricsStep[]; future: LyricsStep[] }
export type LyricsWrite = { tool: 'lyrics_set_section' | 'lyrics_set_description'; params: Record<string, unknown> };

const STEPS_MAX = 100;
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export function wordsOf(view: SongLyricsView): Words {
  const sections: Words['sections'] = {};
  for (const s of view.sections) sections[s.instanceId] = { lines: [...s.lines], locks: [...s.locks], role: s.role, sameAs: s.sameAs, hints: s.hints.map((h) => ({ role: h.role, text: h.text, at: h.at })) };
  return { description: view.description, sections };
}

/** The step from `before` to `after`, of the sections in both (`only`: the ones the edit wrote); null: nothing changed. */
export function stepBetween(before: Words, after: Words, only: readonly string[] | null, visit: string | null = null): LyricsStep | null {
  const ids = Object.keys(before.sections).filter((id) => after.sections[id] && (!only || only.includes(id)) && !same(before.sections[id], after.sections[id]));
  if (ids.length === 0 && before.description === after.description) return null;
  const pick = (w: Words): Words => ({ description: w.description, sections: Object.fromEntries(ids.map((id) => [id, w.sections[id]])) });
  return { before: pick(before), after: pick(after), visit };
}

export function recorded(history: LyricsHistory, step: LyricsStep): LyricsHistory {
  const last = history.past[history.past.length - 1];
  const joined = last && step.visit !== null && last.visit === step.visit
    && Object.entries(step.before.sections).every(([id, s]) => same(last.after.sections[id], s))
    && Object.keys(last.after.sections).every((id) => step.after.sections[id])
    && last.after.description === step.before.description;
  if (!joined) return { past: [...history.past, step].slice(-STEPS_MAX), future: [] };
  const all: LyricsStep = { before: last.before, after: step.after, visit: step.visit };
  // Typed and typed back: no step at all.
  return { past: [...history.past.slice(0, -1), ...(same(all.before, all.after) ? [] : [all])], future: [] };
}

/** Whether the words still are what the step left (`from`); otherwise somebody changed them since. */
export function stillHolds(now: Words, from: Words, to: Words): boolean {
  return (from.description === to.description || now.description === from.description)
    && Object.entries(from.sections).every(([id, s]) => !now.sections[id] || same(now.sections[id], s));
}

/** The writes that make `from` into `to`; sections no longer in the song are left out. */
export function writesBetween(from: Words, to: Words, now: Words): LyricsWrite[] {
  const writes: LyricsWrite[] = [];
  if (from.description !== to.description) writes.push({ tool: 'lyrics_set_description', params: { description: to.description } });
  const ids = Object.keys(to.sections).filter((id) => now.sections[id]);
  // A section gets its own words before another one repeats them.
  ids.sort((a, b) => Number(to.sections[a].sameAs !== null) - Number(to.sections[b].sameAs !== null));
  for (const id of ids) {
    const [a, b] = [from.sections[id], to.sections[id]];
    const patch: Record<string, unknown> = {};
    const repeats = !same(a.sameAs, b.sameAs);
    if (repeats) patch.sameAs = b.sameAs;
    if (b.sameAs === null && (repeats || !same(a.lines, b.lines))) Object.assign(patch, { lines: b.lines, locks: b.locks });
    else if (!same(a.locks, b.locks)) patch.locks = b.locks;
    if (!same(a.role, b.role)) patch.role = b.role;
    if (!same(a.hints, b.hints)) patch.hints = b.hints;
    // `vary`: exactly this, without linking the section's other choruses again.
    if (Object.keys(patch).length > 0) writes.push({ tool: 'lyrics_set_section', params: { instanceId: id, ...patch, vary: true } });
  }
  return writes;
}

/** The locks after the lines changed: a lock stays with its line, also when lines came or went above it. */
export function locksFollowing(before: readonly string[], after: readonly string[], locks: readonly number[]): number[] {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const moved = after.length - before.length;
  return locks.flatMap((i) => {
    if (i < head) return [i];
    if (i >= before.length - tail) return [i + moved];
    if (moved === 0) return [i]; // the locked line itself was changed
    const at = after.indexOf(before[i], head);
    return at === -1 ? [] : [at];
  });
}
