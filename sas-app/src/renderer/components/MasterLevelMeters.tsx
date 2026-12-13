/**
 * MasterLevelMeters — the master strip's L/R meter, drawn with NO React render per reading (S-296, O0).
 *
 * It looks exactly like the SDK's compact `LevelMeter` (the positional green→orange→red gradient, the LED
 * segment gutters, the unlit mask), but it subscribes to a `MasterLevelsSource` and moves each bar's unlit
 * mask itself: one `transform: scaleX()` per bar, written in a requestAnimationFrame, on an element of its
 * own compositor layer (`will-change: transform`). So a 30 Hz poll costs no React commit, no layout and no
 * paint — the SDK meter animated `left` (layout + paint every frame, plus ~47 transitionend events/s) and
 * re-rendered with its parent.
 */
import React, { useLayoutEffect, useRef } from 'react';

import type { MasterMonitorLevels } from '../../shared/types/master-monitor.types';
import type { MasterLevelsSource } from '../hooks/master-levels-store';

// The SDK LevelMeter's palette and geometry (sas-plugin-sdk/src/components/LevelMeter.tsx), compact mode.
const COLOR_GREEN = '#2BD576';
const COLOR_ORANGE = '#F5A623';
const COLOR_RED = '#FF4D5E';
const COLOR_TRACK_BG = '#121822';
const COLOR_TRACK_BORDER = '#1F2A3A';
const COLOR_SEGMENT_GAP = '#0A0E14';
const METER_GRADIENT = `linear-gradient(90deg, ${COLOR_GREEN} 0%, ${COLOR_GREEN} 45%, ${COLOR_ORANGE} 72%, ${COLOR_RED} 90%, ${COLOR_RED} 100%)`;
const SEGMENTS = 22;
const SEGMENT_GAP_PX = 2;

/** dBFS → lit fraction of the bar: -60 dB → 0, 0 dB → 1, clamped (the SDK meter's scale). */
export function litFraction(db: number, active: boolean): number {
  if (!active || !Number.isFinite(db)) return 0;
  return Math.max(0, Math.min(1, (db + 60) / 60));
}

/** The unlit mask's transform for a reading: it covers the bar from the level to the right edge. */
export function maskTransform(db: number, active: boolean): string {
  return `scaleX(${(1 - litFraction(db, active)).toFixed(4)})`;
}

export interface MasterLevelMetersProps {
  source: MasterLevelsSource;
  /** Test ids of the two bars (left, right). */
  testIds?: readonly [string, string];
}

const Bar: React.FC<{ testId: string; maskRef: React.RefObject<HTMLDivElement> }> = ({ testId, maskRef }) => (
  <div data-testid={testId} style={{ display: 'flex', alignItems: 'center' }}>
    <div
      style={{
        position: 'relative',
        flex: 1,
        height: 5,
        background: COLOR_TRACK_BG,
        border: `1px solid ${COLOR_TRACK_BORDER}`,
        borderRadius: 2,
        overflow: 'hidden',
        minWidth: 0,
      }}
    >
      <div style={{ position: 'absolute', inset: 0, background: METER_GRADIENT }} />
      <div
        ref={maskRef}
        data-testid={`${testId}-mask`}
        style={{
          position: 'absolute',
          inset: 0,
          background: COLOR_TRACK_BG,
          transformOrigin: 'right center',
          transform: 'scaleX(1)',
          willChange: 'transform',
        }}
      />
      <div
        style={{
          position: 'absolute',
          inset: 0,
          pointerEvents: 'none',
          backgroundImage: `linear-gradient(90deg, transparent 0, transparent calc(100% - ${SEGMENT_GAP_PX}px), ${COLOR_SEGMENT_GAP} calc(100% - ${SEGMENT_GAP_PX}px), ${COLOR_SEGMENT_GAP} 100%)`,
          backgroundSize: `calc(100% / ${SEGMENTS}) 100%`,
        }}
      />
    </div>
  </div>
);

export const MasterLevelMeters: React.FC<MasterLevelMetersProps> = ({
  source,
  testIds = ['master-meter-left', 'master-meter-right'],
}) => {
  const leftMask = useRef<HTMLDivElement>(null);
  const rightMask = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    let frame: number | null = null;
    let pending: MasterMonitorLevels | null = null;
    /** Last transforms written, so an unchanged bar costs no style write at all. */
    let shown: [string, string] = ['', ''];

    const apply = (levels: MasterMonitorLevels): void => {
      const next: [string, string] = [maskTransform(levels.leftDb, levels.active), maskTransform(levels.rightDb, levels.active)];
      if (next[0] !== shown[0] && leftMask.current) leftMask.current.style.transform = next[0];
      if (next[1] !== shown[1] && rightMask.current) rightMask.current.style.transform = next[1];
      shown = next;
    };
    const flush = (): void => {
      frame = null;
      if (pending) apply(pending);
      pending = null;
    };

    apply(source.get());
    const off = source.subscribe((levels: MasterMonitorLevels): void => {
      pending = levels;
      if (typeof window.requestAnimationFrame !== 'function') {
        flush();
        return;
      }
      // One write per frame at most, however fast readings arrive.
      if (frame === null) frame = window.requestAnimationFrame(flush);
    });
    return (): void => {
      off();
      if (frame !== null && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(frame);
    };
  }, [source]);

  return (
    <>
      <Bar testId={testIds[0]} maskRef={leftMask} />
      <Bar testId={testIds[1]} maskRef={rightMask} />
    </>
  );
};

export default MasterLevelMeters;
