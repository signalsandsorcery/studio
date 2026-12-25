/**
 * Audio Routing Service — the ONE place the persisted output routing is read,
 * normalized, persisted and applied.
 *
 * S&S plays everything (both decks, the loop-b player, the sample preview and
 * the monitor-only master chain) on a single stereo pair: `outputPair` on
 * `outputDeviceId`. The Settings panel (IPC `audioRouting:applyConfig`) and
 * the `audio_apply_routing_config` agent tool both go through
 * `persistAndApplyAudioRoutingConfig`, so the two paths cannot drift apart
 * again (the agent path used to skip the monitor-channel sync).
 *
 * Stored globally in electron-store under `audioRouting` — it describes the
 * hardware, not the song. Configs persisted before the single-output collapse
 * are migrated on read by `normalizeAudioRoutingConfig`.
 */

import {
  DEFAULT_AUDIO_ROUTING_CONFIG,
  normalizeAudioRoutingConfig,
  type AudioRoutingConfig,
} from '../../shared/types/audio-routing.types';
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import { engineCause, type EngineCause } from './engine-refusal';

export const AUDIO_ROUTING_STORE_KEY = 'audioRouting';

/** The slice of electron-store this service needs. */
interface RoutingStore {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

/** The slice of the engine this service needs. */
export interface RoutingEngine {
  applyAudioRoutingConfig(
    config: Pick<AudioRoutingConfig, 'outputDeviceId' | 'outputPair'>
  ): Promise<BridgeResult<{ success: boolean }>>;
}

async function getStore(): Promise<RoutingStore> {
  // Lazy import — src/main/index.ts has boot side effects (single-instance
  // lock) that must not run at service-module load time (Jest).
  const { store } = await import('../index');
  return store as unknown as RoutingStore;
}

/** The persisted config (normalized), or null when nothing was ever saved. */
export async function readStoredAudioRoutingConfig(): Promise<AudioRoutingConfig | null> {
  const store = await getStore();
  const raw = store.get(AUDIO_ROUTING_STORE_KEY);
  if (raw === undefined || raw === null) return null;
  return normalizeAudioRoutingConfig(raw);
}

/**
 * D-825: persist follow-system-default alone (no engine call, the rest of the stored config kept). A picked output
 * device turns it off and following the default again turns it on: the two are one rule (output-device-choice.ts).
 */
export async function setStoredFollowSystemDefault(enabled: boolean): Promise<void> {
  const store = await getStore();
  const current = (await readStoredAudioRoutingConfig()) ?? normalizeAudioRoutingConfig(DEFAULT_AUDIO_ROUTING_CONFIG);
  store.set(AUDIO_ROUTING_STORE_KEY, { ...current, followSystemDefault: enabled });
}

/** The persisted config (normalized), falling back to the default. */
export async function readAudioRoutingConfig(): Promise<AudioRoutingConfig> {
  return (await readStoredAudioRoutingConfig()) ?? normalizeAudioRoutingConfig(DEFAULT_AUDIO_ROUTING_CONFIG);
}

export interface ApplyAudioRoutingResult {
  /** True when the engine accepted the config. */
  ok: boolean;
  /** The normalized config that was persisted (and sent to the engine). */
  config: AudioRoutingConfig;
  /** The config that was stored before this call. */
  previous: AudioRoutingConfig;
  /** True once the config reached electron-store (even if the engine failed). */
  persisted: boolean;
  error?: string;
  /** S-468: the engine's typed code when it refused (e.g. METHOD_NOT_FOUND), for the agent remediation. */
  errorCode?: string;
  /** What the engine refused for, where the app knows it. */
  cause?: EngineCause;
}

/**
 * Normalize → persist → apply to the engine → invalidate the cached engine
 * sample rate → re-assert the monitor-chain channels.
 *
 * Persisting happens BEFORE the engine call so the stored config (and the UI
 * that reads it) stays in sync even when the engine is down or rejects it.
 */
export async function persistAndApplyAudioRoutingConfig(
  input: unknown,
  getEngine: () => Promise<RoutingEngine>
): Promise<ApplyAudioRoutingResult> {
  const config = normalizeAudioRoutingConfig(input);
  let previous: AudioRoutingConfig = normalizeAudioRoutingConfig(DEFAULT_AUDIO_ROUTING_CONFIG);
  let persisted = false;
  try {
    const store = await getStore();
    const raw = store.get(AUDIO_ROUTING_STORE_KEY);
    if (raw !== undefined && raw !== null) previous = normalizeAudioRoutingConfig(raw);
    store.set(AUDIO_ROUTING_STORE_KEY, config);
    persisted = true;

    const engine = await getEngine();
    const result = await engine.applyAudioRoutingConfig(config);
    if (!result.ok) {
      const cause = engineCause(result);
      return {
        ok: false,
        config,
        previous,
        persisted,
        error: result.error || 'Engine rejected the routing config',
        ...(result.errorCode !== undefined ? { errorCode: result.errorCode } : {}),
        ...(cause !== null ? { cause } : {}),
      };
    }

    // Switching devices can change the negotiated sample rate (internal
    // speakers @ 48 kHz vs an interface @ 44.1 kHz): drop the cached rate
    // so the next render re-queries.
    const { invalidateEngineSampleRateCache } = await import('./engine-sample-rate');
    invalidateEngineSampleRateCache();

    // Re-assert which pair the monitor-only master chain corrects —
    // otherwise changing the output pair leaves room correction on the old
    // one. Best-effort; syncMonitorChannels swallows its own errors.
    const { syncMonitorChannels } = await import('./master-monitor-service');
    await syncMonitorChannels();

    return { ok: true, config, previous, persisted };
  } catch (err) {
    if (!persisted) {
      try {
        (await getStore()).set(AUDIO_ROUTING_STORE_KEY, config);
        persisted = true;
      } catch {
        // Best-effort only.
      }
    }
    return {
      ok: false,
      config,
      previous,
      persisted,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
