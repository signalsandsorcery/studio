import type { TrackControlState } from './browserAudioEngine';
import { browserStorageKey } from './browserClerkLoader';
import { usesGrimoire } from './browserGrimoireControl';
import { sha256Hex } from './browserWavImport';

type StemScene = { bars?: number; timeSignature?: string };
type StemIdentity = { id: string; pluginId?: string; sceneId: string };
export type StemRecord = { freezeId: string; frozenAt: string; signature: string; storage?: 'idb' };

const directory = 'sas-stems-v1';

export function stemKey(projectId: string, track: StemIdentity): string {
  return browserStorageKey('sas-stem-v1:' + JSON.stringify([projectId, track.sceneId, track.pluginId, track.id]));
}

// Hash sound inputs, including trailing rests. Renames and post-fader controls
// must not discard the stem. User and project identity belong to the key.
export function stemFields(track: TrackControlState, scene: StemScene, bpm: number): string {
  const fields = [usesGrimoire(), track.presetId, track.role, track.loopBeats ?? 0, track.midiNotes,
    scene.bars ?? 4, scene.timeSignature ?? '4/4', bpm];
  return JSON.stringify(fields);
}

export function stemSignature(track: TrackControlState, scene: StemScene, bpm: number): Promise<string> {
  return sha256Hex(new TextEncoder().encode(stemFields(track, scene, bpm)));
}

export function readStem(key: string): StemRecord | undefined {
  // Freeze storage is optional. Damaged cache metadata must not block live MIDI.
  let record: unknown;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return;
    record = JSON.parse(raw);
  } catch {
    return;
  }
  if (record && typeof record === 'object' &&
      'freezeId' in record && typeof record.freezeId === 'string' && /^[a-f0-9-]{36}$/.test(record.freezeId) &&
      'frozenAt' in record && typeof record.frozenAt === 'string' &&
      'signature' in record && typeof record.signature === 'string') {
    return {
      freezeId: record.freezeId, frozenAt: record.frozenAt, signature: record.signature,
      storage: 'storage' in record && record.storage === 'idb' ? 'idb' : undefined,
    };
  }
}

// WebKit private contexts may expose OPFS but reject getDirectory(). IndexedDB
// stores the bytes, never the document-bound object URL. Wait for the commit,
// not just put().onsuccess, before publishing any freeze metadata.
async function indexed<T>(
  mode: IDBTransactionMode, request: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(directory, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('wav');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction('wav', mode);
      tx.onabort = () => reject(tx.error ?? Error('Stem transaction aborted'));
      const op = request(tx.objectStore('wav'));
      tx.oncomplete = () => resolve(op.result);
    });
  } finally {
    db.close();
  }
}

const urls = new Map<string, string>();
function releaseURL(id: string): void {
  const url = urls.get(id);
  if (url) URL.revokeObjectURL(url);
  urls.delete(id);
}
// The desktop renderer also imports the Web shim. Only Web IndexedDB reads
// create object URLs, so leave the preload path free of browser listeners.
let cleanupInstalled = false;
function installCleanup(): void {
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  const clear = (): void => { for (const id of urls.keys()) releaseURL(id); };
  window.addEventListener('sas:project-switched', clear);
  window.addEventListener('pagehide', clear);
}

export async function wavePath(record: StemRecord): Promise<string> {
  if (!record.storage) return `opfs://${directory}/${record.freezeId}.wav`;
  installCleanup();
  const { freezeId } = record;
  if (!urls.has(freezeId)) {
    const blob = await stemFile(record);
    if (!urls.has(freezeId)) urls.set(freezeId, URL.createObjectURL(blob));
  }
  return urls.get(freezeId)!;
}

async function dir(create = false): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(directory, { create });
}

export async function hasStem(record: StemRecord): Promise<boolean> {
  if (record.storage === 'idb') return (await indexed('readonly', store => store.count(record.freezeId))) > 0;
  return (await stemFile(record)).size > 44;
}

export async function stemFile(record: StemRecord): Promise<Blob> {
  if (record.storage === 'idb') {
    const bytes: unknown = await indexed('readonly', store => store.get(record.freezeId));
    if (!(bytes instanceof ArrayBuffer)) throw Error('Missing WAV in stem storage');
    return new Blob([bytes], { type: 'audio/wav' });
  }
  const file = await (await dir()).getFileHandle(record.freezeId + '.wav');
  return file.getFile();
}

export async function discardStem(record: StemRecord): Promise<void> {
  // A missing/evicted cache entry must never block restoring the source MIDI.
  releaseURL(record.freezeId);
  try {
    if (record.storage === 'idb') await indexed('readwrite', store => store.delete(record.freezeId));
    else await (await dir()).removeEntry(record.freezeId + '.wav');
  } catch { /* best effort */ }
}

export async function writeStem(record: StemRecord, bytes: ArrayBuffer): Promise<void> {
  let root: FileSystemDirectoryHandle | undefined;
  try {
    root = await navigator.storage?.getDirectory?.();
  } catch (error) {
    if (!(error instanceof DOMException) || !['UnknownError', 'NotSupportedError'].includes(error.name)) throw error;
  }
  if (!root) {
    record.storage = 'idb';
    await indexed('readwrite', store => store.put(bytes, record.freezeId));
    return;
  }
  // Once OPFS opens, propagate any write failure, including quota exhaustion.
  const folder = await root.getDirectoryHandle(directory, { create: true });
  const file = await folder.getFileHandle(record.freezeId + '.wav', { create: true });
  const writer = await file.createWritable();
  try {
    await writer.write(bytes);
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => undefined);
    throw error;
  }
}
