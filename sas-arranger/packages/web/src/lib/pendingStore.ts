/**
 * Unsynced edits survive a reload or a closed tab (S-197, D-081 point 8, B2):
 * the session's pending ops are kept per arrangement in the browser's
 * storage, so "Offline · saved, will sync" is true. On the next open they
 * replay onto the head the page loads (anything that no longer applies drops
 * with a note) and push like any edit — the later push lands last. Batches
 * are small (≤ 256 KiB), so localStorage serves; every access is guarded
 * (private windows, blocked storage) and the page works without it.
 */
import type { Op } from '@signalsandsorcery/arranger-contract';

export interface StoredPending {
  /** The head those edits were made on (for the record; the replay targets the current head). */
  baseDraftId: string;
  ops: Op[];
  savedAt: string;
}

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const key = (arrangementId: string): string => `sas-arranger:pending:${arrangementId}`;

function storage(): KeyValueStorage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function savePending(arrangementId: string, baseDraftId: string, ops: Op[], store: KeyValueStorage | null = storage()): void {
  if (!store || !arrangementId) return;
  try {
    if (ops.length === 0) store.removeItem(key(arrangementId));
    else store.setItem(key(arrangementId), JSON.stringify({ baseDraftId, ops, savedAt: new Date().toISOString() } satisfies StoredPending));
  } catch {
    // full or blocked: the edits still sync while the page is open
  }
}

export function loadPending(arrangementId: string, store: KeyValueStorage | null = storage()): StoredPending | null {
  if (!store || !arrangementId) return null;
  try {
    const raw = store.getItem(key(arrangementId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredPending>;
    return Array.isArray(parsed.ops) && parsed.ops.length > 0 && typeof parsed.baseDraftId === 'string'
      ? { baseDraftId: parsed.baseDraftId, ops: parsed.ops as Op[], savedAt: String(parsed.savedAt ?? '') }
      : null;
  } catch {
    return null;
  }
}

export function clearPending(arrangementId: string, store: KeyValueStorage | null = storage()): void {
  savePending(arrangementId, '', [], store);
}
