/**
 * The workstation's two rows (S-095, D-047): the composer and the arranger
 * each fold to a strip (name + show toggle) with the other filling the rest;
 * folded content stays MOUNTED (hidden by CSS: panels, engine subscriptions
 * and editor state survive); the hide / show toggles and their tooltips;
 * ⌘⌥↑ / ⌘⌥↓; Arrange (applyMode) reopens a folded arranger.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import React, { useEffect } from 'react';

import { useDeckColumnResize } from '../../hooks/useDeckColumnResize';
import { DeckRows } from '../DeckRows';

const mounts = { composer: 0, arranger: 0 };
const unmounts = { composer: 0, arranger: 0 };

function Panel({ name, toggle }: { name: 'composer' | 'arranger'; toggle: React.ReactNode }): React.ReactElement {
  useEffect(() => {
    mounts[name] += 1;
    return (): void => {
      unmounts[name] += 1;
    };
  }, [name]);
  return (
    <div data-testid={`panel-${name}`}>
      {name} {toggle}
    </div>
  );
}

let api: ReturnType<typeof useDeckColumnResize>;
function Harness(): React.ReactElement {
  const layout = useDeckColumnResize({ initialCollapsed: null });
  api = layout;
  return <DeckRows layout={layout} top={(t) => <Panel name="composer" toggle={t} />} bottom={(t) => <Panel name="arranger" toggle={t} />} />;
}

const row = (id: 'composition' | 'arrangement'): HTMLElement => screen.getByTestId(`workstation-row-${id}`);
const content = (id: 'composition' | 'arrangement'): HTMLElement => screen.getByTestId(`workstation-row-${id}-content`);

beforeEach(() => {
  mounts.composer = mounts.arranger = 0;
  unmounts.composer = unmounts.arranger = 0;
});

describe('DeckRows', () => {
  it('each open row carries its hide toggle ("Hide composer" / "Hide arranger")', () => {
    render(<Harness />);
    expect(screen.getByTestId('deck-collapse-composer').getAttribute('title')).toMatch(/^Hide composer/);
    expect(screen.getByTestId('deck-collapse-arranger').getAttribute('title')).toMatch(/^Hide arranger/);
    expect(row('composition').dataset.collapsed).toBe('false');
    expect(row('composition').style.height).toBe('80%');
  });

  it('hiding the composer folds it to a strip; the arranger fills the rest; the composer stays MOUNTED', () => {
    render(<Harness />);
    fireEvent.click(screen.getByTestId('deck-collapse-composer'));
    expect(row('composition').dataset.collapsed).toBe('true');
    expect(row('composition').style.height).toBe('30px');
    expect(row('arrangement').style.flex).toBe('1 1 0%');
    const strip = screen.getByTestId('deck-collapsed-composer');
    expect(strip.textContent).toContain('Composer');
    expect(content('composition').style.display).toBe('none');
    // Still mounted: hidden by CSS, never unmounted.
    expect(screen.getByTestId('panel-composer')).toBeTruthy();
    expect(unmounts.composer).toBe(0);
    expect(mounts.composer).toBe(1);

    // The strip's toggle ("Show composer") reopens it — the same instance, no remount.
    const show = strip.querySelector('[data-testid="deck-collapse-composer"]') as HTMLElement;
    expect(show.getAttribute('title')).toMatch(/^Show composer/);
    fireEvent.click(show);
    expect(row('composition').dataset.collapsed).toBe('false');
    expect(content('composition').style.display).toBe('');
    expect(mounts.composer).toBe(1);
    expect(unmounts.composer).toBe(0);
  });

  it('clicking a folded strip shows its row; folding the other row reopens the first (one at a time)', () => {
    render(<Harness />);
    fireEvent.click(screen.getByTestId('deck-collapse-arranger'));
    expect(row('arrangement').dataset.collapsed).toBe('true');
    fireEvent.click(screen.getByTestId('deck-collapse-composer'));
    expect(row('composition').dataset.collapsed).toBe('true');
    expect(row('arrangement').dataset.collapsed).toBe('false');
    fireEvent.click(screen.getByTestId('deck-collapsed-composer'));
    expect(row('composition').dataset.collapsed).toBe('false');
    expect(mounts).toEqual({ composer: 1, arranger: 1 });
  });

  it('on a phone on its side one row opens and the other folds: there is no height for two', () => {
    const own = window.matchMedia;
    window.matchMedia = ((query: string) => ({ matches: query.includes('max-height') })) as unknown as typeof window.matchMedia;
    try {
      render(<Harness />);
      const opened = (): string => `${row('composition').dataset.collapsed} ${row('arrangement').dataset.collapsed}`;
      act(() => api.toggleCollapse('bottom'));
      expect(opened()).toBe('false true');
      fireEvent.click(screen.getByTestId('deck-collapsed-arranger'));
      expect(opened()).toBe('true false');
      fireEvent.click(screen.getByTestId('deck-collapsed-composer'));
      expect(opened()).toBe('false true');
      act(() => api.applyMode(true));
      expect(opened()).toBe('true false');
    } finally {
      window.matchMedia = own;
    }
  });

  it('⌘⌥↑ / ⌘⌥↓ move the divider a step; plain arrows do nothing', () => {
    render(<Harness />);
    fireEvent.keyDown(window, { key: 'ArrowUp' });
    expect(row('composition').dataset.collapsed).toBe('false');
    fireEvent.keyDown(window, { key: 'ArrowUp', metaKey: true, altKey: true });
    expect(row('composition').dataset.collapsed).toBe('true');
    fireEvent.keyDown(window, { key: 'ArrowDown', metaKey: true, altKey: true });
    expect(row('composition').dataset.collapsed).toBe('false');
    fireEvent.keyDown(window, { key: 'ArrowDown', ctrlKey: true, altKey: true });
    expect(row('arrangement').dataset.collapsed).toBe('true');
  });

  it('Arrange (applyMode) reopens a folded arranger; leaving arrange keeps a fold', () => {
    render(<Harness />);
    fireEvent.click(screen.getByTestId('deck-collapse-arranger'));
    act(() => api.applyMode(true));
    expect(row('arrangement').dataset.collapsed).toBe('false');
    expect(row('arrangement').style.height).toBe('60%');
    fireEvent.click(screen.getByTestId('deck-collapse-arranger'));
    act(() => api.applyMode(false));
    expect(row('arrangement').dataset.collapsed).toBe('true');
    expect(mounts.arranger).toBe(1);
  });
});
