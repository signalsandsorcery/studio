/**
 * S-374 (D-166) — a scene card's level strip: a compact fader (the panel strips' VolumeSlider and
 * curve: −60 … +6 dB, 0 dB at three quarters), a compact meter, and the value. Double-click the
 * fader for 0 dB. Clicks never select the scene row.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { LevelMeter, VolumeSlider, dbToSlider, sliderToDb } from '@signalsandsorcery/plugin-sdk';

import type { SceneMeterState, SceneMeterStore } from './scene-meter-store';

export interface SceneLevelStripProps {
  sceneId: string;
  /** The scene's level (dB; 0 = unity) — what it plays at. */
  levelDb: number;
  /**
   * D-167: the part of `levelDb` that is an older "Match scene levels" gain still in the
   * arrangement (heard there only); moving the fader replaces it. 0 = none.
   */
  legacyDb?: number;
  onChange: (levelDb: number) => void;
  /** An engine without scene levels: the fader is shown, disabled. */
  disabled?: boolean;
  meters?: SceneMeterStore;
  testId?: string;
  /** What a screen reader calls the fader, for example "Volume of Verse". */
  label?: string;
}

/** Fader position → dB, rounded to 0.1 dB (and exactly 0 near unity, so the readout says 0 dB). */
export function sliderToLevelDb(slider: number): number {
  const db = Math.round(sliderToDb(slider) * 10) / 10;
  return Math.abs(db) < 0.05 ? 0 : db;
}

/** "0 dB" / "−3.5 dB" / "+1.0 dB" / "−∞". */
export function formatSceneLevel(levelDb: number): string {
  if (levelDb <= -60) return '−∞';
  if (levelDb === 0) return '0 dB';
  return `${levelDb > 0 ? '+' : '−'}${Math.abs(levelDb).toFixed(1)} dB`;
}

/** What an older Match gain in the level means (the marker's tooltip). */
export function legacyNote(legacyDb: number): string {
  return `Includes ${formatSceneLevel(legacyDb)} from an earlier "Match scene levels" (heard in the arrangement only). Moving this fader makes it one level.`;
}

function useSceneMeter(meters: SceneMeterStore | undefined, sceneId: string): SceneMeterState | null {
  const [reading, setReading] = useState<SceneMeterState | null>(() => meters?.get(sceneId) ?? null);
  useEffect(() => {
    if (!meters) return undefined;
    setReading(meters.get(sceneId));
    return meters.subscribe(sceneId, (): void => setReading(meters.get(sceneId)));
  }, [meters, sceneId]);
  return reading;
}

export const SceneLevelStrip: React.FC<SceneLevelStripProps> = ({
  sceneId,
  levelDb,
  legacyDb = 0,
  onChange,
  disabled = false,
  meters,
  testId = 'scene-level',
  label,
}) => {
  const reading = useSceneMeter(meters, sceneId);
  const handleSlider = useCallback((slider: number): void => onChange(sliderToLevelDb(slider)), [onChange]);
  const stop = (e: React.SyntheticEvent): void => e.stopPropagation();

  return (
    <div
      className="flex items-center gap-2 w-full"
      data-testid={testId}
      data-scene-id={sceneId}
      onClick={stop}
      onMouseDown={stop}
      onKeyDown={stop}
      title={
        disabled
          ? 'Scene level needs a newer audio engine'
          : `Scene level ${formatSceneLevel(levelDb)} — double-click for 0 dB${legacyDb !== 0 ? `\n${legacyNote(legacyDb)}` : ''}`
      }
    >
      <div
        className="flex-1 min-w-0"
        data-testid={`${testId}-fader`}
        onDoubleClick={(e: React.MouseEvent): void => {
          e.stopPropagation();
          if (!disabled && levelDb !== 0) onChange(0);
        }}
      >
        <VolumeSlider value={dbToSlider(levelDb)} onChange={handleSlider} disabled={disabled} label={label} />
      </div>
      {reading?.kind === 'unavailable' ? (
        // D-167: no estimate while the arrangement plays — an empty slot keeps the row's layout.
        <div className="w-16 shrink-0" data-testid={`${testId}-meter`} data-state="unavailable" title="No scene meter during arrangement playback" />
      ) : (
        <div className="w-16 shrink-0" data-testid={`${testId}-meter`} data-state="level">
          <LevelMeter
            compact
            peakDb={reading?.peakDb ?? -120}
            active={!!reading && reading.peakDb > -120}
            clipped={reading?.clipped}
          />
        </div>
      )}
      <span className="w-14 shrink-0 whitespace-nowrap text-right text-[10px] tabular-nums text-sas-muted" data-testid={`${testId}-value`}>
        {formatSceneLevel(levelDb)}
      </span>
      {legacyDb !== 0 && (
        <span
          className="shrink-0 text-[9px] leading-none text-sas-muted"
          data-testid={`${testId}-legacy`}
          data-legacy-db={legacyDb}
          title={legacyNote(legacyDb)}
          aria-label={legacyNote(legacyDb)}
        >
          M
        </span>
      )}
    </div>
  );
};
