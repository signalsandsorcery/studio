/**
 * Engine sample-rate accessor — single source of truth.
 *
 * The audio engine negotiates its sample rate with whatever CoreAudio
 * gives it from the user's audio device (typically 48000 Hz on modern
 * hardware). Renders, resampling, and the renders DB schema must align with
 * that rate or playback in `SimpleLoopPlayer` (which reads its buffer 1:1
 * against the device clock with no resampling) drifts.
 *
 * History: prior to this module, `44100` was hardcoded across every render
 * destination. On a 48000 Hz device that produced ~9% playback speedup in
 * loop-b. See `docs/transition-generator.md` and the plan that introduced
 * this file for the full root-cause analysis.
 *
 * Usage:
 *   - `getEngineSampleRate()` — async, queries the C++ engine, caches.
 *     Use anywhere it's safe to await.
 *   - `getCachedEngineSampleRate()` — sync, returns the last fetched value
 *     (or 48000 fallback). Safe to call after `getEngineSampleRate()` has
 *     run at least once during this process lifetime.
 *   - `invalidateEngineSampleRateCache()` — call after the user changes
 *     audio device via `audio.setOutputDevice` so the next render queries
 *     fresh.
 *
 * Fallback rate is 48000 (not 44100) because modern devices default there;
 * if the engine is somehow unreachable, an 8% miss against a 44.1 kHz
 * device is preferable to silently regressing the historical 9% bug.
 */

const FALLBACK_SAMPLE_RATE = 48000;

let cachedSampleRate: number | null = null;

/**
 * Async getter — queries the engine, caches the result.
 *
 * Returns the device's current sample rate, falling back to
 * {@link FALLBACK_SAMPLE_RATE} if the engine is unavailable.
 */
export async function getEngineSampleRate(): Promise<number> {
  try {
    const { getSharedEngine } = await import('../../audio-engine/engine-client');
    const engine = await getSharedEngine();
    const result = await engine.getEngineSampleRate();
    if (result.ok && result.data && typeof result.data.sampleRate === 'number' && result.data.sampleRate > 0) {
      cachedSampleRate = result.data.sampleRate;
      return cachedSampleRate;
    }
  } catch (err) {
    console.warn('[engine-sample-rate] Failed to query engine, falling back', err);
  }
  return cachedSampleRate ?? FALLBACK_SAMPLE_RATE;
}

/**
 * Sync getter — returns the cached value, or the fallback if no async
 * fetch has completed yet. Use only after engine startup, in hot paths
 * where awaiting the engine query would be awkward (e.g., constructing
 * preview metadata records inline).
 */
export function getCachedEngineSampleRate(): number {
  return cachedSampleRate ?? FALLBACK_SAMPLE_RATE;
}

/** S-259: the engine rate once it has actually been read — null before (never the fallback). */
export function getKnownEngineSampleRate(): number | null {
  return cachedSampleRate;
}

/**
 * The device may have changed (call after `audio.setOutputDevice` / a
 * routing apply): re-query the engine NOW, in the background. Sync readers
 * keep the last known rate until the fresh one lands (milliseconds) — never
 * the 48 kHz fallback, which on a 44.1 kHz device made the arrangement plan
 * at 48 kHz against 44.1 kHz stems (STEM_MISMATCH: it never built; the
 * renderer's startup device auto-select applies routing, so every launch).
 */
export function invalidateEngineSampleRateCache(): void {
  void getEngineSampleRate().catch((): undefined => undefined);
}

/**
 * S-638 / S-644: the engine was swapped (the trial switch's the legacy engine -> core, and back): the cached rate is the
 * OUTGOING engine's (the legacy engine boots at its own rate; the core renders at the device's). Forget it, so the next
 * reader asks the new engine (getEngineSampleRate) and sync readers fall back until it does. Unlike
 * {@link invalidateEngineSampleRateCache} it does not re-query in the background: during a swap that would ask the
 * engine being stopped.
 */
export function invalidateEngineSampleRate(): void {
  cachedSampleRate = null;
}

/** What {@link offsetSampleRate} asks for the engine rate: a EngineClient, or a test double. */
export interface EngineSampleRateSource {
  getEngineSampleRate?: () => Promise<{ ok: boolean; data?: { sampleRate: number } }>;
}

function positiveRate(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * S-474: the rate a persisted `track:<dbId>:offset_samples` is counted in.
 *
 * The stored cue points' `sample_rate` when there is one (stems / loops / texture: the offset is
 * in that file's frames, unchanged). Else the ENGINE's rate: recorder takes carry no cues and the
 * recorder computes its offsets in engine frames. This used to be a flat 44100, 8.8 % off on a
 * 48 kHz engine. The engine is asked only when no cue rate is stored; a failed ask uses the last
 * known engine rate, else the 48 kHz fallback.
 */
export async function offsetSampleRate(
  cues: unknown,
  engine?: EngineSampleRateSource | null,
): Promise<number> {
  if (cues && typeof cues === 'object' && 'sample_rate' in cues) {
    const cueRate = positiveRate((cues as { sample_rate: unknown }).sample_rate);
    if (cueRate !== null) return cueRate;
  }
  if (engine && typeof engine.getEngineSampleRate === 'function') {
    try {
      const res = await engine.getEngineSampleRate();
      const rate = res.ok ? positiveRate(res.data?.sampleRate) : null;
      if (rate !== null) {
        cachedSampleRate = rate;
        return rate;
      }
    } catch (err) {
      console.warn('[engine-sample-rate] offsetSampleRate: engine rate query failed, falling back', err);
    }
  }
  return cachedSampleRate ?? FALLBACK_SAMPLE_RATE;
}

/**
 * S-474: where a re-added clip goes for a persisted `offset_samples`. Positive: that many frames
 * late, as seconds (unchanged). Negative (S-475): at 0, skipping its first |offset| frames
 * (`sourceOffset`, counted at the offset's rate; the engine wrapper converts it to file frames).
 * Zero / absent: at 0. The engine rate is asked only for a non-zero offset with no cue rate.
 */
export interface PersistedClipPlacement {
  positionSeconds: number;
  sourceOffset?: { frames: number; sampleRate: number };
}

export async function persistedClipPlacement(
  stored: unknown,
  cues: unknown,
  engine?: EngineSampleRateSource | null,
): Promise<PersistedClipPlacement> {
  if (typeof stored !== 'number' || !Number.isInteger(stored) || stored === 0) return { positionSeconds: 0 };
  const rate = await offsetSampleRate(cues, engine);
  if (stored > 0) return { positionSeconds: stored / rate };
  return { positionSeconds: 0, sourceOffset: { frames: -stored, sampleRate: rate } };
}

/**
 * Test-only: seed the cache with a fixed value. Avoids round-tripping
 * through the engine in unit tests.
 *
 * @internal
 */
export function _setCachedEngineSampleRateForTesting(rate: number | null): void {
  cachedSampleRate = rate;
}
