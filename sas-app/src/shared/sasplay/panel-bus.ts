/** The mix values a song keeps for a panel and for a scene, and the one rule that makes stored or incoming ones safe. */
import { toPanelFxChain, type PanelFx } from './panel-fx';
import { toDuck, toMotion, type DuckSettings, type MotionSettings } from './panel-shape';

export interface BrowserPanelBus {
  volumeDb: number;
  muted: boolean;
  soloed: boolean;
  /** The panel's effects, before its fader. Absent when it has none. */
  fx?: PanelFx[];
  /** Its dips on the kicks, after the effects. Absent until it is set. */
  duck?: DuckSettings;
  /** Its Motion, after the ducking. Absent until it is set. */
  motion?: MotionSettings;
}

export const NEUTRAL_BUS: Readonly<BrowserPanelBus> = { volumeDb: 0, muted: false, soloed: false };
export const BUS_MIN_DB = -60;
export const BUS_MAX_DB = 6;

/** Stored or incoming bus values, made safe. Anything that is no bus reads as a neutral one. */
export function toPanelBus(raw: unknown): BrowserPanelBus {
  const o = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const db = typeof o.volumeDb === 'number' && Number.isFinite(o.volumeDb) ? o.volumeDb : 0;
  const fx = toPanelFxChain(o.fx);
  const duck = toDuck(o.duck);
  const motion = toMotion(o.motion);
  return {
    volumeDb: Math.min(BUS_MAX_DB, Math.max(BUS_MIN_DB, db)), muted: o.muted === true, soloed: o.soloed === true,
    ...(fx.length > 0 ? { fx } : {}), ...(duck ? { duck } : {}), ...(motion ? { motion } : {}),
  };
}

/** A scene's stored level: its own fader over all its panels, with the same range as a bus. 0 dB when unset. */
export const toSceneLevelDb = (raw: unknown): number => toPanelBus({ volumeDb: raw }).volumeDb;
