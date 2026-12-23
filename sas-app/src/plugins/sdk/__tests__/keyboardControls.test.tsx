/**
 * @jest-environment jsdom
 */
jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

import React, { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { ConfirmDialog } from '../../../../../sas-plugin-sdk/src/components/ConfirmDialog';
import { PanelMasterStrip } from '../../../../../sas-plugin-sdk/src/components/PanelMasterStrip';
import { useTrackReorder } from '../../../../../sas-plugin-sdk/src/hooks/useTrackReorder';

const nothing = (): void => undefined;

describe('a dialog and the keyboard', () => {
  let redraw: () => void;
  const Page = ({ start = true }: { start?: boolean }): React.ReactElement => {
    const [open, setOpen] = useState(!start);
    const [, setCount] = useState(0);
    redraw = () => setCount((n) => n + 1);
    return (
      <>
        <button onClick={() => setOpen(true)}>Ask</button>
        <ConfirmDialog open={open} title="Sure?" message="" onConfirm={nothing} onCancel={() => setOpen(false)} />
      </>
    );
  };

  it('gives the focus back when it closes', () => {
    render(<Page />);
    const ask = screen.getByText('Ask');
    ask.focus();
    fireEvent.click(ask);
    expect(document.activeElement).toBe(screen.getByText('Cancel'));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(document.activeElement).toBe(ask);
  });

  it('leaves the focus where the user put it when the page behind it is drawn again', () => {
    render(<Page />);
    fireEvent.click(screen.getByText('Ask'));
    screen.getByText('Delete').focus();
    act(() => redraw());
    expect(document.activeElement).toBe(screen.getByText('Delete'));
  });
});

it('Shift and an arrow key move an effect of the panel, and stop at the ends', () => {
  const moved = jest.fn();
  const fx = ['EQ', 'Reverb'].map((name, index) => ({ index, pluginId: name, name, enabled: true }));
  render(
    <PanelMasterStrip
      bus={{ engaged: true, volume: 0, muted: false, soloed: false, fx }}
      availableFx={[]}
      fxLoading={false}
      fxPickerOpen={false}
      onToggleFxPicker={nothing}
      onRefreshFx={nothing}
      onVolumeChange={nothing}
      onMuteToggle={nothing}
      onSoloToggle={nothing}
      onAddFx={nothing}
      onRemoveFx={nothing}
      onToggleFxEnabled={nothing}
      onMoveFx={moved}
    />,
  );
  const first = screen.getByRole('button', { name: 'EQ on' });
  fireEvent.keyDown(first, { key: 'ArrowRight' });
  fireEvent.keyDown(first, { key: 'ArrowLeft', shiftKey: true });
  expect(moved).not.toHaveBeenCalled();
  fireEvent.keyDown(first, { key: 'ArrowRight', shiftKey: true });
  expect(moved).toHaveBeenCalledWith(0, 1);
});

it('a list loaded while a move is being saved ends in the saved order, with what else it brought', async () => {
  let saved = nothing;
  let load: (items: string[]) => void = nothing;
  const reorderTracks = (): Promise<void> => new Promise((resolve) => { saved = resolve; });
  const List = (): React.ReactElement => {
    const [items, setItems] = useState(['a', 'b']);
    load = setItems;
    const { dragPropsFor } = useTrackReorder({ host: { reorderTracks }, items, setItems, getId: (id) => id });
    return <>{items.map((id, i) => <div key={id} data-testid="row" tabIndex={0} {...dragPropsFor(i).handleProps}>{id}</div>)}</>;
  };
  render(<List />);
  fireEvent.keyDown(screen.getByText('a'), { key: 'ArrowDown' });
  act(() => load(['a', 'b', 'new']));
  await act(async () => saved());
  expect(screen.getAllByTestId('row').map((row) => row.textContent)).toEqual(['b', 'a', 'new']);
});

it('the up and down arrow keys move a row, save the order and put it back when that fails', async () => {
  let refuse = false;
  const reorderTracks = jest.fn(async () => { if (refuse) throw new Error('full'); });
  const List = (): React.ReactElement => {
    const [items, setItems] = useState(['a', 'b', 'c']);
    const { dragPropsFor } = useTrackReorder({ host: { reorderTracks }, items, setItems, getId: (id) => id });
    return <>{items.map((id, i) => <div key={id} data-testid="row" tabIndex={0} {...dragPropsFor(i).handleProps}>{id}</div>)}</>;
  };
  render(<List />);
  const order = (): (string | null)[] => screen.getAllByTestId('row').map((row) => row.textContent);
  const press = (row: string, key: string): Promise<void> => act(async () => { fireEvent.keyDown(screen.getByText(row), { key }); });
  await press('a', 'ArrowUp');
  expect(reorderTracks).not.toHaveBeenCalled();
  screen.getByText('a').focus();
  await press('a', 'ArrowDown');
  await press('a', 'ArrowDown');
  expect(document.activeElement).toBe(screen.getByText('a'));
  expect(order()).toEqual(['b', 'c', 'a']);
  expect(reorderTracks).toHaveBeenLastCalledWith(['b', 'c', 'a']);
  refuse = true;
  await press('a', 'ArrowUp');
  expect(order()).toEqual(['b', 'c', 'a']);
});
