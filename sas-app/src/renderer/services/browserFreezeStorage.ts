import type { TrackControlState } from './browserAudioEngine';
import { createByteStore } from './browserByteStore';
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

const store = createByteStore(directory);
const storageOf = (record: StemRecord): 'opfs' | 'idb' => record.storage ?? 'opfs';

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

export function hasStem(record: StemRecord): Promise<boolean> {
  return store.has(record.freezeId, storageOf(record));
}

export function stemFile(record: StemRecord): Promise<Blob> {
  return store.read(record.freezeId, storageOf(record));
}

export async function discardStem(record: StemRecord): Promise<void> {
  // A missing/evicted cache entry must never block restoring the source MIDI.
  releaseURL(record.freezeId);
  await store.remove(record.freezeId, storageOf(record)).catch(() => undefined);
}

export async function writeStem(record: StemRecord, bytes: ArrayBuffer): Promise<void> {
  if (await store.write(record.freezeId, bytes) === 'idb') record.storage = 'idb';
}
