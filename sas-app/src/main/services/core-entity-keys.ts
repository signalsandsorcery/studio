/**
 * S-550 slice A2 (note §1 S11): the PURE half of core-entity-data.ts. The legacy `plugin_data` key → core data target
 * and key (D27 *Keys*), the hashed-name rule and the stored wrapping. It imports no runtime client (core-intents,
 * core-app-data), so the copy converter's stage A can map keys under T2's import-graph lint. core-entity-data.ts
 * re-exports every name; behaviour is unchanged.
 */

import { createHash } from 'crypto';
import type { DataTarget } from './core-app-data';

export { undoClassFor, undoClassForPanelKey, ledgerEntryFor } from './core-data-undo-ledger';

export const DATA_NAME = /^[A-Za-z0-9_:.-]{1,128}$/;
export const DATA_KEY_MAX_BYTES = 256;
export function checkDataKey(key: string): { ok: true } | { ok: false; error: string } {
  const at = key.lastIndexOf('/');
  // eslint-disable-next-line no-control-regex
  if (at <= 0 || !/^[\x21-\x7e]+$/.test(key) || key.length > DATA_KEY_MAX_BYTES) return { ok: false, error: `data key '${key}' is not <pluginId>/<name> in 1-256 ASCII bytes` };
  if (!DATA_NAME.test(key.slice(at + 1))) return { ok: false, error: `data key '${key}': the name must be [A-Za-z0-9_:.-]{1,128}` };
  return { ok: true };
}

/** A legacy name the grammar refuses, as `h.<hex>` (stable: the same name always maps to the same key). */
export function hashedName(name: string): string {
  return `h.${createHash('sha256').update(name, 'utf8').digest('hex').slice(0, 32)}`;
}

export interface MappedKey {
  target: DataTarget;
  key: string;
  /** Set when the name was hashed: the value is stored as `{originalKey, value}`. */
  originalKey?: string;
}

/**
 * The legacy `plugin_data` (pluginId, scope, scopeId, key) -> a core data target and key (D27 *Keys*).
 * `sceneTrackIds` are the tracks of the scene a scene-scope key belongs to. `global` and `arrangement` scopes are
 * not entity data (null): `global` is machine-local (D28), `arrangement` is a side file.
 */
export function mapLegacyPanelKey(
  pluginId: string,
  scope: 'project' | 'scene' | 'global' | 'arrangement',
  scopeId: string | null,
  key: string,
  sceneTrackIds: readonly string[] = []
): MappedKey | null {
  if (scope === 'global' || scope === 'arrangement') return null;
  let target: DataTarget = scope === 'project' ? { kind: 'project' } : { kind: 'scene', id: scopeId ?? '' };
  let name = key;
  const m = scope === 'scene' ? /^track:([0-9a-fA-F-]{36}):(.+)$/.exec(key) : null;
  if (m && sceneTrackIds.includes((m[1] as string).toLowerCase())) {
    target = { kind: 'track', id: (m[1] as string).toLowerCase() };
    name = m[2] as string;
  }
  const full = `${pluginId}/${name}`;
  if (DATA_NAME.test(name) && checkDataKey(full).ok) return { target, key: full };
  return { target, key: `${pluginId}/${hashedName(key)}`, originalKey: key };
}

/** Unwrap a value stored under a hashed key (`{originalKey, value}`), or the value as stored. */
export function unwrapHashed(stored: unknown, originalKey: string | undefined): unknown {
  if (originalKey === undefined) return stored;
  if (typeof stored === 'object' && stored !== null && (stored as Record<string, unknown>).originalKey === originalKey) {
    return (stored as Record<string, unknown>).value;
  }
  return null;
}

/** The stored form of a value under a mapped key. */
export function wrapForKey(mapped: MappedKey, value: unknown): unknown {
  return mapped.originalKey !== undefined && value !== null ? { originalKey: mapped.originalKey, value } : value;
}
