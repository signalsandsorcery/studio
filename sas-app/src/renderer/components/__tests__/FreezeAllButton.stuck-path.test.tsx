/**
 * @jest-environment jsdom
 *
 * S-158 (Steve: "I can never unfreeze, because it will always attempt to freeze the one remaining
 * unfrozen track"). The exact path, wired like LoopWorkstation: Freeze ALL → the one live track
 * refuses (a SILENT render) → result {done: 0, failed: 1} → the button now SAYS "Unfreeze all
 * (1 track can't freeze)" on its face BEFORE the next click, keeps saying it through the count
 * refresh and freeze-changed pushes that follow a batch, and the next click unfreezes every scene.
 */
import React, { useState } from 'react';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { describe, it, expect, jest, beforeEach } from '@jest/globals';

import { FreezeAllButton } from '../FreezeAllButton';
import { runFreezeAllBatch, type FreezeSceneIpcResult } from '../../utils/freeze-all-batch';
import { ALL_SCENES, offersUnfreezeAll, resetFreezeToggleForTests, type FreezeCounts, type FreezeDirection } from '../../utils/freeze-toggle';

const SCENES = [
  { id: 'intro', name: 'intro' },
  { id: 'fminor', name: 'f minor' },
  { id: 'drop', name: 'drop' },
];
const SILENT = 'pad-1787430261579-v1: Freeze render came out SILENT (peak -100 dBFS) for a track with MIDI notes — refusing to install it.';

type FreezeSceneFn = (sceneId: string, unfreeze: boolean) => Promise<FreezeSceneIpcResult>;

/** LoopWorkstation's wiring in miniature: totals derived from the scene counts, the batch, then a refresh. */
function Harness({ freezeScene, initial }: { freezeScene: FreezeSceneFn; initial: Record<string, FreezeCounts> }): React.ReactElement {
  const [states, setStates] = useState<Record<string, FreezeCounts>>(initial);
  const [freezingAll, setFreezingAll] = useState(false);
  const [freezingSceneId, setFreezingSceneId] = useState<string | null>(null);
  const totals = Object.values(states).reduce(
    (acc: FreezeCounts, a: FreezeCounts) => ({ frozen: acc.frozen + a.frozen, freezable: acc.freezable + a.freezable }),
    { frozen: 0, freezable: 0 }
  );
  const run = async (direction: FreezeDirection): Promise<void> => {
    try {
      const outcome = await runFreezeAllBatch({
        scenes: SCENES,
        states,
        totals,
        direction,
        freezeScene,
        onStart: () => setFreezingAll(true),
        onScene: (id: string) => setFreezingSceneId(id),
      });
      if (outcome && outcome.failures.length > 0) {
        offers.push(offersUnfreezeAll(ALL_SCENES, outcome.frozenAfter));
      }
    } finally {
      setFreezingSceneId(null);
      setFreezingAll(false);
      // The count refresh after every batch (a NEW object, same numbers) — must not clear "stuck".
      setStates((s: Record<string, FreezeCounts>) => ({ ...s }));
    }
  };
  return (
    <>
      <FreezeAllButton totals={totals} freezingAll={freezingAll} busyElsewhere={freezingSceneId !== null} onToggle={(d: FreezeDirection) => void run(d)} />
      {/* A freeze:track-changed push re-reads the counts too. */}
      <button data-testid="push" onClick={() => setStates((s: Record<string, FreezeCounts>) => ({ ...s }))} />
    </>
  );
}

let offers: boolean[] = [];
beforeEach(() => {
  resetFreezeToggleForTests();
  offers = [];
});

describe('S-158: Freeze ALL with a track that cannot freeze', () => {
  it('{done: 0, failed: 1} → the button reads "Unfreeze all (1 track can\'t freeze)" and the next click unfreezes every scene', async () => {
    const calls: Array<[string, boolean]> = [];
    const freezeScene = jest.fn(async (sceneId: string, unfreeze: boolean): Promise<FreezeSceneIpcResult> => {
      calls.push([sceneId, unfreeze]);
      if (!unfreeze) return { success: false, done: [], failed: [SILENT] };
      return { success: true, done: ['t'] };
    });
    render(<Harness freezeScene={freezeScene} initial={{ intro: { frozen: 4, freezable: 4 }, fminor: { frozen: 3, freezable: 4 }, drop: { frozen: 5, freezable: 5 } }} />);

    const btn = screen.getByTestId('freeze-all-btn');
    expect(screen.queryByTestId('freeze-all-stuck')).toBeNull();
    expect(btn.title).toContain('Freeze the remaining tracks');

    // 12/13: the click freezes the rest — only "f minor" has a live track.
    await act(async () => {
      fireEvent.click(btn);
    });
    await waitFor(() => expect((screen.getByTestId('freeze-all-btn') as HTMLButtonElement).disabled).toBe(false));
    expect(calls).toEqual([['fminor', false]]);

    // BEFORE the next click the face says what it will do.
    expect(screen.getByTestId('freeze-all-stuck').textContent).toBe("Unfreeze all (1 track can't freeze)");
    expect(screen.getByTestId('freeze-all-btn').getAttribute('aria-label')).toBe("Unfreeze all (1 track can't freeze)");
    expect(screen.getByTestId('freeze-all-btn').title).toContain("Unfreeze all (1 track can't freeze)");
    expect(offers).toEqual([true]); // the partial toast offers "Unfreeze all"

    // A freeze-changed push re-reads the counts: still stuck.
    fireEvent.click(screen.getByTestId('push'));
    expect(screen.getByTestId('freeze-all-stuck').textContent).toBe("Unfreeze all (1 track can't freeze)");

    // The next click unfreezes ALL — every scene with something frozen; never the freeze again.
    calls.length = 0;
    await act(async () => {
      fireEvent.click(screen.getByTestId('freeze-all-btn'));
    });
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls).toEqual([
      ['intro', true],
      ['fminor', true],
      ['drop', true],
    ]);
  });

  it('a pass that froze some tracks but refused one is stuck too (the live tracks left are the refusers)', async () => {
    const freezeScene = jest.fn(async (sceneId: string): Promise<FreezeSceneIpcResult> =>
      sceneId === 'fminor' ? { success: false, done: ['pad A'], failed: [SILENT] } : { success: true, done: ['x'] }
    );
    render(<Harness freezeScene={freezeScene} initial={{ intro: { frozen: 3, freezable: 4 }, fminor: { frozen: 2, freezable: 4 } }} />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('freeze-all-btn'));
    });
    await waitFor(() => expect(screen.queryByTestId('freeze-all-stuck')).not.toBeNull());
    expect(screen.getByTestId('freeze-all-stuck').textContent).toBe("Unfreeze all (1 track can't freeze)");
  });

  it('a clean freeze pass is never stuck: no label, and m/m reads as a plain unfreeze', async () => {
    const freezeScene = jest.fn(async (): Promise<FreezeSceneIpcResult> => ({ success: true, done: ['x'] }));
    render(<Harness freezeScene={freezeScene} initial={{ intro: { frozen: 3, freezable: 4 } }} />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('freeze-all-btn'));
    });
    await waitFor(() => expect((screen.getByTestId('freeze-all-btn') as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByTestId('freeze-all-stuck')).toBeNull();
  });
});
