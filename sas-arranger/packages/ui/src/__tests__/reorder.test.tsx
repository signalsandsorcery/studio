/**
 * Reordering the Arrange view's rows (S-284 / S-285, D-110; answers D-114):
 * drag a scene group's header (its tracks move with it) or a track's name
 * (within its own group), with an insertion line; the menus' Move up / down;
 * Alt+↑ / ↓ (⇧: the group) on the selected row; the phone's "Reorder rows…"
 * (a finger drags rows, every row a thumb tall, Done). View state: the
 * section letters stay the catalog's. A host that applies every batch.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { applyOps, type ArrangementDoc, type Op, type RegionSelection, type SceneId } from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline, type ArrangerTimelineProps } from '../editor/ArrangerTimeline';
import { buildRowLayout, buildTimelineModel, cellCenter } from '../editor/model';
import { rowDropAt, rowStep } from '../editor/reorder';
import { applyAll, CATALOG, seeded, T } from './fixtures';

const ZOOM = 10;
const S = (s: string) => s as SceneId;

function setup(initial: ArrangementDoc = seeded(), extra: Partial<ArrangerTimelineProps> = {}) {
  const edits: Array<{ ops: Op[]; label: string }> = [];
  const regions: Array<RegionSelection | null> = [];
  const current = { doc: initial };
  function Host(): JSX.Element {
    const [doc, setDoc] = useState(initial);
    return (
      <ArrangerTimeline
        doc={doc}
        catalog={CATALOG}
        zoom={ZOOM}
        newId={() => 'u'}
        onOps={(ops, label) => {
          const r = applyOps(doc, ops, { catalog: CATALOG });
          expect(r.dropped, JSON.stringify(r.dropped)).toEqual([]);
          edits.push({ ops, label });
          current.doc = r.doc!;
          setDoc(r.doc!);
        }}
        onRegionSelectionChange={(r) => regions.push(r)}
        {...extra}
      />
    );
  }
  const utils = render(<Host />);
  const part = (name: string) => utils.container.querySelector(`[data-sas-part="${name}"]`) as HTMLElement;
  const headers = () => [...utils.container.querySelectorAll<HTMLElement>('[data-sas-part="group-header"]')];
  const header = (sceneId: string) => utils.container.querySelector(`[data-sas-part="group-header"][data-scene-id="${sceneId}"]`) as HTMLElement;
  const row = (trackId: string) => utils.container.querySelector(`[data-sas-part="track"][data-track-id="${trackId}"]`) as HTMLElement;
  /** The rows top to bottom, as drawn: "A:verse" for a header, the track id for a track. */
  const order = () =>
    [...utils.container.querySelectorAll<HTMLElement>('[data-sas-part="group-header"], [data-sas-part="track"]')]
      .sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top))
      .map((el) => el.dataset.sceneId ?? el.dataset.trackId);
  const press = (el: HTMLElement, y0: number, y1: number, init: Record<string, unknown> = {}) => {
    fireEvent.pointerDown(el, { clientX: 20, clientY: y0, button: 0, pointerId: 1, ...init });
    fireEvent.pointerMove(el, { clientX: 20, clientY: y1, pointerId: 1, ...init });
    return () => fireEvent.pointerUp(el, { clientX: 20, clientY: y1, button: 0, pointerId: 1, ...init });
  };
  const root = part('arranger');
  const key = (k: string, mods: Record<string, boolean> = {}) => fireEvent.keyDown(root, { key: k, ...mods });
  return { ...utils, edits, regions, current, part, headers, header, row, order, press, key };
}

/** Rows as the desktop theme lays them out: headers 20 px, tracks 22 px. */
// A 0 · kick1 20 · bass1 42 · pad1 64 · B 86 · kick2 106 · lead1 128 · chord1 150 · C 172 · perc1 192 · bell1 214 · end 236
const SEEDED_ORDER = ['sc_a', 't_a_kick', 't_a_bass', 't_a_pad', 'sc_b', 't_b_kick', 't_b_lead', 't_b_chords', 'sc_c', 't_c_perc', 't_c_bell'];

