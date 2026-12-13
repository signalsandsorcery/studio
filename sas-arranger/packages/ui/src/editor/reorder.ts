/**
 * Reordering the Arrange view's rows (S-284 / S-285): where a dragged scene
 * group or track would land. Pure; the ops come from the contract's
 * `moveSceneOps` / `moveTrackOps` (view state only — playback never reads it).
 */
import type { SceneId, TrackId } from '@signalsandsorcery/arranger-contract';

import type { RowLayout } from './model';

/** A row being moved: a whole scene group (its tracks with it), or one track inside its home group. */
export type RowMove = { what: 'group'; sceneId: SceneId } | { what: 'track'; sceneId: SceneId; trackId: TrackId };

/** Where a move would land: `toIndex` in the list after it (what the contract's moves take), and the line to draw. */
export interface RowDrop {
  /** The index it would end up at (0 = the top of the groups / of its group). */
  toIndex: number;
  /** The insertion line's y (content coordinates). */
  lineY: number;
  /** It would stay where it is. */
  unchanged: boolean;
}

/**
 * The drop nearest `y`: between scene groups for a group, between the
 * tracks of its own group for a track (it never leaves it). Null when there
 * is nowhere to drop (a collapsed group's track, an unknown id).
 */
export function rowDropAt(layout: RowLayout, move: RowMove, y: number): RowDrop | null {
  const lines: number[] = [];
  let from = -1;
  if (move.what === 'group') {
    const headers = layout.rows.filter((r) => r.kind === 'group');
    headers.forEach((r, i) => {
      lines.push(r.top);
      if (r.group.sceneId === move.sceneId) from = i;
    });
    lines.push(layout.height);
  } else {
    const rows = layout.rows.filter((r): r is Extract<RowLayout['rows'][number], { kind: 'track' }> => r.kind === 'track' && r.group.sceneId === move.sceneId);
    rows.forEach((r, i) => {
      lines.push(r.top);
      if (r.track.id === move.trackId) from = i;
    });
    if (rows.length > 0) lines.push(rows[rows.length - 1].top + rows[rows.length - 1].height);
  }
  if (from < 0) return null;
  let slot = 0;
  for (let i = 1; i < lines.length; i++) if (Math.abs(lines[i] - y) < Math.abs(lines[slot] - y)) slot = i;
  const toIndex = slot > from ? slot - 1 : slot;
  return { toIndex, lineY: lines[slot], unchanged: toIndex === from };
}

/** The position a row would move to one step up (-1) or down (+1); null at the end of its list. */
export function rowStep(index: number, count: number, step: -1 | 1): number | null {
  const to = index + step;
  return to < 0 || to >= count ? null : to;
}
