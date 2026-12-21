/**
 * Shared engine BPM bounds & clamping helpers used by both Electron main
 * services and Web Studio browser services.
 */

export const MIN_ENGINE_BPM = 20;
export const MAX_ENGINE_BPM = 300;
export const DEFAULT_ENGINE_BPM = 120;

/**
 * Clamp a finite BPM into [20, 300], falling back to `fallback` (default 120)
 * for non-number or non-finite inputs.
 */
export function clampEngineBpm(value: unknown, fallback: number = DEFAULT_ENGINE_BPM): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(MAX_ENGINE_BPM, Math.max(MIN_ENGINE_BPM, value));
}

/**
 * Return a safe playback BPM for audio schedulers: values below MIN_ENGINE_BPM
 * or non-finite values fall back to `fallback` (default 120); values above
 * MAX_ENGINE_BPM clamp to MAX_ENGINE_BPM.
 */
export function safeEngineBpm(value: unknown, fallback: number = DEFAULT_ENGINE_BPM): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < MIN_ENGINE_BPM) {
    return fallback;
  }
  return Math.min(MAX_ENGINE_BPM, value);
}
