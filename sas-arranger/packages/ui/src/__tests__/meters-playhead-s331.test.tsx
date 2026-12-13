/**
 * S-331: the timeline's playing-time cost off React and off paint.
 * - The gutter meters from a `levelsStore`: N level ticks → 0 timeline
 *   renders; each change is written once, in the next animation frame, as the
 *   bar's transform (compositor-only), and the meter shows / hides with the
 *   store. The legacy `levels` prop still drives them exactly as before.
 * - The playhead: each one (and its time readout) is its own compositor
 *   layer, and a tick writes only a transform — never the canvases.
 */
import { act, render } from '@testing-library/react';
import { Profiler, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TrackId } from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline, type ArrangerTimelineProps, type LevelsStore } from '../editor/ArrangerTimeline';
import type { PositionStore } from '../theme';
import { CATALOG, seeded } from './fixtures';

const ZOOM = 12;
const tempo = { bpm: 120, sampleRate: 48000 };
const TRACKS = CATALOG.tracks.map((t) => t.id);

type Levels = Partial<Record<TrackId, number>>;

/** A host's store: `set` notifies with the new value (the listener may ignore it). */
function levelsStore(initial: Levels = {}): LevelsStore & { set(next: Levels): void; listeners: number } {
  let current = initial;
  const listeners = new Set<(levels: Levels) => void>();
  return {
    get: () => current,
    set(next: Levels) {
      current = next;
      for (const fn of [...listeners]) fn(next);
    },
    subscribe(fn: (levels: Levels) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    get listeners() {
      return listeners.size;
    },
  };
}

function positionStore(initial: number): PositionStore & { set(beat: number): void } {
  let beat = initial;
  const listeners = new Set<(b: number) => void>();
  return {
    get: () => beat,
    set(next: number) {
      beat = next;
      for (const fn of [...listeners]) fn(next);
    },
    subscribe: (fn: (b: number) => void) => (listeners.add(fn), () => listeners.delete(fn)),
  };
}

/** Animation frames held until `flush()` (the timeline's repaints and meter writes alike). */
let frames: Map<number, FrameRequestCallback>;
let nextFrame: number;
function flush(): void {
  const run = [...frames.values()];
  frames.clear();
  for (const fn of run) fn(performance.now());
}

beforeEach(() => {
  frames = new Map();
  nextFrame = 1;
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((fn: FrameRequestCallback) => {
    const id = nextFrame++;
    frames.set(id, fn);
    return id;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => {
    frames.delete(id);
  });
});
afterEach(() => vi.restoreAllMocks());

/** The timeline inside a Profiler: `commits()` counts its React renders (commits). */
function mount(props: Partial<ArrangerTimelineProps>) {
  let commits = 0;
  const tree = (extra: Partial<ArrangerTimelineProps>): ReactElement => (
    <Profiler id="timeline" onRender={() => void commits++}>
      <ArrangerTimeline doc={seeded()} catalog={CATALOG} zoom={ZOOM} {...props} {...extra} />
    </Profiler>
  );
  const utils = render(tree({}));
  act(() => flush());
  const meter = (trackId: string) => utils.container.querySelector(`[data-sas-part="track"][data-track-id="${trackId}"] > [data-sas-part="level"]`) as HTMLElement | null;
  const bar = (trackId: string) => meter(trackId)?.firstElementChild as HTMLElement | null;
  return { ...utils, commits: () => commits, meter, bar, rerenderWith: (extra: Partial<ArrangerTimelineProps>) => utils.rerender(tree(extra)) };
}

/** Style mutations as [target, the properties whose values changed]. */
function styleChanges(records: MutationRecord[]): Array<[HTMLElement, string[]]> {
  return records.map((r) => {
    expect(r.type).toBe('attributes');
    expect(r.attributeName).toBe('style');
    const before = document.createElement('div');
    before.setAttribute('style', r.oldValue ?? '');
    const after = (r.target as HTMLElement).style;
    const props = new Set([...Array.from(before.style), ...Array.from(after)]);
    return [r.target as HTMLElement, [...props].filter((p) => before.style.getPropertyValue(p) !== after.getPropertyValue(p))];
  });
}

function observe(root: HTMLElement): MutationObserver {
  const observer = new MutationObserver(() => undefined);
  observer.observe(root, { subtree: true, attributes: true, attributeOldValue: true, characterData: true, childList: true });
  return observer;
}

describe('the legacy `levels` prop (unchanged)', () => {
  it('a meter on each track with a level, its bar as a width; a new object moves them', () => {
    const { container, meter, bar, rerenderWith } = mount({ levels: { t_a_kick: 0.5, t_b_lead: 1.4 } as Levels });
    expect(container.querySelectorAll('[data-sas-part="level"]')).toHaveLength(2);
    expect([bar('t_a_kick')!.style.width, bar('t_b_lead')!.style.width]).toEqual(['50%', '100%']);
    expect(bar('t_a_kick')!.style.transform).toBe('');
    expect(meter('t_a_kick')!.style.display).toBe('');
    rerenderWith({ levels: { t_a_kick: 0.254 } as Levels });
    expect(bar('t_a_kick')!.style.width).toBe('25%');
    expect(meter('t_b_lead')).toBeNull();
    rerenderWith({ levels: {} });
    expect(container.querySelectorAll('[data-sas-part="level"]')).toHaveLength(0);
  });
});

describe('`levelsStore` (S-331)', () => {
  it('N level ticks → 0 timeline renders; each change lands in the next frame as the bar’s transform', () => {
    const store = levelsStore();
    const { container, commits, meter, bar } = mount({ levelsStore: store });
    // Every track row has its meter, hidden until it has a level (the same look: no level, no meter).
    expect(container.querySelectorAll('[data-sas-part="level"]')).toHaveLength(TRACKS.length);
    expect(TRACKS.every((id) => meter(id)!.style.display === 'none')).toBe(true);
    // The bars are NOT promoted: a will-change layer per track re-layerizes the gutter every frame (S-331 v2).
    expect(TRACKS.every((id) => bar(id)!.style.willChange === '')).toBe(true);
    const before = commits();

    act(() => store.set({ t_a_kick: 0.5 } as Levels));
    expect(meter('t_a_kick')!.style.display).toBe('none'); // not yet: in the next frame
    act(() => flush());
    expect([meter('t_a_kick')!.style.display, bar('t_a_kick')!.style.transform, bar('t_a_kick')!.style.width]).toEqual(['', 'scaleX(0.5)', '100%']);
    expect(meter('t_a_pad')!.style.display).toBe('none');

    for (let n = 1; n <= 50; n++) {
      act(() => store.set({ t_a_kick: (n % 10) / 10, t_b_lead: n / 50 } as Levels));
      act(() => flush());
    }
    expect([bar('t_a_kick')!.style.transform, bar('t_b_lead')!.style.transform]).toEqual(['scaleX(0)', 'scaleX(1)']);
    act(() => store.set({ t_a_kick: 0.123, t_b_lead: 7 } as Levels));
    act(() => flush());
    expect([bar('t_a_kick')!.style.transform, bar('t_b_lead')!.style.transform]).toEqual(['scaleX(0.12)', 'scaleX(1)']);
    expect(commits()).toBe(before); // not one React render for 52 ticks

    act(() => store.set({})); // stopped: every meter hides
    act(() => flush());
    expect(TRACKS.every((id) => meter(id)!.style.display === 'none')).toBe(true);
    expect(commits()).toBe(before);
  });

  it('coalesces a burst into one frame; a tick writes only the bars that moved, only their transform; never the canvases', () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext');
    const store = levelsStore({ t_a_kick: 0.5, t_b_lead: 0.5 } as Levels);
    const { container, bar } = mount({ levelsStore: store });
    const painted = getContext.mock.calls.length;
    expect(painted).toBeGreaterThan(0); // the mount painted the lanes + ruler

    const observer = observe(container);
    for (let n = 0; n < 5; n++) store.set({ t_a_kick: 0.1 * n, t_b_lead: 0.5 } as Levels);
    expect(frames.size).toBe(1);
    act(() => flush());
    const changes = styleChanges(observer.takeRecords());
    observer.disconnect();
    expect(changes).toEqual([[bar('t_a_kick'), ['transform']]]);
    expect(bar('t_a_kick')!.style.transform).toBe('scaleX(0.4)');
    expect(getContext.mock.calls.length).toBe(painted);
  });

  it('a render for anything else keeps the store’s state; rows that mount later start from it; unmount unsubscribes', () => {
    const store = levelsStore({ t_a_kick: 0.5 } as Levels);
    const { meter, bar, rerenderWith, unmount } = mount({ levelsStore: store, collapsedScenes: ['sc_a' as never] });
    expect(meter('t_a_kick')).toBeNull(); // its scene is collapsed
    expect(meter('t_b_lead')!.style.display).toBe('none');
    // The scene opens: its rows mount already set from the store (no frame needed).
    rerenderWith({ collapsedScenes: [] });
    expect([meter('t_a_kick')!.style.display, bar('t_a_kick')!.style.transform]).toEqual(['', 'scaleX(0.5)']);
    // A re-render for something else (zoom) leaves the meters as the store set them.
    act(() => store.set({ t_a_kick: 0.8, t_b_lead: 0.2 } as Levels));
    act(() => flush());
    rerenderWith({ collapsedScenes: [], zoom: ZOOM * 2 });
    expect([meter('t_a_kick')!.style.display, bar('t_a_kick')!.style.transform, meter('t_b_lead')!.style.display, bar('t_b_lead')!.style.transform]).toEqual([
      '',
      'scaleX(0.8)',
      '',
      'scaleX(0.2)',
    ]);
    expect(store.listeners).toBe(1);
    // A pending frame is cancelled with the subscription.
    store.set({ t_a_kick: 0.1 } as Levels);
    expect(frames.size).toBe(1);
    unmount();
    expect(store.listeners).toBe(0);
    expect(frames.size).toBe(0);
  });

  it('wins over `levels`; dropping it hands the meters back to `levels`', () => {
    const store = levelsStore({ t_a_kick: 0.5 } as Levels);
    const { container, meter, bar, rerenderWith } = mount({ levelsStore: store, levels: { t_a_kick: 0.9 } as Levels });
    expect([bar('t_a_kick')!.style.transform, bar('t_a_kick')!.style.width]).toEqual(['scaleX(0.5)', '100%']);
    rerenderWith({ levelsStore: undefined, levels: { t_a_kick: 0.3 } as Levels });
    expect(container.querySelectorAll('[data-sas-part="level"]')).toHaveLength(1);
    expect([meter('t_a_kick')!.style.display, bar('t_a_kick')!.style.width, bar('t_a_kick')!.style.transform]).toEqual(['', '30%', '']);
    expect(store.listeners).toBe(0);
  });
});

describe('the playhead (S-331)', () => {
  it('each playhead and its readout is its own compositor layer; the meter bars are not', () => {
    const { container, bar } = mount({ playheadStore: positionStore(4), tempo, levelsStore: levelsStore() });
    const layered = [...container.querySelectorAll<HTMLElement>('[data-sas-part="playhead"], [data-sas-part="playhead-readout"]')];
    expect(layered).toHaveLength(3);
    expect(layered.every((el) => el.style.willChange === 'transform')).toBe(true);
    // Only the playheads (which move every frame) are promoted. The meter bars animate scaleX without a layer of
    // their own: with 40 tracks, one promoted layer per bar re-layerized the gutter every frame (S-331 v2).
    const bars = TRACKS.map((id) => bar(id)!);
    expect(bars).toHaveLength(TRACKS.length);
    expect(bars.every((el) => el.style.willChange === '')).toBe(true);
    expect([...container.querySelectorAll<HTMLElement>('[style*="will-change"]')]).toEqual(layered);
  });

  it('a tick writes only a transform — no React render, no canvas paint; the readout’s text only when it reads differently', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
      vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
      const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext');
      const playhead = positionStore(0);
      const { container, commits } = mount({ playheadStore: playhead, tempo, levelsStore: levelsStore() });
      act(() => playhead.set(10)); // playing: the heads and the readout show
      const heads = [...container.querySelectorAll<HTMLElement>('[data-sas-part="playhead"]')];
      const readout = container.querySelector('[data-sas-part="playhead-readout"]') as HTMLElement;
      expect([...heads, readout].map((el) => el.style.display)).toEqual(['block', 'block', 'block']);
      const text = readout.textContent;
      const painted = getContext.mock.calls.length;
      const rendered = commits();

      const observer = observe(container);
      for (let n = 1; n <= 9; n++) act(() => playhead.set(10 + n * 0.01)); // 5.005 … 5.045 s: the readout reads the same
      const changes = styleChanges(observer.takeRecords());
      expect(changes).toHaveLength(9 * 3);
      expect(changes.every(([el, props]) => [...heads, readout].includes(el) && props.length === 1 && props[0] === 'transform')).toBe(true);
      expect(readout.textContent).toBe(text);
      expect(heads[0].style.transform).toBe(`translateX(${(10.09 * ZOOM).toFixed(2)}px)`);

      act(() => playhead.set(11)); // a different time: new text in the readout, nothing else
      const records = observer.takeRecords();
      observer.disconnect();
      const textRecords = records.filter((r) => r.type !== 'attributes');
      expect(textRecords.length).toBeGreaterThan(0);
      expect(textRecords.every((r) => r.target === readout)).toBe(true);
      expect(styleChanges(records.filter((r) => r.type === 'attributes')).every(([, props]) => props.length === 1 && props[0] === 'transform')).toBe(true);
      expect(readout.textContent).not.toBe(text);

      expect(getContext.mock.calls.length).toBe(painted); // the lanes and the ruler were never repainted
      expect(frames.size).toBe(0); // nor scheduled
      expect(commits()).toBe(rendered);
    } finally {
      vi.useRealTimers();
    }
  });
});
