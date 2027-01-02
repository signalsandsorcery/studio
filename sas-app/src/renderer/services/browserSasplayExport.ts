// Pure-TS .sasplay ZIP exporter for S-1109 Phase 3 (zero external npm dependencies).
// Emits a valid uncompressed (STORE, method 0) ZIP containing manifest.json + project.json.

import { cutForFile } from '../../shared/path-name';
import { crc32 } from '../../shared/utils/crc32';
import { StoreZip } from '../../shared/utils/store-zip';
import type { ArrangementDoc } from '@signalsandsorcery/arranger-contract';
import type { BrowserPluginStateStore, BrowserPluginTrack } from './browserPluginState';
import { readSasplayMidi } from './browserSasplayMidi';
import { rowFieldsOf } from './browserSasplayRows';

export interface SasplayExportInput {
  projectId: string;
  projectName: string;
  bpm: number;
  beatsPerBar?: number;
  key?: { tonic: string; mode: string } | null;
  chords?: readonly string[];
  drumPattern?: readonly number[];
  activeSceneId?: string | null;
  scenes?: readonly Record<string, unknown>[];
  tracks?: readonly Record<string, unknown>[];
  arrangement?: ArrangementDoc | null;
}

export function exportSasplayTrack(
  track: BrowserPluginTrack,
  store: BrowserPluginStateStore,
): Record<string, unknown> {
  const saved = store.get(track.pluginId, `track:${track.id}:midi`, track.sceneId);
  const written = { ...track, ...rowFieldsOf(track, store) };
  if (saved == null) return written;
  const midiClip = readSasplayMidi(saved);
  if (!midiClip) throw new Error(`The notes of the track "${track.name}" cannot be read, so the file was not made.`);
  return { ...written, midiClip };
}

export function buildStoreZip(entries: Array<{ name: string; data: Uint8Array }>): Uint8Array {
  const zip = new StoreZip();
  const parts = entries.flatMap(({ name, data }) => [zip.add(name, data.length, crc32(data)), data]);
  parts.push(...zip.end());
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function sanitizeSasplayFileName(projectName?: string): string {
  const cleaned = (projectName || '')
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  const fitted = cutForFile(cleaned, 48);
  if (!fitted) return 'studio-project.sasplay';
  const safe = WINDOWS_RESERVED_NAME.test(fitted) ? `${fitted}-project` : fitted;
  return `${safe}.sasplay`;
}

export function buildSasplayZip(input: SasplayExportInput): {
  fileName: string;
  bytes: Uint8Array;
  blobUrl: string | null;
} {
  const enc = new TextEncoder();
  const manifest = {
    schemaVersion: 1,
    format: 'sasplay',
    projectId: input.projectId,
    projectName: input.projectName,
    ppq: 960,
    extensionsUsed: ['runepact.rational_ticks.v1', 'runepact.drum_pattern.v1'],
    extensionsRequired: ['runepact.rational_ticks.v1'],
    createdAt: new Date().toISOString(),
  };
  const project = {
    id: input.projectId,
    name: input.projectName,
    bpm: input.bpm,
    beatsPerBar: input.beatsPerBar ?? 4,
    ...(input.key ? { key: { tonic: input.key.tonic, mode: input.key.mode } } : {}),
    ...(Array.isArray(input.chords) ? { chords: [...input.chords] } : {}),
    activeSceneId: input.activeSceneId ?? null,
    // The format has no field for Animate, and Save As says so.
    scenes: (input.scenes ?? []).map(({ animations: _animations, ...scene }) => scene),
    tracks: input.tracks ?? [],
    ...(input.arrangement ? { arrangement: { ...input.arrangement, projectId: input.projectId } } : {}),
    drumPattern: [...(input.drumPattern ?? [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0])],
  };
  const bytes = buildStoreZip([
    { name: 'manifest.json', data: enc.encode(JSON.stringify(manifest, null, 2)) },
    { name: 'project.json', data: enc.encode(JSON.stringify(project, null, 2)) },
  ]);
  let blobUrl: string | null = null;
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof Blob !== 'undefined') {
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    blobUrl = URL.createObjectURL(new Blob([ab], { type: 'application/vnd.sasplay' }));
  }
  return { fileName: sanitizeSasplayFileName(input.projectName), bytes, blobUrl };
}
