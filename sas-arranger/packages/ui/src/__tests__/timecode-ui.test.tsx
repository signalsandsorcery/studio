/**
 * Time in the editor (S-169, D-073), subtle: each section header reads its
 * start–end ("· 0:00–0:08"); the ruler shows the time under the pointer; a
 * readout follows the playhead while it moves and hides once it stops.
 */
import { act, fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ArrangerTimeline } from '../editor/ArrangerTimeline';
import { formatClock } from '../editor/timecode';
import { CATALOG, seeded } from './fixtures';

const ZOOM = 10;
const tempo = { bpm: 120, sampleRate: 48000 };

describe('section headers', () => {
  it('with a tempo, each reads its start–end (floored, so one ends where the next begins); without, nothing', () => {
    const { container } = render(<ArrangerTimeline doc={seeded()} catalog={CATALOG} zoom={ZOOM} tempo={tempo} />);
    expect([...container.querySelectorAll('[data-sas-part="instance-time"]')].map((el) => el.textContent)).toEqual(['· 0:00–0:08', '· 0:08–0:24', '· 0:24–0:30']);
    expect((container.querySelector('[data-instance-id="arr:i2"]') as HTMLElement).title).toMatch(/^B1 · chorus · 0:08–0:24 · 8 bars/);
    const bare = render(<ArrangerTimeline doc={seeded()} catalog={CATALOG} zoom={ZOOM} />);
    expect(bare.container.querySelector('[data-sas-part="instance-time"]')).toBeNull();
    expect(formatClock(59.96, { floor: true })).toBe('0:59');
  });
});

describe('the ruler', () => {
  it('the time under the pointer: bar.beat · m:ss.s; gone when the pointer leaves', () => {
    const { container } = render(<ArrangerTimeline doc={seeded()} catalog={CATALOG} zoom={ZOOM} tempo={tempo} />);
    const ruler = container.querySelector('[data-sas-part="ruler"]') as HTMLElement;
    const readout = container.querySelector('[data-sas-part="ruler-readout"]') as HTMLElement;
    fireEvent.pointerMove(ruler, { clientX: 50 * ZOOM, clientY: 4 });
    expect([readout.style.display, readout.textContent]).toEqual(['block', '13.3 · 0:25.0']);
    fireEvent.pointerLeave(ruler);
    expect(readout.style.display).toBe('none');
  });

  it('beside the playhead while it moves; hidden once it stops', () => {
    vi.useFakeTimers();
    try {
      let beat = 0;
      const listeners = new Set<(b: number) => void>();
      const store = { get: () => beat, subscribe: (fn: (b: number) => void) => (listeners.add(fn), () => listeners.delete(fn)) };
      const { container } = render(<ArrangerTimeline doc={seeded()} catalog={CATALOG} zoom={ZOOM} tempo={tempo} playheadStore={store} />);
      const readout = container.querySelector('[data-sas-part="playhead-readout"]') as HTMLElement;
      expect(readout.style.display).toBe('none'); // not playing yet
      act(() => {
        beat = 50;
        for (const fn of listeners) fn(beat);
      });
      expect([readout.style.display, readout.textContent, readout.style.transform]).toEqual(['block', '13.3 · 0:25.0', 'translateX(504px)']);
      act(() => {
        vi.advanceTimersByTime(700);
      });
      expect(readout.style.display).toBe('none');
    } finally {
      vi.useRealTimers();
    }
  });
});
