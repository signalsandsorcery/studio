/**
 * Unit coverage for the SDK's drag-to-reorder primitives — the pure `moveItem`
 * helper and the `useTrackReorder` hook — that power row reordering in the
 * drum / instrument / synth panels. sas-app consumes the built SDK via the
 * @signalsandsorcery/plugin-sdk file: dep, so this exercises the shipped dist
 * exactly as the panels do.
 */
import { renderHook, act } from '@testing-library/react';
import { useState } from 'react';
import { moveItem, useTrackReorder } from '@signalsandsorcery/plugin-sdk';

describe('moveItem', () => {
  it('moves an item down to a later index', () => {
    expect(moveItem(['a', 'b', 'c', 'd'], 0, 2)).toEqual(['b', 'c', 'a', 'd']);
  });

  it('moves an item up to an earlier index', () => {
    expect(moveItem(['a', 'b', 'c', 'd'], 3, 1)).toEqual(['a', 'd', 'b', 'c']);
  });

  it('reaches both the top and the bottom', () => {
    expect(moveItem(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
    expect(moveItem(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
  });

  it('returns a fresh, unchanged copy for no-op or out-of-range moves', () => {
    const arr = ['a', 'b', 'c'];
    expect(moveItem(arr, 1, 1)).toEqual(['a', 'b', 'c']);
    expect(moveItem(arr, -1, 2)).toEqual(['a', 'b', 'c']);
    expect(moveItem(arr, 0, 9)).toEqual(['a', 'b', 'c']);
    expect(moveItem(arr, 1, 1)).not.toBe(arr); // never mutates the input
  });
});

describe('useTrackReorder', () => {
  type Track = { handle: { id: string; dbId: string } };
  const mk = (id: string): Track => ({ handle: { id, dbId: `db-${id}` } });

  // A minimal synthetic HTML5 drag event.
  const dragEvent = () =>
    ({
      preventDefault: jest.fn(),
      dataTransfer: { setData: jest.fn(), effectAllowed: '', dropEffect: '' },
    }) as unknown as React.DragEvent<HTMLElement>;

  // Drive the hook against real list state so the optimistic update is observable.
  function setup(opts?: {
    reorderImpl?: (ids: readonly string[]) => Promise<void>;
    onError?: (e: unknown) => void;
  }) {
    const reorderTracks = jest.fn(opts?.reorderImpl ?? (async () => {}));
    const host = { reorderTracks } as { reorderTracks: (ids: readonly string[]) => Promise<void> };
    const { result } = renderHook(() => {
      const [items, setItems] = useState<Track[]>([mk('1'), mk('2'), mk('3')]);
      const reorder = useTrackReorder<Track>({
        host,
        items,
        setItems,
        getId: (t) => t.handle.dbId,
        onError: opts?.onError,
      });
      return { items, reorder };
    });
    return { result, reorderTracks };
  }

  // Simulate dragging the row at `from` and dropping it on the row at `to`.
  async function dragDrop(
    result: { current: { reorder: ReturnType<typeof useTrackReorder<Track>> } },
    from: number,
    to: number,
  ) {
    act(() => {
      result.current.reorder.dragPropsFor(from).handleProps.onDragStart(dragEvent());
    });
    await act(async () => {
      result.current.reorder.dragPropsFor(to).rowProps.onDrop(dragEvent());
      await Promise.resolve(); // flush the fire-and-forget persist/revert
    });
  }

  it('optimistically reorders the list and persists stable dbIds on drop', async () => {
    const { result, reorderTracks } = setup();

    await dragDrop(result, 0, 2);

    expect(result.current.items.map((t) => t.handle.id)).toEqual(['2', '3', '1']);
    expect(reorderTracks).toHaveBeenCalledWith(['db-2', 'db-3', 'db-1']);
  });

  it('reverts the optimistic order when persistence fails', async () => {
    const onError = jest.fn();
    const { result } = setup({
      reorderImpl: async () => {
        throw new Error('boom');
      },
      onError,
    });

    await dragDrop(result, 0, 2);

    // Rolled back to the original order; the error is surfaced to the panel.
    expect(result.current.items.map((t) => t.handle.id)).toEqual(['1', '2', '3']);
    expect(onError).toHaveBeenCalled();
  });

  it('treats a drop on the same row as a no-op (no persist)', async () => {
    const { result, reorderTracks } = setup();

    await dragDrop(result, 1, 1);

    expect(result.current.items.map((t) => t.handle.id)).toEqual(['1', '2', '3']);
    expect(reorderTracks).not.toHaveBeenCalled();
  });
});
