/**
 * Pure zero-Node dB <-> linear gain conversion helpers shared across
 * Electron gain/render utilities and Web Lab metering.
 */

export function dbToLinear(db: number): number {
  return Math.pow(10, db / 20);
}

export function linearToDbFloored(linear: number, floorDb = -96): number {
  if (!Number.isFinite(linear) || linear <= 0) return floorDb;
  return Math.max(floorDb, 20 * Math.log10(linear));
}
