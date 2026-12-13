import { describe, expect, it } from 'vitest';

import type { ProjectScene, ThemeBrief } from '@signalsandsorcery/arranger-contract';

import {
  briefSummary,
  isDefaultBrief,
  moveRow,
  rowsFromBrief,
  sameBrief,
  setNote,
  setPriority,
  togglePlacement,
  toRequest,
} from '../themeBrief';

const scenes: ProjectScene[] = [
  { scene_id: 'sc_a', name: 'groove', key: 'A minor', bars: 8, letter: 'A' },
  { scene_id: 'sc_b', name: 'hook', key: 'A minor', bars: 8, letter: 'B' },
  { scene_id: 'sc_c', name: 'bridge', key: null, bars: 4, letter: 'C' },
];

const brief: ThemeBrief = {
  themes: [
    { scene_id: 'sc_b', priority: 'lead', placement: 'close' },
    { scene_id: 'sc_gone', priority: 'lead' },
    { scene_id: 'sc_a', priority: 'support', placement: 'open', note: 'start sparse' },
  ],
};

describe('rowsFromBrief', () => {
  it('keeps brief order, drops vanished scenes, appends unlisted scenes as support', () => {
    const rows = rowsFromBrief(scenes, brief);
    expect(rows.map((r) => r.scene.letter)).toEqual(['B', 'A', 'C']);
    expect(rows.map((r) => r.priority)).toEqual(['lead', 'support', 'support']);
    expect(rows[0].placement).toBe('close');
    expect(rows[1].note).toBe('start sparse');
    expect(rows[2]).toEqual({ scene: scenes[2], priority: 'support', placement: null, note: '' });
  });

  it('is all-defaults in manifest order without a brief', () => {
    const rows = rowsFromBrief(scenes, null);
    expect(rows.map((r) => r.scene.letter)).toEqual(['A', 'B', 'C']);
    expect(isDefaultBrief(rows, scenes)).toBe(true);
    expect(toRequest(rows, scenes)).toEqual({ themes: [] });
    expect(briefSummary(rows, scenes)).toBeNull();
  });

  it('copes with no scenes yet (before the first push)', () => {
    expect(rowsFromBrief(undefined, brief)).toEqual([]);
  });
});

describe('edits', () => {
  const base = () => rowsFromBrief(scenes, null);

  it('moveRow reorders and ignores out-of-range moves', () => {
    expect(moveRow(base(), 2, 0).map((r) => r.scene.letter)).toEqual(['C', 'A', 'B']);
    expect(moveRow(base(), 0, 2).map((r) => r.scene.letter)).toEqual(['B', 'C', 'A']);
    const untouched = base();
    expect(moveRow(untouched, 0, 0)).toBe(untouched);
    expect(moveRow(base(), 5, 0).map((r) => r.scene.letter)).toEqual(['A', 'B', 'C']);
  });

  it('setPriority retiers one row', () => {
    const rows = setPriority(base(), 'sc_b', 'lead');
    expect(rows.map((r) => r.priority)).toEqual(['support', 'lead', 'support']);
  });

  it('togglePlacement keeps one opener and one closer, and toggles off', () => {
    let rows = togglePlacement(base(), 'sc_a', 'open');
    rows = togglePlacement(rows, 'sc_b', 'open'); // pin moves to B
    expect(rows.map((r) => r.placement)).toEqual([null, 'open', null]);
    rows = togglePlacement(rows, 'sc_c', 'close');
    expect(rows.map((r) => r.placement)).toEqual([null, 'open', 'close']);
    rows = togglePlacement(rows, 'sc_b', 'open'); // off
    expect(rows.map((r) => r.placement)).toEqual([null, null, 'close']);
  });

  it('setNote caps at 120 characters', () => {
    const rows = setNote(base(), 'sc_c', 'x'.repeat(200));
    expect(rows[2].note).toHaveLength(120);
  });
});

describe('toRequest / sameBrief / briefSummary', () => {
  it('serializes only what the gateway needs, in row order', () => {
    let rows = rowsFromBrief(scenes, null);
    rows = setPriority(rows, 'sc_b', 'lead');
    rows = togglePlacement(rows, 'sc_a', 'open');
    rows = setNote(rows, 'sc_c', '  late only ');
    rows = moveRow(rows, 2, 1);
    expect(toRequest(rows, scenes)).toEqual({
      themes: [
        { scene_id: 'sc_a', priority: 'support', placement: 'open' },
        { scene_id: 'sc_c', priority: 'support', note: 'late only' },
        { scene_id: 'sc_b', priority: 'lead' },
      ],
    });
    expect(briefSummary(rows, scenes)).toBe('B lead · A opens · order A → C → B');
    expect(sameBrief(rows, rowsFromBrief(scenes, null), scenes)).toBe(false);
    expect(sameBrief(rows, rowsFromBrief(scenes, toRequest(rows, scenes)), scenes)).toBe(true);
  });

  it('a reorder alone is a real brief', () => {
    const rows = moveRow(rowsFromBrief(scenes, null), 1, 0);
    expect(isDefaultBrief(rows, scenes)).toBe(false);
    expect(toRequest(rows, scenes).themes.map((t) => t.scene_id)).toEqual(['sc_b', 'sc_a', 'sc_c']);
    expect(briefSummary(rows, scenes)).toBe('order B → A → C');
  });
});
