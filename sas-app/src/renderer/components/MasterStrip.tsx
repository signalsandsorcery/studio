/**
 * MasterStrip — the always-visible half of the master monitor surface.
 *
 * Lives on the RIGHT side of the transport bar. The play button there is
 * absolutely positioned (`left-1/2 -translate-x-1/2`), so adding this as an
 * `ml-auto` group does not move it.
 *
 * Meter is PRE-chain: it reports the level of your mix, not of the corrected
 * monitoring path. A meter that moved when you switched headphone profiles
 * would be actively misleading.
 *
 * S-296: the meter draws from a live `levelSource` with no React render per reading (MasterLevelMeters);
 * this strip renders only when its own props change.
 */

import React, { useMemo } from 'react';

import { MASTER_MONITOR_LEVEL_FLOOR_DB, type MasterMonitorLevels } from '../../shared/types/master-monitor.types';
import { staticMasterLevels, type MasterLevelsSource } from '../hooks/master-levels-store';
import { MasterLevelMeters } from './MasterLevelMeters';

export interface MasterStripProps {
  /** The live meter source (useMasterMonitor's `levelSource`). Wins over `levels`. */
  levelSource?: MasterLevelsSource;
  /** A fixed reading, when there is no live source (tests, previews). */
  levels?: MasterMonitorLevels;
  /** Number of loaded slots — shown as a badge on the toggle. */
  fxCount: number;
  drawerOpen: boolean;
  onToggleDrawer: (open: boolean) => void;
}

const FLOOR_READING: MasterMonitorLevels = {
  leftDb: MASTER_MONITOR_LEVEL_FLOOR_DB,
  rightDb: MASTER_MONITOR_LEVEL_FLOOR_DB,
  active: false,
};

export const MasterStrip: React.FC<MasterStripProps> = ({
  levelSource,
  levels,
  fxCount,
  drawerOpen,
  onToggleDrawer,
}) => {
  const fixed = useMemo(() => staticMasterLevels(levels ?? FLOOR_READING), [levels]);
  const source = levelSource ?? fixed;
  return (
    <div className="ml-auto flex items-center gap-1.5 sm:gap-2 shrink-0" data-testid="master-strip">
      <span className="hidden sm:inline text-[10px] text-sas-muted/75 uppercase tracking-wider select-none">
        Master
      </span>

      {/* The meter bars are flex:1, so they need a width-constrained parent. */}
      <div className="flex flex-col gap-0.5 w-9 min-[360px]:w-14 sm:w-16" data-testid="master-meter">
        <MasterLevelMeters source={source} />
      </div>

      <button
        data-testid="master-fx-toggle"
        onClick={() => onToggleDrawer(!drawerOpen)}
        className={`min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 px-1.5 py-0.5 rounded-sm border text-[10px] whitespace-nowrap transition-colors ${
          drawerOpen
            ? 'border-sas-accent text-sas-accent bg-sas-accent/10'
            : 'border-sas-border text-sas-muted hover:border-sas-accent hover:text-sas-accent'
        }`}
        title={
          drawerOpen
            ? 'Close the master monitor FX drawer'
            : 'Monitor-only FX (room correction, headphone virtualization) — never printed to renders or exports'
        }
      >
        {`MASTER FX${fxCount > 0 ? ` ${fxCount}` : ''} ${drawerOpen ? '▾' : '▴'}`}
      </button>
    </div>
  );
};

export default MasterStrip;
