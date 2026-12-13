/**
 * Master Monitor Types — the global, monitor-only output chain.
 *
 * The master monitor chain hosts room-correction / monitor-virtualization
 * plugins (SoundID Reference, Realphones, VSX, NX …) on the FINAL listening
 * path. Two properties define it and must not be eroded:
 *
 *  1. **Monitor-only.** The chain lives downstream of the audio-device sum.
 *     Offline renders (`SceneRenderer`, track freeze, arranger stems,
 *     Export-to-Ableton) bounce to file and never reach the device, so the
 *     chain is structurally incapable of being printed. There is deliberately
 *     no "bake this one in" flag — the guarantee is topological, not a
 *     setting somebody can get wrong.
 *
 *  2. **Machine-scoped, not project-scoped.** Room correction describes the
 *     speakers and the room, not the song. It persists in electron-store
 *     alongside `audioRouting` (see `audio-routing.types.ts`), NOT in the
 *     project database — opening a project on another machine must never drag
 *     someone else's room correction along with it.
 */

/**
 * Post-sum stereo level for the monitoring output, in dBFS.
 *
 * Tapped PRE-chain: the meter must show the level of your MIX, not of your
 * corrected monitoring path. Correction curves routinely add several dB of
 * EQ, and a meter that moved when you changed headphone profiles would be
 * actively misleading.
 */
export interface MasterMonitorLevels {
  /** Left peak in dBFS. -120 means "no signal". */
  leftDb: number;
  /** Right peak in dBFS. -120 means "no signal". */
  rightDb: number;
  /** True while the engine is producing audio blocks. False = meter floors. */
  active: boolean;
}

/** One loaded plugin in the monitor chain, in signal order. */
export interface MasterMonitorFxEntry {
  /** Position in the chain — 0 is first to process. */
  index: number;
  /** VST3 TUID or AU component identifier. */
  pluginId: string;
  /** Display name from the plugin descriptor. */
  name: string;
  /** False = bypassed (still loaded, still latency-compensated). */
  enabled: boolean;
  /**
   * True when the pluginId could not be resolved against the current scan
   * cache — the slot is a placeholder so the user can see what is missing
   * rather than silently losing their chain.
   */
  missing?: boolean;
}

/** Live state of the chain as reported by the engine. */
export interface MasterMonitorState {
  fx: MasterMonitorFxEntry[];
}

/**
 * One persisted slot. `state` is the plugin's own serialized state (base64),
 * captured so a SoundID calibration profile survives a restart.
 */
export interface PersistedMasterMonitorFx {
  pluginId: string;
  name: string;
  enabled: boolean;
  state?: string;
}

/**
 * The electron-store payload, stored under the `masterMonitorChain` key.
 * Versioned so a future format change can migrate rather than silently
 * dropping somebody's calibrated chain.
 */
export interface PersistedMasterMonitorChain {
  version: 1;
  fx: PersistedMasterMonitorFx[];
}

/** Empty-but-valid chain — the value to fall back to on any read failure. */
export const EMPTY_MASTER_MONITOR_CHAIN: PersistedMasterMonitorChain = {
  version: 1,
  fx: [],
};

/** Meter floor, shared by the engine bridge and the renderer hook. */
export const MASTER_MONITOR_LEVEL_FLOOR_DB = -120;
