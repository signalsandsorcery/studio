/**
 * @jest-environment jsdom
 *
 * S-419 (D-223): the two workstation rows name their transport context (`data-transport-context`: the composer row
 * is 'scene', the arranger row 'arrangement'), the row the user last clicked becomes the one Space plays/stops, and
 * the active row is marked (`data-transport-active`, a faint accent line). The shortcuts list names both Space keys.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';

import { installTransportContextTracking, transportContext } from '../../commands/transport-context';
import { useDeckColumnResize } from '../../hooks/useDeckColumnResize';
import { DeckRows } from '../DeckRows';
import KeyboardShortcuts, { TRANSPORT_KEY_ROWS } from '../KeyboardShortcuts';

function Harness(): React.ReactElement {
  const layout = useDeckColumnResize({ initialCollapsed: null });
  return (
    <DeckRows
      layout={layout}
      top={() => <button data-testid="scene-card-verse">Verse</button>}
      bottom={() => <div data-testid="arrangement-pane" tabIndex={-1} />}
    />
  );
}

const row = (id: 'composition' | 'arrangement'): HTMLElement => screen.getByTestId(`workstation-row-${id}`);

let uninstall: () => void = () => undefined;
beforeEach(() => {
  transportContext().set('scene');
  uninstall = installTransportContextTracking();
});
afterEach(() => uninstall());

describe('DeckRows: the transport context of each row (S-419)', () => {
  it("names each row's context; the scene row is active on load", () => {
    render(<Harness />);
    expect(row('composition').getAttribute('data-transport-context')).toBe('scene');
    expect(row('arrangement').getAttribute('data-transport-context')).toBe('arrangement');
    expect(row('composition').getAttribute('data-transport-active')).toBe('true');
    expect(row('arrangement').getAttribute('data-transport-active')).toBe('false');
  });

  it('a click in a row makes it the active one, and the mark follows', () => {
    render(<Harness />);
    act(() => {
      fireEvent.pointerDown(screen.getByTestId('arrangement-pane'));
    });
    expect(transportContext().get()).toBe('arrangement');
    expect(row('arrangement').getAttribute('data-transport-active')).toBe('true');
    expect(row('arrangement').className).toContain('shadow-[inset_2px_0_0_0_rgba(106,242,197,0.35)]');
    expect(row('composition').getAttribute('data-transport-active')).toBe('false');
    act(() => {
      fireEvent.pointerDown(screen.getByTestId('scene-card-verse'));
    });
    expect(row('composition').getAttribute('data-transport-active')).toBe('true');
  });
});

describe('KeyboardShortcuts lists the transport key (S-419)', () => {
  it('Space and Space Space, in a dialog (so an open list takes Space away)', () => {
    render(<KeyboardShortcuts />);
    act(() => {
      window.dispatchEvent(new CustomEvent('showShortcuts'));
    });
    const dialog = screen.getByTestId('keyboard-shortcuts');
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(TRANSPORT_KEY_ROWS).toEqual([
      { keys: 'Space', description: 'Play/stop the active row' },
      { keys: 'Space Space', description: 'Play/stop the selected scene' },
    ]);
    const rows = screen.getAllByTestId('shortcut-transport-row').map((el) => el.textContent);
    expect(rows).toEqual(['Play/stop the active rowSpace', 'Play/stop the selected sceneSpace Space']);
  });
});
