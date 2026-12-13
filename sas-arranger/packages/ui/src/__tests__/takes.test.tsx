/**
 * Takes in the editor (S-319, contract 0.11.0): the timeline draws what
 * plays — one unit of an alternatives group per section, by position or
 * picked, the resting takes faint and dashed — in parity with the contract's
 * lowering; the section menu's "Take ▸" picks (an onOps edit).
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import {
  applyOps,
  asArrangementId,
  barsOn,
  lowerLiteral,
  seedDoc,
  type ArrangementDoc,
  type CatalogTrack,
  type InstanceId,
  type Op,
  type SceneCatalog,
  type SceneId,
  type TrackId,
  type VariantId,
} from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline, type ArrangerTimelineProps } from '../editor/ArrangerTimeline';
import { drawLanes } from '../editor/draw';
import { buildRowLayout, buildTimelineModel, instanceBars } from '../editor/model';
import { DEFAULT_THEME } from '../theme';

const S = (s: string) => s as SceneId;
const T = (s: string) => s as TrackId;
const I = (s: string) => s as InstanceId;
const V = (s: string) => s as VariantId;
const track = (id: string, scene: string, extra: Partial<CatalogTrack> = {}): CatalogTrack => ({ id: T(id), homeSceneId: S(scene), name: id, ...extra });
const CATALOG: SceneCatalog = {
  scenes: [
    { id: S('sc_v'), name: 'verse', loopBars: 4, meter: '4/4' },
    { id: S('sc_c'), name: 'chorus', loopBars: 4, meter: '4/4' },
  ],
  tracks: [
    track('t_kick', 'sc_v'),
    track('t_take1', 'sc_v', { altGroupId: 'g_vox', altOrder: 0 }),
    track('t_take1_harm', 'sc_v', { altGroupId: 'g_vox', altOrder: 0 }),
    track('t_take2', 'sc_v', { altGroupId: 'g_vox', altOrder: 1 }),
    track('t_take3', 'sc_v', { altGroupId: 'g_vox', altOrder: 2 }),
    track('t_pad', 'sc_c'),
  ],
};
const seeded = (order: string[]): ArrangementDoc => seedDoc(CATALOG, order.map(S), { arrangementId: asArrangementId('arr'), projectId: 'p' });
const apply = (doc: ArrangementDoc, ops: Op[]): ArrangementDoc => {
  const r = applyOps(doc, ops, { catalog: CATALOG });
  expect(r.dropped).toEqual([]);
  return r.doc!;
};

/** What the lowering plays: per section, per track, its on-bars. */
function loweredBars(doc: ArrangementDoc): Map<string, boolean[]> {
  const lowered = lowerLiteral(doc, CATALOG);
  const out = new Map<string, boolean[]>();
  lowered.blocks.forEach((block, k) => {
    for (const t of CATALOG.tracks) out.set(`${k}|${t.id}`, new Array<boolean>(block.length_bars).fill(false));
    for (const lane of block.lanes) {
      const bars = out.get(`${k}|${lowered.stems[lane.stem_ref].trackId}`)!;
      for (let b = lane.enter_bar; b < (lane.exit_bar ?? block.length_bars + 1); b++) bars[b - 1] = true;
    }
  });
  return out;
}

