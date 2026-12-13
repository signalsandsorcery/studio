/**
 * Pure state math behind the ThemeBoard (remix view): merge the project's
 * scenes with its saved brief into editable rows, reorder/retier them, and
 * turn the rows back into the PUT body — kept out of the component so it is
 * unit-testable (folders.ts precedent).
 *
 * Rows always cover EVERY scene of the latest push: a scene the brief never
 * mentioned shows as `support` in manifest order after the listed ones, so
 * the board is never missing a theme. Saving sends every row (the gateway
 * treats the array order as first-appearance order); a brief with nothing
 * but defaults is sent as an empty list, which clears it — brief-less
 * projects keep byte-identical brain input.
 */
import type {
  ProjectScene,
  ThemeBrief,
  ThemeBriefEntry,
  ThemePlacement,
  ThemePriority,
} from '@signalsandsorcery/arranger-contract';

export const THEME_NOTE_MAX_CHARS = 120;
export const PRIORITIES: readonly ThemePriority[] = ['lead', 'support', 'accent'];

export interface ThemeRow {
  scene: ProjectScene;
  priority: ThemePriority;
  placement: ThemePlacement | null;
  note: string;
}

export function rowsFromBrief(
  scenes: ProjectScene[] | undefined,
  brief: ThemeBrief | null | undefined
): ThemeRow[] {
  const byId = new Map((scenes ?? []).map((s) => [s.scene_id, s]));
  const rows: ThemeRow[] = [];
  const seen = new Set<string>();
  for (const entry of brief?.themes ?? []) {
    const scene = byId.get(entry.scene_id);
    if (!scene || seen.has(entry.scene_id)) continue; // a scene deleted since — drop its line
    seen.add(entry.scene_id);
    rows.push({
      scene,
      priority: PRIORITIES.includes(entry.priority) ? entry.priority : 'support',
      placement: entry.placement === 'open' || entry.placement === 'close' ? entry.placement : null,
      note: (entry.note ?? '').slice(0, THEME_NOTE_MAX_CHARS),
    });
  }
  for (const scene of scenes ?? []) {
    if (seen.has(scene.scene_id)) continue;
    rows.push({ scene, priority: 'support', placement: null, note: '' });
  }
  return rows;
}

/** Move the row at `from` so it lands at index `to` (both 0-based). */
export function moveRow(rows: ThemeRow[], from: number, to: number): ThemeRow[] {
  if (from === to || from < 0 || to < 0 || from >= rows.length || to >= rows.length) return rows;
  const next = rows.slice();
  const [row] = next.splice(from, 1);
  next.splice(to, 0, row);
  return next;
}

export function setPriority(rows: ThemeRow[], sceneId: string, priority: ThemePriority): ThemeRow[] {
  return rows.map((r) => (r.scene.scene_id === sceneId ? { ...r, priority } : r));
}

/**
 * Toggle a pin. One opener and one closer at most: pinning a second scene
 * to the same edge moves the pin rather than producing a contradiction the
 * gateway would 422.
 */
export function togglePlacement(
  rows: ThemeRow[],
  sceneId: string,
  placement: ThemePlacement
): ThemeRow[] {
  const current = rows.find((r) => r.scene.scene_id === sceneId);
  const turningOff = current?.placement === placement;
  return rows.map((r) => {
    if (r.scene.scene_id === sceneId) return { ...r, placement: turningOff ? null : placement };
    if (!turningOff && r.placement === placement) return { ...r, placement: null };
    return r;
  });
}

export function setNote(rows: ThemeRow[], sceneId: string, note: string): ThemeRow[] {
  const trimmed = note.slice(0, THEME_NOTE_MAX_CHARS);
  return rows.map((r) => (r.scene.scene_id === sceneId ? { ...r, note: trimmed } : r));
}

/** True when the rows say nothing beyond the defaults in manifest order. */
export function isDefaultBrief(rows: ThemeRow[], scenes: ProjectScene[] | undefined): boolean {
  const manifestOrder = (scenes ?? []).map((s) => s.scene_id);
  return rows.every(
    (r, i) =>
      r.priority === 'support' &&
      r.placement === null &&
      r.note.trim() === '' &&
      r.scene.scene_id === manifestOrder[i]
  );
}

/** The PUT body. Defaults-only rows clear the brief (empty list). */
export function toRequest(rows: ThemeRow[], scenes: ProjectScene[] | undefined): { themes: ThemeBriefEntry[] } {
  if (isDefaultBrief(rows, scenes)) return { themes: [] };
  return {
    themes: rows.map((r) => ({
      scene_id: r.scene.scene_id,
      priority: r.priority,
      ...(r.placement ? { placement: r.placement } : {}),
      ...(r.note.trim() ? { note: r.note.trim() } : {}),
    })),
  };
}

/** Equality on what the gateway would receive — drives the Save button. */
export function sameBrief(a: ThemeRow[], b: ThemeRow[], scenes: ProjectScene[] | undefined): boolean {
  return JSON.stringify(toRequest(a, scenes)) === JSON.stringify(toRequest(b, scenes));
}

/**
 * One line for the collapsed board header: "B lead · A opens · order A → B → C".
 * Null when the brief is all defaults.
 */
export function briefSummary(rows: ThemeRow[], scenes: ProjectScene[] | undefined): string | null {
  if (rows.length === 0 || isDefaultBrief(rows, scenes)) return null;
  const parts: string[] = [];
  const leads = rows.filter((r) => r.priority === 'lead').map((r) => r.scene.letter);
  const accents = rows.filter((r) => r.priority === 'accent').map((r) => r.scene.letter);
  if (leads.length > 0) parts.push(`${leads.join(', ')} lead`);
  if (accents.length > 0) parts.push(`${accents.join(', ')} accent`);
  const opener = rows.find((r) => r.placement === 'open');
  const closer = rows.find((r) => r.placement === 'close');
  if (opener) parts.push(`${opener.scene.letter} opens`);
  if (closer) parts.push(`${closer.scene.letter} closes`);
  const manifestOrder = (scenes ?? []).map((s) => s.scene_id);
  if (rows.some((r, i) => r.scene.scene_id !== manifestOrder[i])) {
    parts.push(`order ${rows.map((r) => r.scene.letter).join(' → ')}`);
  }
  return parts.join(' · ');
}

export const PRIORITY_HELP: Record<ThemePriority, string> = {
  lead: 'The piece is about this theme — it gets the peaks, the most bars, and comes back',
  support: 'Verses, grooves, builds and breathers around the lead',
  accent: 'Contrast — used once or twice, briefly, never a peak',
};
