/**
 * ArrangementGrid — the arrangement as a read-only labeled grid, one row per
 * layer, aligned with the waveform's timeline: the visual half of the
 * verbal-edit loop (the user READS the grid, then TALKS). The component lives
 * in the shared editor package (@signalsandsorcery/arranger-ui, S-073); this
 * wrapper keeps the web's class hooks (styles.css), its rhythm row labels and
 * the phone default (collapsed under the 700px breakpoint in styles.css).
 */
import { memo } from 'react';
import type { ArrangementContract, StemRef } from '@signalsandsorcery/arranger-contract';
import { ArrangementGrid as SharedArrangementGrid } from '@signalsandsorcery/arranger-ui';

import { rhythmRowLabel } from '../lib/rhythmBadge';
import type { PlaybackPositionStore } from '../lib/playbackPosition';

const CLASS_NAMES = {
  root: 'arrangement-grid',
  toggle: 'grid-toggle',
  canvasWrap: 'grid-canvas-wrap',
  overlay: 'grid-overlay',
  legend: 'grid-legend',
};

const rowLabel = (ref: string, entry: StemRef): string => rhythmRowLabel(entry.name ?? entry.role ?? ref, entry.rhythm);

const phone = (): boolean => typeof window !== 'undefined' && window.matchMedia('(max-width: 700px)').matches;

interface GridProps {
  contract: ArrangementContract | undefined;
  positionStore: PlaybackPositionStore;
  durationSec: number;
}

export const ArrangementGrid = memo(function ArrangementGrid({ contract, positionStore, durationSec }: GridProps): JSX.Element | null {
  return (
    <SharedArrangementGrid
      contract={contract}
      positionStore={positionStore}
      durationSec={durationSec}
      rowLabel={rowLabel}
      defaultCollapsed={phone()}
      classNames={CLASS_NAMES}
    />
  );
});