describe('the model draws what plays', () => {
  it('instanceBars agrees with lowerLiteral for every section and track, by position and picked', () => {
    const docs = [
      seeded(['sc_v', 'sc_v', 'sc_c', 'sc_v', 'sc_v']),
      apply(seeded(['sc_v', 'sc_v', 'sc_v']), [
        { op: 'set_instance_alt_pick', instanceId: I('arr:i2'), groupId: 'g_vox', order: 2 },
        { op: 'set_layer_play', variantId: V('arr:v3'), trackId: T('t_take3'), play: { mask: '0110' } },
      ]),
    ];
    for (const doc of docs) {
      const model = buildTimelineModel(doc, CATALOG);
      const lowered = loweredBars(doc);
      model.instances.forEach((inst, k) => {
        for (const t of CATALOG.tracks) expect([inst.id, t.id, instanceBars(model, t, k)]).toEqual([inst.id, t.id, lowered.get(`${k}|${t.id}`)]);
      });
    }
  });

  it('a resting take keeps its variant bars as restingRuns (drawn faint), and its treatments are flagged resting', () => {
    const doc = apply(seeded(['sc_v', 'sc_v']), [
      { op: 'set_treatment', variantId: V('arr:v1'), trackId: T('t_take2'), treatment: { id: 'r1', type: 'reverse_bar', bar: 2 } },
    ]);
    const model = buildTimelineModel(doc, CATALOG);
    expect([...model.instances[0].resting].sort()).toEqual(['t_take2', 't_take3']);
    expect([...model.instances[1].resting].sort()).toEqual(['t_take1', 't_take1_harm', 't_take3']);
    expect(model.restingRuns.get(T('t_take2'))).toEqual([{ instanceIndex: 0, startBeat: 0, endBeat: 16 }]);
    expect(model.treatments.get(T('t_take2'))!.map((t) => t.resting)).toEqual([true]);
    expect(barsOn('on', 4)).toEqual(instanceBars(model, CATALOG.tracks[3], 1));
  });

  it('a resting take is drawn faint and dashed', () => {
    const doc = seeded(['sc_v']);
    const model = buildTimelineModel(doc, CATALOG);
    const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });
    const fills: Array<[number, number, unknown, number]> = [];
    const dashes: number[][] = [];
    const state = { fillStyle: '' as unknown, globalAlpha: 1 as number };
    const ctx = new Proxy(state as unknown as CanvasRenderingContext2D, {
      get: (_t, prop: string) =>
        prop in state
          ? (state as Record<string, unknown>)[prop]
          : (...args: unknown[]) => {
              if (prop === 'fillRect') fills.push([args[0] as number, args[1] as number, state.fillStyle, state.globalAlpha]);
              if (prop === 'setLineDash') dashes.push(args[0] as number[]);
            },
      set: (_t, prop: string, v) => ((state as Record<string, unknown>)[prop] = v) !== undefined || true,
    });
    drawLanes(ctx, { model, layout, pxPerBeat: 10, theme: DEFAULT_THEME, viewport: { x: 0, y: 0, width: 2000, height: 400 }, selection: new Set() });
    const take2Top = layout.byTrack.get(T('t_take2'))!.top + 2;
    expect(fills.filter(([, y, style, alpha]) => y === take2Top && style === DEFAULT_THEME.on && alpha === 0.18)).toHaveLength(1);
    expect(dashes).toContainEqual([3, 3]);
  });
});

describe('the section menu: Take ▸', () => {
  function setup(doc: ArrangementDoc, extra: Partial<ArrangerTimelineProps> = {}) {
    const onOps = vi.fn<(ops: Op[], label: string) => void>();
    const utils = render(<ArrangerTimeline doc={doc} catalog={CATALOG} onOps={onOps} newId={() => 'u'} zoom={10} {...extra} />);
    const open = (id: string) => fireEvent.contextMenu(utils.container.querySelector(`[data-instance-id="${id}"]`) as HTMLElement, { clientX: 40, clientY: 20 });
    const items = (name: string) => [...screen.getByRole('menu', { name }).querySelectorAll('[role="menuitem"]')].map((b) => b.textContent);
    return { ...utils, onOps, open, items };
  }

  it('Auto (by position) is checked, then the takes by number and name; picking one emits set_instance_alt_pick', () => {
    const { open, items, onOps } = setup(seeded(['sc_v', 'sc_v']));
    open('arr:i2');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Take' }));
    expect(items('Take')).toEqual(['✓ Auto (by position): 2', '1 · t_take1 + t_take1_harm', '2 · t_take2', '3 · t_take3']);
    fireEvent.click(screen.getByRole('menuitem', { name: '3 · t_take3' }));
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'set_instance_alt_pick', instanceId: 'arr:i2', groupId: 'g_vox', order: 2 }], 'verse (2): take 3');
  });

  it('with a pick, that take is checked and Auto clears it', () => {
    const doc = apply(seeded(['sc_v', 'sc_v']), [{ op: 'set_instance_alt_pick', instanceId: I('arr:i1'), groupId: 'g_vox', order: 1 }]);
    const { open, items, onOps } = setup(doc);
    open('arr:i1');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Take' }));
    expect(items('Take')).toEqual(['Auto (by position): 1', '1 · t_take1 + t_take1_harm', '✓ 2 · t_take2', '3 · t_take3']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Auto (by position): 1' }));
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'set_instance_alt_pick', instanceId: 'arr:i1', groupId: 'g_vox', order: null }], 'verse (1): take by position');
  });

  it('no Take menu for a scene without groups, or with takes switched off', () => {
    const plain = setup(seeded(['sc_c', 'sc_v']));
    plain.open('arr:i1');
    expect(screen.queryByRole('menuitem', { name: 'Take' })).toBeNull();
    plain.unmount();
    const off = setup(seeded(['sc_v']), { capabilities: { takes: false } });
    off.open('arr:i1');
    expect(screen.queryByRole('menuitem', { name: 'Take' })).toBeNull();
  });
});
