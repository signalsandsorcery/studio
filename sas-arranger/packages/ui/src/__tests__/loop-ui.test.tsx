/**
 * Loop markers on the ruler (S-177, D-074): a controlled loop — the host owns
 * it (default on, persistence). Markers drag bar-snapped in each section's
 * meter, a drag across the ruler makes a new range, a toggle and L switch it,
 * a section's span is one gesture away; ONE onLoopChange per gesture, a live
 * preview while dragging. In jsdom a client x IS a content x (x = beat × zoom).
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { ArrangerTimeline, type ArrangerTimelineProps } from '../editor/ArrangerTimeline';
import { drawLanes, drawRuler } from '../editor/draw';
import type { ArrangerLoop } from '../editor/loop';
import { buildRowLayout, buildTimelineModel } from '../editor/model';
import { DEFAULT_THEME } from '../theme';
import { CATALOG, I, seeded } from './fixtures';

const ZOOM = 10;
const tempo = { bpm: 120, sampleRate: 48000 };
const at = (beat: number, extra: Record<string, unknown> = {}) => ({ clientX: beat * ZOOM, clientY: 4, button: 0, ...extra });

function setup(initial: ArrangerLoop | null, extra: Partial<ArrangerTimelineProps> = {}) {
  const changes: ArrangerLoop[] = [];
  const onSeek = vi.fn();
  function Host(): JSX.Element {
    const [loop, setLoop] = useState(initial);
    return (
      <ArrangerTimeline
        doc={seeded()}
        catalog={CATALOG}
        zoom={ZOOM}
        tempo={tempo}
        onSeek={onSeek}
        loop={loop}
        onLoopChange={(next) => {
          changes.push(next);
          setLoop(next);
        }}
        {...extra}
      />
    );
  }
  const utils = render(<Host />);
  const part = (name: string) => utils.container.querySelector(`[data-sas-part="${name}"]`) as HTMLElement;
  const ruler = part('ruler');
  const root = part('arranger');
  const marker = (edge: 'start' | 'end') => part(`loop-${edge}`);
  const shown = () => [Number(marker('start').dataset.beat), Number(marker('end').dataset.beat)];
  return { ...utils, changes, onSeek, part, ruler, root, marker, shown };
}

describe('the markers', () => {
  it('sit at the loop bounds; the toggle reads the state', () => {
    const { marker, part, shown } = setup({ startBeat: 16, endBeat: 48, enabled: true });
    expect(shown()).toEqual([16, 48]);
    expect([marker('start').style.display, marker('end').style.display]).toEqual(['block', 'block']);
    expect(part('loop-toggle').getAttribute('aria-pressed')).toBe('true');
  });

  it('drag one: snapped to bar lines in the meter it crosses (3/4 too), a live preview, ONE change at the end', () => {
    const { marker, changes, shown } = setup({ startBeat: 16, endBeat: 48, enabled: true });
    fireEvent.pointerDown(marker('end'), at(48));
    fireEvent.pointerMove(window, at(52.4));
    expect(shown()).toEqual([16, 51]); // the bridge is 3/4: bars every 3 beats
    fireEvent.pointerMove(window, at(53.2));
    expect(shown()).toEqual([16, 54]);
    expect(changes).toEqual([]);
    fireEvent.pointerUp(window, at(53.2));
    expect(changes).toEqual([{ startBeat: 16, endBeat: 54, enabled: true }]);

    fireEvent.pointerDown(marker('start'), at(16));
    fireEvent.pointerMove(window, at(58)); // past the end: it keeps a bar
    fireEvent.pointerUp(window, at(58));
    expect(changes.at(-1)).toEqual({ startBeat: 51, endBeat: 54, enabled: true });
  });

  it('the hover readout over a marker shows its bar and time; it follows a drag', () => {
    const { marker, part } = setup({ startBeat: 16, endBeat: 48, enabled: true });
    const readout = part('ruler-readout');
    fireEvent.pointerMove(marker('start'), at(16));
    expect([readout.style.display, readout.textContent]).toEqual(['block', 'Loop start 5.1 · 0:08.0']);
    fireEvent.pointerLeave(marker('start'));
    expect(readout.style.display).toBe('none');
    fireEvent.pointerDown(marker('end'), at(48));
    fireEvent.pointerMove(window, at(51.2));
    expect(readout.textContent).toBe('Loop end 14.1 · 0:25.5');
    fireEvent.pointerUp(window, at(51.2));
    expect(readout.style.display).toBe('none');
  });

  it('a click on a marker (no drag) changes nothing', () => {
    const { marker, changes } = setup({ startBeat: 16, endBeat: 48, enabled: true });
    fireEvent.pointerDown(marker('end'), at(48));
    fireEvent.pointerUp(window, at(48));
    expect(changes).toEqual([]);
  });
});

describe('the round trip', () => {
  it('a sent loop stays drawn while the host catches up (no snap-back); one the host never takes reverts', () => {
    vi.useFakeTimers();
    try {
      const onLoopChange = vi.fn();
      const loop = { startBeat: 16, endBeat: 48, enabled: true };
      const view = (l: ArrangerLoop, zoom = ZOOM) => <ArrangerTimeline doc={seeded()} catalog={CATALOG} zoom={zoom} loop={l} onLoopChange={onLoopChange} />;
      const { container, rerender } = render(view(loop));
      const end = () => container.querySelector('[data-sas-part="loop-end"]') as HTMLElement;
      fireEvent.pointerDown(end(), at(48));
      fireEvent.pointerMove(window, at(54));
      fireEvent.pointerUp(window, at(54));
      expect(onLoopChange).toHaveBeenCalledTimes(1);
      expect(end().dataset.beat).toBe('54'); // the host hasn't answered yet …
      rerender(view(loop, ZOOM + 1)); // … and a repaint meanwhile (a zoom) keeps it
      expect(end().dataset.beat).toBe('54');
      rerender(view({ ...loop, endBeat: 54 }));
      expect(end().dataset.beat).toBe('54');
      fireEvent.pointerDown(end(), at(54));
      fireEvent.pointerMove(window, at(60));
      fireEvent.pointerUp(window, at(60));
      expect(end().dataset.beat).toBe('60');
      act(() => {
        vi.advanceTimersByTime(1500);
      });
      expect(end().dataset.beat).toBe('54'); // never taken: back to the host's
    } finally {
      vi.useRealTimers();
    }
  });

  it('Escape mid-drag: no change, the markers back where they were', () => {
    const { marker, changes, shown, root } = setup({ startBeat: 16, endBeat: 48, enabled: true });
    fireEvent.pointerDown(marker('end'), at(48));
    fireEvent.pointerMove(window, at(54));
    expect(shown()).toEqual([16, 54]);
    fireEvent.keyDown(root, { key: 'Escape' });
    fireEvent.pointerUp(window, at(54));
    expect(changes).toEqual([]);
    expect(shown()).toEqual([16, 48]);
  });
});

describe('the ruler', () => {
  it('a drag across it makes a new range (and turns the loop on); a click still seeks', () => {
    const { ruler, changes, onSeek, shown } = setup({ startBeat: 0, endBeat: 60, enabled: false });
    fireEvent.pointerDown(ruler, at(9));
    fireEvent.pointerMove(window, at(31));
    expect(shown()).toEqual([8, 32]);
    fireEvent.pointerUp(window, at(31));
    fireEvent.click(ruler, at(31)); // the click that ends a drag doesn't seek
    expect(changes).toEqual([{ startBeat: 8, endBeat: 32, enabled: true }]);
    expect(onSeek).not.toHaveBeenCalled();
    fireEvent.pointerDown(ruler, at(10));
    fireEvent.pointerUp(window, at(10));
    fireEvent.click(ruler, at(10));
    expect(onSeek).toHaveBeenCalledWith(10);
    expect(changes).toHaveLength(1);
  });

  it('a double-click over a section loops that section', () => {
    const { ruler, changes } = setup({ startBeat: 0, endBeat: 60, enabled: false });
    fireEvent.doubleClick(ruler, at(50));
    expect(changes).toEqual([{ startBeat: 48, endBeat: 60, enabled: true }]);
  });

  it('draws the range across the ruler and the lanes, dimmer when off', () => {
    const model = buildTimelineModel(seeded(), CATALOG);
    const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });
    const paint = (draw: (ctx: CanvasRenderingContext2D) => void) => {
      const fills: Array<[number, number, number, number, unknown, number]> = [];
      const state = { fillStyle: '' as unknown, globalAlpha: 1, strokeStyle: '' as unknown, lineWidth: 1, font: '' };
      const ctx = new Proxy(state as unknown as CanvasRenderingContext2D, {
        get: (_t, prop: string) =>
          prop in state
            ? (state as Record<string, unknown>)[prop]
            : (...args: number[]) => {
                if (prop === 'fillRect') fills.push([args[0], args[1], args[2], args[3], state.fillStyle, state.globalAlpha]);
              },
        set: (_t, prop: string, v) => {
          (state as Record<string, unknown>)[prop] = v;
          return true;
        },
      });
      draw(ctx);
      return fills.filter(([, , , , style]) => style === DEFAULT_THEME.loopRegion || style === DEFAULT_THEME.loopMarker);
    };
    const ruler = (enabled: boolean) => paint((ctx) => drawRuler(ctx, model, ZOOM, DEFAULT_THEME, { x: 0, width: 1000, height: 18 }, null, { startBeat: 16, endBeat: 48, enabled }));
    expect(ruler(true)).toEqual([[160, 0, 320, 18, DEFAULT_THEME.loopRegion, 1]]);
    expect(ruler(false)[0][5]).toBeLessThan(0.5);
    const lanes = (enabled: boolean) =>
      paint((ctx) =>
        drawLanes(ctx, { model, layout, pxPerBeat: ZOOM, theme: DEFAULT_THEME, viewport: { x: 0, y: 0, width: 1000, height: 400 }, selection: new Set(), loop: { startBeat: 16, endBeat: 48, enabled } })
      );
    const on = lanes(true);
    expect(on.find(([x, , w, , style]) => x === 160 && w === 320 && style === DEFAULT_THEME.loopRegion)).toBeDefined(); // the wash
    expect(on.filter(([, , w, , style]) => w === 1 && style === DEFAULT_THEME.loopMarker).map(([x]) => x)).toEqual([160, 480]); // the edges
    const off = lanes(false);
    expect(Math.max(...off.map((f) => f[5]))).toBeLessThan(Math.max(...on.map((f) => f[5])));
  });
});

describe('on / off', () => {
  it('the toggle and L switch it (one change each); ⇧L loops the selected sections', () => {
    const { part, root, changes } = setup({ startBeat: 16, endBeat: 48, enabled: true }, { selection: [I('arr:i2'), I('arr:i3')] });
    fireEvent.click(part('loop-toggle'));
    expect(changes).toEqual([{ startBeat: 16, endBeat: 48, enabled: false }]);
    expect(part('loop-toggle').getAttribute('aria-pressed')).toBe('false');
    fireEvent.keyDown(root, { key: 'l' });
    expect(changes.at(-1)).toEqual({ startBeat: 16, endBeat: 48, enabled: true });
    fireEvent.keyDown(root, { key: 'L', shiftKey: true });
    expect(changes.at(-1)).toEqual({ startBeat: 16, endBeat: 60, enabled: true });
    expect(changes).toHaveLength(3);
  });
});

describe('a section in one gesture', () => {
  it('its ⟲ loops it (pressed while it is the loop); again → the whole arrangement; the menu too', () => {
    const { container, changes } = setup({ startBeat: 0, endBeat: 60, enabled: true });
    const loopButton = (id: string) => container.querySelector(`[data-instance-id="${id}"] [data-sas-part="loop-instance"]`) as HTMLElement;
    fireEvent.click(loopButton('arr:i2'));
    expect(changes).toEqual([{ startBeat: 16, endBeat: 48, enabled: true }]);
    expect(['arr:i1', 'arr:i2', 'arr:i3'].map((id) => loopButton(id).getAttribute('aria-pressed'))).toEqual(['false', 'true', 'false']);
    fireEvent.click(loopButton('arr:i2'));
    expect(changes.at(-1)).toEqual({ startBeat: 0, endBeat: 60, enabled: true });
    fireEvent.contextMenu(container.querySelector('[data-instance-id="arr:i1"]') as HTMLElement, { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Loop this section' }));
    expect(changes.at(-1)).toEqual({ startBeat: 0, endBeat: 16, enabled: true });
  });
});

describe('who may change it', () => {
  const tryEverything = (s: ReturnType<typeof setup>) => {
    fireEvent.pointerDown(s.marker('end'), at(48));
    fireEvent.pointerMove(window, at(54));
    fireEvent.pointerUp(window, at(54));
    fireEvent.pointerDown(s.ruler, at(9));
    fireEvent.pointerMove(window, at(31));
    fireEvent.pointerUp(window, at(31));
    fireEvent.doubleClick(s.ruler, at(50));
    fireEvent.click(s.part('loop-toggle'));
    fireEvent.keyDown(s.root, { key: 'l' });
  };

  it("capability 'loop' off: shown, not changed (and the ruler still seeks)", () => {
    const s = setup({ startBeat: 16, endBeat: 48, enabled: true }, { capabilities: { loop: false } });
    tryEverything(s);
    expect(s.changes).toEqual([]);
    expect(s.shown()).toEqual([16, 48]);
    expect((s.part('loop-toggle') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(s.ruler, at(10));
    expect(s.onSeek).toHaveBeenCalledWith(10);
  });

  it('no onLoopChange: display only', () => {
    const { container } = render(<ArrangerTimeline doc={seeded()} catalog={CATALOG} zoom={ZOOM} loop={{ startBeat: 16, endBeat: 48, enabled: false }} />);
    expect((container.querySelector('[data-sas-part="loop-toggle"]') as HTMLButtonElement).disabled).toBe(true);
    expect((container.querySelector('[data-sas-part="loop-start"]') as HTMLElement).dataset.beat).toBe('16');
  });

  it('a read-only DOCUMENT still loops: the loop is playback, like seeking', () => {
    const s = setup({ startBeat: 16, endBeat: 48, enabled: true }, { readOnly: true });
    fireEvent.click(s.part('loop-toggle'));
    expect(s.changes).toEqual([{ startBeat: 16, endBeat: 48, enabled: false }]);
  });

  it('no `loop`: no markers, and the legacy loop-this-instance props work as before', () => {
    const onLoopInstance = vi.fn();
    const { container } = render(<ArrangerTimeline doc={seeded()} catalog={CATALOG} zoom={ZOOM} onLoopInstance={onLoopInstance} selection={[I('arr:i2')]} />);
    expect(container.querySelector('[data-sas-part="loop-start"]')).toBeNull();
    expect(container.querySelector('[data-sas-part="loop-toggle"]')).toBeNull();
    fireEvent.keyDown(container.querySelector('[data-sas-part="arranger"]') as HTMLElement, { key: 'l' });
    expect(onLoopInstance).toHaveBeenCalledWith('arr:i2');
  });

  it('with `loop`, the legacy onLoopInstance is not called', () => {
    const onLoopInstance = vi.fn();
    const s = setup({ startBeat: 0, endBeat: 60, enabled: true }, { onLoopInstance, selection: [I('arr:i2')] });
    fireEvent.keyDown(s.root, { key: 'l' });
    fireEvent.click(s.container.querySelector('[data-instance-id="arr:i2"] [data-sas-part="loop-instance"]') as HTMLElement);
    expect(onLoopInstance).not.toHaveBeenCalled();
    expect(s.changes).toEqual([
      { startBeat: 0, endBeat: 60, enabled: false },
      { startBeat: 16, endBeat: 48, enabled: true },
    ]);
  });
});