describe('drawn in the arrangement’s order; the letters stay the catalog’s', () => {
  it('a saved layout orders the groups and their tracks; A / B / C stay on their scenes, in the strip’s palette too', () => {
    const doc = applyAll(seeded(), [
      { op: 'set_scene_order', order: [S('sc_c'), S('sc_a'), S('sc_b')] },
      { op: 'set_track_order', sceneId: S('sc_a'), order: [T('t_a_pad'), T('t_a_kick'), T('t_a_bass')] },
    ]);
    const { order, headers, container } = setup(doc);
    expect(order()).toEqual(['sc_c', 't_c_perc', 't_c_bell', 'sc_a', 't_a_pad', 't_a_kick', 't_a_bass', 'sc_b', 't_b_kick', 't_b_lead', 't_b_chords']);
    expect(headers().map((h) => h.textContent!.replace(/\s+/g, ' ').trim())).toEqual(['▾ C · bridge (2)', '▾ A · verse (3)', '▾ B · chorus (3)']);
    expect([...container.querySelectorAll<HTMLElement>('[data-sas-part="palette-scene"]')].map((b) => b.textContent!.trim())).toEqual(['A verse', 'B chorus', 'C bridge']);
  });
});

describe('the desktop: drag a name or a header', () => {
  it('a track down its group: the insertion line, then one set_track_order; it never leaves its group', () => {
    const { row, press, edits, order, part } = setup();
    const up = press(row('t_a_kick'), 31, 70);
    expect([part('row-insertion').style.display, part('row-insertion').style.top]).toEqual(['block', '63px']);
    up();
    expect(edits.map((e) => [e.label, e.ops])).toEqual([['Move kick1', [{ op: 'set_track_order', sceneId: 'sc_a', order: ['t_a_bass', 't_a_kick', 't_a_pad'] }]]]);
    expect(order().slice(0, 4)).toEqual(['sc_a', 't_a_bass', 't_a_kick', 't_a_pad']);
    expect(part('row-insertion').style.display).toBe('none');
    // Dragged far below its group: it stops at the group's end.
    press(row('t_a_bass'), 31, 230)();
    expect(edits.at(-1)!.ops).toEqual([{ op: 'set_track_order', sceneId: 'sc_a', order: ['t_a_kick', 't_a_pad', 't_a_bass'] }]);
  });

  it('a group header: the group and its tracks move; the drag does not collapse it; a plain click still does', () => {
    const { header, press, edits, order } = setup();
    press(header('sc_a'), 10, 200)();
    fireEvent.click(header('sc_a'));
    expect(edits.map((e) => [e.label, e.ops])).toEqual([['Move verse group', [{ op: 'set_scene_order', order: ['sc_b', 'sc_a', 'sc_c'] }]]]);
    expect(order()).toEqual(['sc_b', 't_b_kick', 't_b_lead', 't_b_chords', 'sc_a', 't_a_kick', 't_a_bass', 't_a_pad', 'sc_c', 't_c_perc', 't_c_bell']);
    expect(header('sc_a').getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(header('sc_a'));
    expect(header('sc_a').getAttribute('aria-expanded')).toBe('false');
  });

  it('a press that stays put, a press on a row’s buttons, or one back where it was: nothing moves', () => {
    const { row, press, edits, container } = setup();
    press(row('t_a_bass'), 53, 54)();
    press(row('t_a_bass'), 53, 50)();
    const mute = container.querySelector('[data-track-id="t_a_bass"] [data-sas-part="mute"]') as HTMLElement;
    press(mute, 53, 100)();
    fireEvent.click(mute);
    expect(edits.map((e) => e.label)).toEqual(['Mute bass1']);
  });
});

describe('the menus and the keys', () => {
  it('a track’s menu: Move up / Move down (off at its group’s ends)', () => {
    const { row, edits } = setup();
    fireEvent.contextMenu(row('t_a_kick'), { clientX: 20, clientY: 31 });
    expect((screen.getByRole('menuitem', { name: 'Move up' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move down' }));
    expect(edits.map((e) => [e.label, e.ops])).toEqual([['Move kick1 down', [{ op: 'set_track_order', sceneId: 'sc_a', order: ['t_a_bass', 't_a_kick', 't_a_pad'] }]]]);
    fireEvent.contextMenu(row('t_a_pad'), { clientX: 20, clientY: 75 });
    expect((screen.getByRole('menuitem', { name: 'Move down' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('menuitem', { name: 'Reorder rows…' })).toBeNull(); // the phone's
  });

  it('a group header’s menu: Move up / Move down, Collapse', () => {
    const { header, edits } = setup();
    fireEvent.contextMenu(header('sc_c'), { clientX: 20, clientY: 180 });
    const menu = screen.getByRole('menu', { name: 'C · bridge' });
    expect([...menu.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent)).toEqual(['Move up', 'Move down', 'Collapse']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move up' }));
    expect(edits.map((e) => [e.label, e.ops])).toEqual([['Move bridge group up', [{ op: 'set_scene_order', order: ['sc_a', 'sc_c', 'sc_b'] }]]]);
  });

  it('Alt+↑ / ↓ moves the selected clip’s track, Alt+⇧ its group; nothing selected, nothing moves', () => {
    const utils = setup();
    utils.key('ArrowDown', { altKey: true });
    expect(utils.edits).toEqual([]);
    const model = buildTimelineModel(seeded(), CATALOG);
    const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });
    const p = cellCenter(model, layout, ZOOM, T('t_b_lead'), { instanceIndex: 1, bar: 3 });
    const lanes = utils.part('lanes');
    fireEvent.pointerDown(lanes, { clientX: p.x, clientY: p.y - 4, button: 0 });
    fireEvent.pointerUp(lanes, { clientX: p.x, clientY: p.y - 4, button: 0 });
    utils.key('ArrowUp', { altKey: true });
    expect(utils.edits.at(-1)).toEqual({ label: 'Move lead1 up', ops: [{ op: 'set_track_order', sceneId: 'sc_b', order: ['t_b_lead', 't_b_kick', 't_b_chords'] }] });
    utils.key('ArrowDown', { altKey: true, shiftKey: true });
    expect(utils.edits.at(-1)).toEqual({ label: 'Move chorus group down', ops: [{ op: 'set_scene_order', order: ['sc_a', 'sc_c', 'sc_b'] }] });
    utils.key('ArrowDown', { altKey: true, shiftKey: true }); // already last
    expect(utils.edits).toHaveLength(2);
  });

  it('reorder switched off: no drags, no Move items, no keys', () => {
    const { row, header, press, key, edits, order } = setup(seeded(), { capabilities: { reorder: false } });
    press(row('t_a_kick'), 31, 70)();
    press(header('sc_a'), 10, 200)();
    fireEvent.contextMenu(row('t_a_kick'), { clientX: 20, clientY: 31 });
    expect(screen.queryByRole('menuitem', { name: 'Move up' })).toBeNull();
    key('ArrowUp', { altKey: true });
    expect(edits).toEqual([]);
    expect(order()).toEqual(SEEDED_ORDER);
  });
});

describe('the phone: "Reorder rows…"', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const touch = (y: number) => ({ clientX: 20, clientY: y, pointerType: 'touch', pointerId: 1, button: 0, isPrimary: true });

  it('a finger drags rows only in the mode: ≡ handles, headers a thumb tall, Done', () => {
    const utils = setup(seeded(), { touchLayout: true });
    // Outside the mode, a finger on a name does not reorder.
    fireEvent.pointerDown(utils.row('t_a_kick'), touch(31));
    fireEvent.pointerMove(utils.row('t_a_kick'), touch(80));
    fireEvent.pointerUp(utils.row('t_a_kick'), touch(80));
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(utils.edits).toEqual([]);
    expect(utils.container.querySelector('[data-sas-part="row-handle"]')).toBeNull();
    // The mode, from a track's menu (a tap opens it on the phone).
    fireEvent.pointerDown(utils.row('t_a_kick'), touch(31));
    fireEvent.pointerUp(utils.row('t_a_kick'), touch(31));
    expect(screen.queryByRole('menuitem', { name: 'Move up' })).toBeNull(); // one item on the phone: a short menu
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reorder rows…' }));
    expect(utils.container.querySelectorAll('[data-sas-part="row-handle"]')).toHaveLength(11);
    expect(utils.headers().map((h) => h.style.height)).toEqual(['44px', '44px', '44px']);
    expect(utils.part('reorder-done').style.minHeight).toBe('44px');
    // Headers 44, tracks 22: A 0 · kick1 44 · bass1 66 · pad1 88 · B 110 … · C 220 · end 308
    fireEvent.pointerDown(utils.row('t_a_kick'), touch(55));
    fireEvent.pointerMove(utils.row('t_a_kick'), touch(108));
    fireEvent.pointerUp(utils.row('t_a_kick'), touch(108));
    expect(utils.edits.map((e) => e.label)).toEqual(['Move kick1']);
    fireEvent.pointerDown(utils.header('sc_c'), touch(240));
    fireEvent.pointerMove(utils.header('sc_c'), touch(2));
    fireEvent.pointerUp(utils.header('sc_c'), touch(2));
    expect(utils.edits.at(-1)).toEqual({ label: 'Move bridge group', ops: [{ op: 'set_scene_order', order: ['sc_c', 'sc_a', 'sc_b'] }] });
    fireEvent.click(utils.part('reorder-done'));
    expect(utils.container.querySelector('[data-sas-part="row-handle"]')).toBeNull();
    expect(utils.headers().map((h) => h.style.height)).toEqual(['20px', '20px', '20px']);
  });
});

describe('the pieces', () => {
  const layout = buildRowLayout(buildTimelineModel(seeded(), CATALOG), new Set([S('sc_b')]), { rowHeight: 22, groupHeight: 20 });

  it('rowDropAt: the nearest line between groups, or between its own group’s tracks; a collapsed group’s track has none', () => {
    // A 0 · kick1 20 · bass1 42 · pad1 64 · B 86 (collapsed: summary 106–117) · C 117 · perc1 137 · bell1 159 · end 181
    expect(rowDropAt(layout, { what: 'group', sceneId: S('sc_a') }, 5)).toEqual({ toIndex: 0, lineY: 0, unchanged: true });
    expect(rowDropAt(layout, { what: 'group', sceneId: S('sc_a') }, 175)).toEqual({ toIndex: 2, lineY: 181, unchanged: false });
    expect(rowDropAt(layout, { what: 'group', sceneId: S('sc_c') }, 90)).toEqual({ toIndex: 1, lineY: 86, unchanged: false });
    expect(rowDropAt(layout, { what: 'track', sceneId: S('sc_a'), trackId: T('t_a_pad') }, 25)).toEqual({ toIndex: 0, lineY: 20, unchanged: false });
    expect(rowDropAt(layout, { what: 'track', sceneId: S('sc_a'), trackId: T('t_a_pad') }, 400)).toEqual({ toIndex: 2, lineY: 86, unchanged: true });
    expect(rowDropAt(layout, { what: 'track', sceneId: S('sc_b'), trackId: T('t_b_kick') }, 100)).toBeNull();
  });

  it('rowStep: one place up or down, null past either end', () => {
    expect([rowStep(0, 3, -1), rowStep(0, 3, 1), rowStep(2, 3, 1), rowStep(1, 3, -1)]).toEqual([null, 1, null, 0]);
  });
});
