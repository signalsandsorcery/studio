/**
 * ArrangerTimeline end to end in jsdom: real pointer sequences (PointerEvent
 * shimmed on MouseEvent) → the exact op batch + label the host receives. In
 * jsdom every rect is 0×0 and scroll is 0, so a client coordinate IS a
 * content coordinate: x = beat × zoom, y = the lane row (cellCenter).
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { ArrangementDoc, Op } from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline, type ArrangerTimelineProps } from '../editor/ArrangerTimeline';
import { buildRowLayout, buildTimelineModel, cellCenter } from '../editor/model';
import { applyAll, CATALOG, I, scenarioDoc, seeded, T, V } from './fixtures';

const ZOOM = 12; // px per beat

function setup(doc: ArrangementDoc, extra: Partial<ArrangerTimelineProps> = {}) {
  const onOps = vi.fn<(ops: Op[], label: string) => void>();
  let n = 0;
  const utils = render(
    <ArrangerTimeline doc={doc} catalog={CATALOG} onOps={onOps} newId={() => `u${++n}`} zoom={ZOOM} {...extra} />
  );
  const lanes = utils.container.querySelector('[data-sas-part="lanes"]') as HTMLElement;
  const header = utils.container.querySelector('[data-sas-part="header"]') as HTMLElement;
  const root = utils.container.querySelector('[data-sas-part="arranger"]') as HTMLElement;
  const instance = (id: string) => utils.container.querySelector(`[data-instance-id="${id}"]`) as HTMLElement;
  const model = buildTimelineModel(doc, CATALOG);
  const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });
  const cell = (trackId: string, instanceIndex: number, bar: number) => cellCenter(model, layout, ZOOM, T(trackId), { instanceIndex, bar });
  return { ...utils, onOps, lanes, header, root, instance, cell, model, layout };
}

const at = (x: number, y = 5, extra: Record<string, unknown> = {}) => ({ clientX: x, clientY: y, button: 0, ...extra });

describe('ArrangerTimeline — rendering', () => {
  it('draws the palette, the instance strip, the lane groups and the tracks, with data hooks', () => {
    const { container } = setup(scenarioDoc('guest-run'));
    expect([...container.querySelectorAll('[data-sas-part="palette-scene"]')].map((b) => b.textContent)).toEqual(['A verse', 'B chorus', 'C bridge']);
    const blocks = [...container.querySelectorAll('[data-sas-part="instance"]')] as HTMLElement[];
    expect(blocks.map((b) => [b.dataset.instanceId, b.style.left, b.style.width])).toEqual([
      ['arr-guest-run:i1', '0px', '288px'],
      ['arr-guest-run:i2', '288px', '288px'],
      ['arr-guest-run:i3', '576px', '336px'],
      ['arr-guest-run:i4', '912px', '144px'],
    ]);
    expect([...container.querySelectorAll('[data-sas-part="group-header"]')].map((g) => g.textContent)).toEqual([
      '▾ A · verse (3)',
      '▾ B · chorus (3)',
      '▾ C · bridge (2)',
    ]);
    expect(container.querySelectorAll('[data-sas-part="track"]')).toHaveLength(8);
  });

  it('badges linked copies and missing scenes, and marks stem status and new tracks', () => {
    const linked = applyAll(seeded(), [
      { op: 'duplicate_instance', sourceInstanceId: I('arr:i2'), newInstanceId: I('l'), orderKey: 'a3', linked: true },
    ]);
    const { container, instance } = setup(linked, { stemStatus: { t_a_kick: 'stale' } as never, newTrackIds: [T('t_a_pad')] });
    expect(instance('arr:i2').dataset.linked).toBe('');
    expect(instance('l').querySelector('[data-sas-part="link-badge"]')).not.toBeNull();
    expect(instance('arr:i1').dataset.linked).toBeUndefined();
    expect((container.querySelector('[data-track-id="t_a_kick"]') as HTMLElement).dataset.stemStatus).toBe('stale');
    expect(container.querySelector('[data-track-id="t_a_pad"] [data-sas-part="new-badge"]')).not.toBeNull();

    const withoutB = { scenes: CATALOG.scenes.filter((s) => s.id !== 'sc_b'), tracks: CATALOG.tracks.filter((t) => t.homeSceneId !== 'sc_b') };
    const missing = render(<ArrangerTimeline doc={scenarioDoc('missing-scene')} catalog={withoutB} />);
    const block = missing.container.querySelector('[data-instance-id="arr-missing-scene:i2"]') as HTMLElement;
    expect(block.dataset.missing).toBe('');
    expect(block.textContent).toContain('scene missing');
  });

  it('places the playhead from beats, from frames + tempo, or from a store', () => {
    const { container, rerender } = setup(seeded(), { playheadBeat: 10 });
    const heads = () => [...container.querySelectorAll('[data-sas-part="playhead"]')] as HTMLElement[];
    expect(heads().map((h) => [h.style.display, h.style.transform])).toEqual([
      ['block', 'translateX(120px)'],
      ['block', 'translateX(120px)'],
    ]);
    // Both scroll with the timeline: the header one lives in the scrolled strip layer.
    expect(heads().every((h) => h.closest('[data-sas-part="strip"], [data-sas-part="lanes"]'))).toBe(true);
    rerender(<ArrangerTimeline doc={seeded()} catalog={CATALOG} zoom={ZOOM} playheadFrame={24000 * 4} tempo={{ bpm: 120, sampleRate: 48000 }} />);
    expect(heads()[0].style.transform).toBe('translateX(48px)');
    let listener: (beat: number) => void = () => undefined;
    const store = { get: () => 2, subscribe: (fn: (beat: number) => void) => ((listener = fn), () => undefined) };
    rerender(<ArrangerTimeline doc={seeded()} catalog={CATALOG} zoom={ZOOM} playheadStore={store} />);
    expect(heads()[0].style.transform).toBe('translateX(24px)');
    act(() => listener(30));
    expect(heads()[1].style.transform).toBe('translateX(360px)');
  });
});

describe('ArrangerTimeline — instance gestures', () => {
  it('a palette click appends the scene; a drag inserts it where it drops', () => {
    const { container, lanes, onOps } = setup(seeded());
    const chorus = container.querySelector('[data-scene-id="sc_b"]') as HTMLElement;
    fireEvent.pointerDown(chorus, at(0));
    fireEvent.pointerUp(chorus, at(0));
    expect(onOps).toHaveBeenLastCalledWith(
      [{ op: 'insert_instance', instanceId: 'u1', orderKey: 'a3', newVariant: { variantId: 'u2', sceneId: 'sc_b', lengthBars: 8, newLayers: 'on' } }],
      'Insert chorus'
    );
    fireEvent.pointerDown(chorus, at(0));
    fireEvent.pointerMove(lanes, at(20 * ZOOM, 30)); // beat 20: in b's first half → before b
    const marker = container.querySelector('[data-sas-part="lanes"] [data-sas-part="insertion-marker"]') as HTMLElement;
    expect([marker.style.display, marker.dataset.sasIndex]).toEqual(['block', '1']);
    fireEvent.pointerUp(lanes, at(20 * ZOOM, 30));
    expect(onOps.mock.calls.at(-1)?.[0][0]).toMatchObject({ op: 'insert_instance', orderKey: 'a0V', newVariant: { sceneId: 'sc_b' } });
    expect(marker.style.display).toBe('none');
    // Dropped outside the editor: nothing.
    const calls = onOps.mock.calls.length;
    fireEvent.pointerDown(chorus, at(0));
    fireEvent.pointerMove(document.body, at(300));
    fireEvent.pointerUp(document.body, at(300));
    expect(onOps.mock.calls.length).toBe(calls);
  });

  it('drag moves; Alt-drag makes a linked copy; Cmd/Ctrl-drag an independent copy', () => {
    const { header, instance, onOps } = setup(seeded());
    const drag = (id: string, fromX: number, toX: number, mods: Record<string, unknown> = {}) => {
      fireEvent.pointerDown(instance(id), at(fromX));
      fireEvent.pointerMove(header, at(toX, 5, mods));
      fireEvent.pointerUp(header, at(toX, 5, mods));
    };
    drag('arr:i3', 50 * ZOOM, 5);
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'move_instance', instanceId: 'arr:i3', orderKey: 'Zz' }], 'Move bridge');
    drag('arr:i1', 5, 59 * ZOOM, { altKey: true });
    expect(onOps).toHaveBeenLastCalledWith(
      [{ op: 'duplicate_instance', sourceInstanceId: 'arr:i1', newInstanceId: 'u1', orderKey: 'a3', linked: true }],
      'Link verse'
    );
    drag('arr:i1', 5, 59 * ZOOM, { metaKey: true });
    expect(onOps).toHaveBeenLastCalledWith(
      [{ op: 'duplicate_instance', sourceInstanceId: 'arr:i1', newInstanceId: 'u2', orderKey: 'a3', linked: false, newVariantId: 'u3' }],
      'Copy verse'
    );
  });

  it('a click selects, Shift adds, and a multi-selection drags as ONE batch', () => {
    const onSelectionChange = vi.fn();
    const { header, instance, onOps } = setup(seeded(), { onSelectionChange });
    fireEvent.pointerDown(instance('arr:i1'), at(5));
    fireEvent.pointerUp(instance('arr:i1'), at(5));
    fireEvent.pointerDown(instance('arr:i2'), at(20 * ZOOM, 5, { shiftKey: true }));
    fireEvent.pointerUp(instance('arr:i2'), at(20 * ZOOM, 5, { shiftKey: true }));
    expect(onSelectionChange.mock.calls.map((c) => c[0])).toEqual([['arr:i1'], ['arr:i1', 'arr:i2']]);
    expect(instance('arr:i2').dataset.selected).toBe('');
    fireEvent.pointerDown(instance('arr:i1'), at(5));
    fireEvent.pointerMove(header, at(59 * ZOOM));
    fireEvent.pointerUp(header, at(59 * ZOOM));
    expect(onOps).toHaveBeenCalledTimes(1);
    expect(onOps).toHaveBeenLastCalledWith(
      [
        { op: 'move_instance', instanceId: 'arr:i1', orderKey: 'a3' },
        { op: 'move_instance', instanceId: 'arr:i2', orderKey: 'a4' },
      ],
      'Move 2 instances'
    );
  });

  it("dragging an instance's right edge resizes its variant, in whole bars", () => {
    const { instance, header, onOps } = setup(seeded());
    const handle = instance('arr:i2').querySelector('[data-sas-part="resize-handle"]') as HTMLElement;
    fireEvent.pointerDown(handle, at(48 * ZOOM));
    fireEvent.pointerMove(header, at(48 * ZOOM + 4 * 4 * ZOOM + 7)); // +4 bars (and a bit)
    fireEvent.pointerUp(header, at(48 * ZOOM + 4 * 4 * ZOOM + 7));
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'set_variant_length', variantId: 'arr:v2', lengthBars: 12 }], 'Resize chorus to 12 bars');
  });

  it('a LINKED instance: its edge says the copies follow; Alt on release resizes just this one (unlink + resize, one batch)', () => {
    const linked = applyAll(seeded(), [
      { op: 'duplicate_instance', sourceInstanceId: I('arr:i2'), newInstanceId: I('copy'), orderKey: 'a3', linked: true },
    ]);
    const { instance, header, onOps } = setup(linked);
    const handle = instance('arr:i2').querySelector('[data-sas-part="resize-handle"]') as HTMLElement;
    expect(handle.title).toBe('Drag to resize — its linked copies resize too. Hold Alt to resize just this one (unlinks it).');
    fireEvent.pointerDown(handle, at(48 * ZOOM));
    fireEvent.pointerMove(header, at(48 * ZOOM + 4 * 4 * ZOOM + 7));
    fireEvent.pointerUp(header, at(48 * ZOOM + 4 * 4 * ZOOM + 7, 5, { altKey: true }));
    const [ops, label] = onOps.mock.lastCall!;
    expect(label).toBe('Resize chorus (1) to 12 bars (unlinked)');
    expect(ops).toEqual([
      { op: 'make_unique', instanceId: 'arr:i2', newVariantId: 'u1' },
      { op: 'set_variant_length', variantId: 'u1', lengthBars: 12 },
    ]);
    const after = applyAll(linked, ops);
    expect([after.variants[V('u1')].lengthBars, after.variants[V('arr:v2')].lengthBars]).toEqual([12, 8]); // the copy kept its length
    // Without Alt, the shared variant resizes (every copy follows).
    fireEvent.pointerDown(handle, at(48 * ZOOM));
    fireEvent.pointerMove(header, at(48 * ZOOM + 4 * 4 * ZOOM + 7));
    fireEvent.pointerUp(header, at(48 * ZOOM + 4 * 4 * ZOOM + 7));
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'set_variant_length', variantId: 'arr:v2', lengthBars: 12 }], 'Resize chorus (1) to 12 bars');
    // An unlinked instance: Alt changes nothing.
    const verse = instance('arr:i1').querySelector('[data-sas-part="resize-handle"]') as HTMLElement;
    expect(verse.title).toBe('Drag to resize');
    fireEvent.pointerDown(verse, at(16 * ZOOM));
    fireEvent.pointerMove(header, at(16 * ZOOM + 4 * ZOOM * 4 + 7));
    fireEvent.pointerUp(header, at(16 * ZOOM + 4 * ZOOM * 4 + 7, 5, { altKey: true }));
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'set_variant_length', variantId: 'arr:v1', lengthBars: 8 }], 'Resize verse to 8 bars');
  });

  it('right-click an instance: a menu — Rename edits its label in place', () => {
    const onOpenInstance = vi.fn();
    const { instance, container, onOps } = setup(seeded(), { onOpenInstance });
    fireEvent.contextMenu(instance('arr:i2'), at(60 * ZOOM));
    const menu = screen.getByRole('menu', { name: 'B1 chorus' });
    expect([...menu.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent!.replace('▸', ''))).toEqual([
      'Rename',
      'Edit this scene',
      'Fade in section', // S-100
      'Fade out section',
      'Copy section name', // S-180
      'Copy section ID',
      'Delete',
    ]);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    expect(container.querySelector('[data-sas-part="instance-menu"]')).toBeNull();
    const input = screen.getByLabelText('Instance name') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Drop' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'set_instance_label', instanceId: 'arr:i2', label: 'Drop' }], 'Rename chorus');
    // Edit this scene is the host's jump to compose.
    fireEvent.contextMenu(instance('arr:i1'), at(5));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit this scene' }));
    expect(onOpenInstance).toHaveBeenCalledWith('arr:i1');
  });

  it('double-click the LABEL renames; double-click the body is the host\u2019s "edit this scene"', () => {
    const onOpenInstance = vi.fn();
    const { instance, onOps } = setup(seeded(), { onOpenInstance });
    const block = instance('arr:i1');
    expect(block.title).toContain('Double-click to edit this scene');
    fireEvent.doubleClick(block);
    expect(onOpenInstance).toHaveBeenCalledWith('arr:i1');
    const label = block.querySelector('[data-sas-part="instance-label"]') as HTMLElement;
    expect(label.title).toBe('Double-click to rename');
    fireEvent.doubleClick(label);
    expect(onOpenInstance).toHaveBeenCalledTimes(1);
    const input = screen.getByLabelText('Instance name') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Intro' } });
    fireEvent.blur(input);
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'set_instance_label', instanceId: 'arr:i1', label: 'Intro' }], 'Rename verse');
  });

  it('Delete removes the selection; Cmd-C / Cmd-V pastes an independent copy after it (from the clipboard)', () => {
    const { instance, root, onOps } = setup(seeded());
    fireEvent.pointerDown(instance('arr:i1'), at(5));
    fireEvent.pointerUp(instance('arr:i1'), at(5));
    fireEvent.keyDown(root, { key: 'c', metaKey: true });
    fireEvent.keyDown(root, { key: 'v', metaKey: true });
    expect(onOps).toHaveBeenLastCalledWith(
      [{ op: 'insert_instance', instanceId: 'u1', orderKey: 'a0V', newVariant: { variantId: 'u2', sceneId: 'sc_a', lengthBars: 4, newLayers: 'on' } }],
      'Paste verse'
    );
    // The pasted copy is the selection now; select the verse again to delete it.
    fireEvent.pointerDown(instance('arr:i1'), at(5));
    fireEvent.pointerUp(instance('arr:i1'), at(5));
    fireEvent.keyDown(root, { key: 'Delete' });
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'delete_instance', instanceId: 'arr:i1' }], 'Delete verse');
  });

  it('"Make unique" appears on a selected linked copy', () => {
    const linked = applyAll(seeded(), [
      { op: 'duplicate_instance', sourceInstanceId: I('arr:i2'), newInstanceId: I('l'), orderKey: 'a3', linked: true },
    ]);
    const { instance, onOps } = setup(linked, { selection: [I('l')] });
    const button = instance('l').querySelector('[data-sas-part="make-unique"]') as HTMLElement;
    fireEvent.click(button);
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'make_unique', instanceId: 'l', newVariantId: 'u1' }], 'Make chorus (2) unique');
    expect(instance('arr:i2').querySelector('[data-sas-part="make-unique"]')).toBeNull(); // not selected
  });
});

describe('ArrangerTimeline — lane gestures', () => {
  it('in Draw mode, a click toggles the layer for the whole instance', () => {
    const { lanes, cell, onOps } = setup(seeded(), { defaultTool: 'draw' });
    const p = cell('t_a_kick', 0, 2);
    fireEvent.pointerDown(lanes, at(p.x, p.y));
    fireEvent.pointerUp(lanes, at(p.x, p.y));
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'set_layer_play', variantId: 'arr:v1', trackId: 't_a_kick', play: 'off' }], 'Toggle kick1 in verse');
  });

  it("in Draw mode, painting across instances (a's kick into b and c) is ONE batch with one op per variant", () => {
    const { lanes, cell, onOps } = setup(seeded(), { defaultTool: 'draw' });
    const from = cell('t_a_kick', 1, 1); // a guest cell in b: off → the brush paints on
    const to = cell('t_a_kick', 2, 2);
    fireEvent.pointerDown(lanes, at(from.x, from.y));
    fireEvent.pointerMove(lanes, at(from.x + 40, from.y));
    fireEvent.pointerMove(lanes, at(to.x, from.y + 30)); // y no longer matters: the row is fixed
    fireEvent.pointerUp(lanes, at(to.x, from.y + 30));
    expect(onOps).toHaveBeenCalledTimes(1);
    expect(onOps).toHaveBeenLastCalledWith(
      [
        { op: 'set_layer_play', variantId: 'arr:v2', trackId: 't_a_kick', play: 'on' },
        { op: 'set_layer_play', variantId: 'arr:v3', trackId: 't_a_kick', play: { mask: '1100' } },
      ],
      'Paint kick1 on'
    );
  });

  it("dragging a run's fade handle sets the fade (quarter-beat snap)", () => {
    const { lanes, layout, onOps } = setup(seeded());
    const row = layout.byTrack.get(T('t_a_kick'))!;
    fireEvent.pointerDown(lanes, at(2, row.top + 3)); // the kick run's start, upper half
    fireEvent.pointerMove(lanes, at(4 * ZOOM, row.top + 3));
    fireEvent.pointerUp(lanes, at(4 * ZOOM, row.top + 3));
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'set_clip_fade', variantId: 'arr:v1', trackId: 't_a_kick', bar: 1, atBeats: 0, fadeInBeats: 4 }], 'Fade in kick1: 1 bar');
  });

  it('right-click opens the lane inspector; its fields emit fades, gain, phase and reset', () => {
    const doc = applyAll(seeded(), [{ op: 'set_layer_gain', variantId: V('arr:v2'), trackId: T('t_b_lead'), gainDb: -2 }]);
    const { lanes, cell, onOps } = setup(doc);
    const p = cell('t_b_lead', 1, 3);
    fireEvent.contextMenu(lanes, at(p.x, p.y));
    // On a run, right-click is the run menu (S-100); the inspector is its last item.
    fireEvent.click(screen.getByRole('menuitem', { name: 'Fade & gain settings…' }));
    const dialog = screen.getByRole('dialog', { name: 'lead1 in chorus' });
    const gain = screen.getByLabelText('Lane gain (dB)') as HTMLInputElement;
    expect(gain.value).toBe('-2');
    fireEvent.change(gain, { target: { value: '-4.5' } });
    fireEvent.blur(gain);
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'set_layer_gain', variantId: 'arr:v2', trackId: 't_b_lead', gainDb: -4.5 }], 'Gain lead1');
    const fadeOut = screen.getByLabelText('Lane fade out (beats)') as HTMLInputElement;
    fireEvent.change(fadeOut, { target: { value: '2' } });
    fireEvent.blur(fadeOut);
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'set_layer_fade', variantId: 'arr:v2', trackId: 't_b_lead', fadeOutBeats: 2 }], 'Fade out lead1');
    fireEvent.change(screen.getByLabelText('Phase'), { target: { value: 'run' } });
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'set_layer_phase', variantId: 'arr:v2', trackId: 't_b_lead', phase: 'run' }], 'Phase lead1');
    fireEvent.click(screen.getByText('Back to defaults'));
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'clear_layer', variantId: 'arr:v2', trackId: 't_b_lead' }], 'Reset lead1 in chorus');
    expect(dialog.isConnected).toBe(false);
  });

  it('a new track: "Turn off in arranged sections" and "reviewed"', () => {
    const doc = applyAll(seeded(), [{ op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_kick'), play: { mask: '0011' } }]);
    const onReviewNewTrack = vi.fn();
    const { container, onOps } = setup(doc, { newTrackIds: [T('t_a_pad')], onReviewNewTrack });
    const button = container.querySelector('[data-sas-part="new-off-carved"]') as HTMLElement;
    expect(button.getAttribute('aria-label')).toBe('Turn off in arranged sections'); // an icon button (S-185)
    fireEvent.click(button);
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'set_layer_play', variantId: 'arr:v1', trackId: 't_a_pad', play: 'off' }], 'pad1 off in arranged sections');
    fireEvent.click(container.querySelector('[data-sas-part="new-reviewed"]') as HTMLElement);
    expect(onReviewNewTrack).toHaveBeenCalledWith('t_a_pad');
  });

  it("hovering a guest run says where it comes from", () => {
    const { lanes, cell } = setup(scenarioDoc('guest-run'));
    const p = cell('t_a_kick', 1, 2);
    fireEvent.pointerMove(lanes, at(p.x, p.y));
    const tooltip = lanes.querySelector('[data-sas-part="tooltip"]') as HTMLElement;
    expect([tooltip.style.display, tooltip.textContent]).toEqual(['block', 'from verse']);
  });
});

describe('ArrangerTimeline — view and permissions', () => {
  it('collapsing a scene group hides its lanes and shows the guest summary strip', () => {
    const onCollapsedScenesChange = vi.fn();
    const { container } = setup(scenarioDoc('guest-run'), { onCollapsedScenesChange });
    fireEvent.click(container.querySelector('[data-scene-id="sc_a"][data-sas-part="group-header"]') as HTMLElement);
    expect(onCollapsedScenesChange).toHaveBeenCalledWith(['sc_a']);
    expect(container.querySelector('[data-track-id="t_a_kick"]')).toBeNull();
    expect(container.querySelector('[data-sas-part="guest-summary"]')).not.toBeNull();
    expect((container.querySelector('[data-scene-id="sc_a"][data-sas-part="group-header"]') as HTMLElement).getAttribute('aria-expanded')).toBe('false');
  });

  it('read-only (or no onOps) emits nothing; capabilities switch single gestures off', () => {
    const onOps = vi.fn();
    const ro = render(<ArrangerTimeline doc={seeded()} catalog={CATALOG} onOps={onOps} readOnly zoom={ZOOM} />);
    const lanes = ro.container.querySelector('[data-sas-part="lanes"]') as HTMLElement;
    expect((ro.container.querySelector('[data-scene-id="sc_a"]') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.pointerDown(lanes, at(20, 30));
    fireEvent.pointerUp(lanes, at(20, 30));
    fireEvent.keyDown(ro.container.querySelector('[data-sas-part="arranger"]') as HTMLElement, { key: 'Delete' });
    expect(onOps).not.toHaveBeenCalled();
    expect(ro.container.querySelector('[data-sas-part="resize-handle"]')).toBeNull();
    ro.unmount();

    const { lanes: lanes2, cell, onOps: onOps2, header, instance } = setup(seeded(), { capabilities: { paint: false, link: false } });
    const p = cell('t_a_kick', 0, 2);
    fireEvent.pointerDown(lanes2, at(p.x, p.y));
    fireEvent.pointerUp(lanes2, at(p.x, p.y));
    fireEvent.pointerDown(instance('arr:i1'), at(5));
    fireEvent.pointerMove(header, at(59 * ZOOM, 5, { altKey: true }));
    fireEvent.pointerUp(header, at(59 * ZOOM, 5, { altKey: true }));
    expect(onOps2).not.toHaveBeenCalled();
  });

  it('the ruler seeks; Ctrl-wheel zooms', () => {
    const onSeek = vi.fn();
    const onZoomChange = vi.fn();
    const { container, lanes } = setup(seeded(), { onSeek, onZoomChange });
    fireEvent.click(container.querySelector('[data-sas-part="ruler"]') as HTMLElement, at(10 * ZOOM));
    expect(onSeek).toHaveBeenCalledWith(10);
    fireEvent.wheel(lanes, { deltaY: -100, ctrlKey: true, clientX: 0 });
    expect(onZoomChange.mock.calls[0][0]).toBeCloseTo(ZOOM * 1.15, 6);
  });

  it('a pinch on a trackpad zooms by as much as the fingers moved, and the browser does not zoom its page', () => {
    const onZoomChange = vi.fn();
    const { lanes } = setup(seeded(), { onZoomChange });
    // fireEvent answers false when the browser's own action was prevented.
    expect(fireEvent.wheel(lanes, { deltaY: -2, ctrlKey: true, clientX: 0 })).toBe(false);
    expect(onZoomChange.mock.calls[0][0]).toBeCloseTo(ZOOM * Math.exp(0.02), 6);
    expect(fireEvent.wheel(lanes, { deltaY: -2, clientX: 0 })).toBe(true);
    expect(onZoomChange).toHaveBeenCalledTimes(1);
  });
});
