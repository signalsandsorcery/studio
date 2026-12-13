/**
 * Per-bar "which layers are audible" sets for the playing-layer highlight.
 *
 * Mirrors the ArrangementGrid painter's lane semantics exactly: section
 * lanes play bars [enter_bar, exit_bar) (exit EXCLUSIVE; absent = to the
 * block end), fade wedges count as audible; blend lanes (hold / out / in)
 * are all audible for the whole blend. Pure function of the contract so the
 * overlay canvas does O(rows) work per animation frame.
 */
import type { ArrangementContract } from '@signalsandsorcery/arranger-contract';
import { qnPerBar } from '@signalsandsorcery/arranger-contract';

export interface ActiveBars {
  /** Absolute quarter-note position where each bar starts (timeline order). */
  barStartQn: number[];
  /** Quarter-notes per bar, per bar (time signature can vary per block). */
  barQn: number[];
  /** stem_refs audible in each bar. */
  barActiveRefs: Array<ReadonlySet<string>>;
  totalQn: number;
}

export function buildActiveBars(contract: ArrangementContract): ActiveBars {
  const barStartQn: number[] = [];
  const barQn: number[] = [];
  const barActiveRefs: Array<ReadonlySet<string>> = [];
  let cursorQn = 0;
  for (const block of contract.blocks) {
    const qpb = qnPerBar(block.time_signature);
    for (let bar = 1; bar <= block.length_bars; bar++) {
      const active = new Set<string>();
      if (block.kind === 'section') {
        for (const lane of block.lanes) {
          const enter = lane.enter_bar ?? 1;
          // EXCLUSIVE; absent / null / 0 = to the block's end (as the compiler reads it).
          const exit = lane.exit_bar;
          if (bar >= enter && (!exit || bar < exit)) {
            active.add(lane.stem_ref);
          }
        }
      } else {
        for (const lane of block.lanes) active.add(lane.stem_ref);
      }
      barStartQn.push(cursorQn);
      barQn.push(qpb);
      barActiveRefs.push(active);
      cursorQn += qpb;
    }
  }
  return { barStartQn, barQn, barActiveRefs, totalQn: cursorQn };
}

/** Bar index at an absolute quarter-note position (clamped; -1 when empty). */
export function barIndexAtQn(bars: ActiveBars, qn: number): number {
  const n = bars.barStartQn.length;
  if (n === 0) return -1;
  if (qn <= 0) return 0;
  if (qn >= bars.totalQn) return n - 1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (bars.barStartQn[mid] <= qn) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
