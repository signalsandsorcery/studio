// Pure-TS .sasplay ZIP exporter for S-1109 Phase 3 (zero external npm dependencies).
// Emits a valid uncompressed (STORE, method 0) ZIP containing manifest.json + project.json.

import { crc32 } from '../../shared/utils/crc32';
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

function writeU16(view: DataView, offset: number, val: number): void {
  view.setUint16(offset, val & 0xffff, true);
}

function writeU32(view: DataView, offset: number, val: number): void {
  view.setUint32(offset, val >>> 0, true);
}

export function buildStoreZip(entries: Array<{ name: string; data: Uint8Array }>): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name);
    const data = entry.data;
    const sum = crc32(data);

    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const lv = new DataView(local.buffer);
    writeU32(lv, 0, 0x04034b50); // local file header
    writeU16(lv, 4, 20);
    writeU16(lv, 6, 0);
    writeU16(lv, 8, 0); // STORE
    writeU16(lv, 10, 0);
    writeU16(lv, 12, 0);
    writeU32(lv, 14, sum);
    writeU32(lv, 18, data.length);
    writeU32(lv, 22, data.length);
    writeU16(lv, 26, nameBytes.length);
    writeU16(lv, 28, 0);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    localParts.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    writeU32(cv, 0, 0x02014b50); // central dir header
    writeU16(cv, 4, 20);
    writeU16(cv, 6, 20);
    writeU16(cv, 8, 0);
    writeU16(cv, 10, 0);
    writeU16(cv, 12, 0);
    writeU16(cv, 14, 0);
    writeU32(cv, 16, sum);
    writeU32(cv, 20, data.length);
    writeU32(cv, 24, data.length);
    writeU16(cv, 28, nameBytes.length);
    writeU16(cv, 30, 0);
    writeU16(cv, 32, 0);
    writeU16(cv, 34, 0);
    writeU16(cv, 36, 0);
    writeU32(cv, 38, 0);
    writeU32(cv, 42, offset);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length;
  }

  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  writeU32(ev, 0, 0x06054b50);
  writeU16(ev, 4, 0);
  writeU16(ev, 6, 0);
  writeU16(ev, 8, entries.length);
  writeU16(ev, 10, entries.length);
  writeU32(ev, 12, centralSize);
  writeU32(ev, 16, offset);
  writeU16(ev, 20, 0);

  const totalLen = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.length;
  }
  for (const p of centralParts) {
    out.set(p, pos);
    pos += p.length;
  }
  out.set(eocd, pos);
  return out;
}

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function sanitizeSasplayFileName(projectName?: string): string {
  const cleaned = (projectName || '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (!cleaned) return 'studio-project.sasplay';
  const safe = WINDOWS_RESERVED_NAME.test(cleaned) ? `${cleaned}-project` : cleaned;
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
    blobUrl = URL.createObjectURL(new Blob([ab], { type: 'application/zip' }));
  }
  return { fileName: sanitizeSasplayFileName(input.projectName), bytes, blobUrl };
}
