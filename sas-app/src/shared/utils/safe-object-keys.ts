/**
 * Pure zero-Node prototype-pollution key guards and plain-record checks shared across
 * Electron core services, shared manifest validators, and Web Lab browser state.
 */

export const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export function isSafeObjectKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && !UNSAFE_OBJECT_KEYS.has(key);
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasOwnKey<T extends object>(obj: T, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}
