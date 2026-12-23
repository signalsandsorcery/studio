/**
 * Shared engine BPM bounds & clamping helpers used by both Electron main
 * services and Web Studio browser services.
 */

import { TEMPO_MAX_BPM, TEMPO_MIN_BPM } from '../constants/tempo-range';

/** The project tempo range (`shared/constants/tempo-range.ts` owns it). */
export const MIN_ENGINE_BPM = TEMPO_MIN_BPM;
export const MAX_ENGINE_BPM = TEMPO_MAX_BPM;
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
