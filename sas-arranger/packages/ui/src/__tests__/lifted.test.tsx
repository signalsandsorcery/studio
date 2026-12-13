/** The read-only surfaces lifted from the web (ArrangementGrid, Waveform): CSS-free hooks and behaviour. */
import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { computeBlockSpans, type ArrangementContract } from '@signalsandsorcery/arranger-contract';

import { ArrangementGrid } from '../grid/ArrangementGrid';
import { Waveform, zonePixelRanges } from '../waveform/Waveform';
import { readFixture } from './fixtures';

function store(initial = 0) {
  const listeners = new Set<(v: number) => void>();
  return {
    get: () => initial,
    subscribe: vi.fn((fn: (v: number) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    }),
    listeners,
  };
}

describe('ArrangementGrid', () => {
  const contract = readFixture<ArrangementContract>('loop-cycle/contract.json');

  it("renders the host's class hooks, the scene legend, and collapses", () => {
    const positions = store();
    const { container, getByText } = render(
      <ArrangementGrid
        contract={contract}
        positionStore={positions}
        durationSec={96}
        classNames={{ root: 'arrangement-grid', toggle: 'grid-toggle', canvasWrap: 'grid-canvas-wrap', overlay: 'grid-overlay', legend: 'grid-legend' }}
      />
    );
    expect(container.querySelector('.arrangement-grid .grid-canvas-wrap canvas.grid-overlay')).not.toBeNull();
    expect(container.querySelector('.grid-legend')?.textContent).toMatch(/^A=groove B=lift · amber = fill/);
    fireEvent.click(getByText(/layer grid/));
    expect(container.querySelector('.grid-canvas-wrap')).toBeNull();
    expect(container.querySelector('.grid-toggle')?.getAttribute('aria-expanded')).toBe('false');
    expect(positions.subscribe).toHaveBeenCalled();
  });

  it('can start collapsed, and renders nothing without a contract', () => {
    const { container } = render(<ArrangementGrid contract={contract} positionStore={store()} durationSec={96} defaultCollapsed />);
    expect(container.querySelector('[data-sas-part="grid-canvas"]')).toBeNull();
    const empty = render(<ArrangementGrid contract={undefined} positionStore={store()} durationSec={0} />);
    expect(empty.container.firstChild).toBeNull();
  });
});

describe('Waveform', () => {
  const contract = readFixture<ArrangementContract>('loop-cycle/contract.json');
  const spans = computeBlockSpans(contract);

  it("renders the host's class hooks; a click aims and seeks", () => {
    const onSeek = vi.fn();
    const onAim = vi.fn();
    const { container } = render(
      <Waveform
        peaks={null}
        spans={spans}
        durationSec={96}
        positionStore={store()}
        onSeek={onSeek}
        onAim={onAim}
        classNames={{ root: 'waveform', bright: 'waveform-bright', hover: 'waveform-hover', playhead: 'waveform-playhead' }}
      />
    );
    expect(container.querySelector('.waveform > canvas.waveform-bright')).not.toBeNull();
    expect(container.querySelector('.waveform > .waveform-playhead')).not.toBeNull();
    fireEvent.click(container.querySelector('.waveform > canvas') as HTMLElement, { clientX: 0 });
    expect(onAim).toHaveBeenCalledWith(0);
    expect(onSeek).toHaveBeenCalledWith(0);
  });

  it('previews the aim window on mouse hover with the kind appended to the hook', () => {
    const aimWindowAt = vi.fn(() => ({ startSec: 0, endSec: 16, kind: 'seam' as const, label: 'A2→B1' }));
    const { container } = render(
      <Waveform peaks={null} spans={spans} durationSec={96} positionStore={store()} onSeek={() => undefined} aimWindowAt={aimWindowAt} classNames={{ root: 'waveform', hover: 'waveform-hover' }} />
    );
    fireEvent.pointerMove(container.querySelector('.waveform > canvas') as HTMLElement, { clientX: 0, pointerType: 'mouse' });
    const hover = container.querySelector('[data-sas-kind]') as HTMLElement;
    expect([hover.className, hover.style.display, hover.textContent]).toEqual(['waveform-hover seam', 'block', '⇄ A2→B1']);
  });

  it('widens degenerate zones so a hard cut stays clickable', () => {
    const [cut] = zonePixelRanges([{ startSec: 10, endSec: 10, label: 'cut', active: false }], 100, 1000);
    expect([cut.x0, cut.x1]).toEqual([97, 103]);
  });
});
