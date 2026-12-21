// Pure-TS .sasplay STORE ZIP importer & restorer (zero external npm dependencies).
// Mirrors browserSasplayExport.ts: reads uncompressed (method 0) ZIP entries,
// validates schema/bounds safely (no prototype-pollution keys), and restores
// project scenes + plugin tracks into browser storage.

import { clampEngineBpm } from '../../shared/utils/bpm-clamp';
import type { BrowserPluginStateStore } from './browserPluginState';
import {
  saveProjectState,
  type BrowserProjectState,
  type BrowserSceneRecord,
  type StorageLike,
} from './browserProjectPersistence';

const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 64;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const TIME_SIGNATURE_RE = /^\d+\/\d+$/;

export interface SasplayImportedTrack {
  id: string;
  pluginId: string;
  sceneId: string;
  name: string;
  role: string | null;
  contentType: 'midi' | 'sample' | 'audio';
  volume: number;
  pan: number;
  muted: boolean;
  soloed: boolean;
  meta?: Record<string, unknown>;
}

export interface ParsedSasplayProject {
  manifest: Record<string, unknown> | null;
  projectId: string;
  projectName: string;
  bpm: number;
  beatsPerBar: number;
  key?: { tonic: string; mode: string };
  chords?: string[];
  activeSceneId: string | null;
  scenes: BrowserSceneRecord[];
  tracks: SasplayImportedTrack[];
  drumPattern: number[];
}

export type ParseSasplayResult =
  | { ok: true; project: ParsedSasplayProject }
  | { ok: false; error: string };

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc ^= data[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function isSafeEntryName(name: string): boolean {
  if (!name || name.startsWith('/') || name.includes('\\') || name.includes('\0')) return false;
  if (name.endsWith(' ') || name.endsWith('.')) return false;
  return !name.split('/').some((seg) => seg === '..' || seg === '');
}

function isSafeKey(key: unknown): key is string {
  if (typeof key !== 'string') return false;
  const trimmed = key.trim();
  return trimmed.length > 0 && !UNSAFE_KEYS.has(trimmed);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clamp(val: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(val)) return fallback;
  return Math.min(max, Math.max(min, val));
}

function sanitizeKey(raw: unknown): { tonic: string; mode: string } | undefined {
  if (!isPlainObject(raw)) return undefined;
  const tonic = typeof raw.tonic === 'string' && raw.tonic.trim() ? raw.tonic.trim() : '';
  const mode = typeof raw.mode === 'string' && raw.mode.trim() ? raw.mode.trim() : '';
  if (!tonic || !mode) return undefined;
  return { tonic, mode };
}

function sanitizeChords(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned = raw
    .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
    .map((c) => c.trim());
  return cleaned.length > 0 ? cleaned : undefined;
}

function sanitizeScene(raw: unknown): BrowserSceneRecord | null {
  if (!isPlainObject(raw) || !isSafeKey(raw.id)) return null;
  const out: BrowserSceneRecord = {
    id: raw.id.trim(),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
  };
  if (typeof raw.name === 'string') out.name = raw.name;
  if (typeof raw.genre === 'string') out.genre = raw.genre;
  if (typeof raw.contractPrompt === 'string') out.contractPrompt = raw.contractPrompt;
  const key = sanitizeKey(raw.key);
  if (key) out.key = key;
  const chords = sanitizeChords(raw.chords);
  if (chords) out.chords = chords;
  if (typeof raw.bars === 'number') out.bars = Math.round(clamp(raw.bars, 1, 64, 4));
  if (typeof raw.timeSignature === 'string' && TIME_SIGNATURE_RE.test(raw.timeSignature.trim())) {
    out.timeSignature = raw.timeSignature.trim();
  }
  if (typeof raw.frozen === 'boolean') out.frozen = raw.frozen;
  if (isPlainObject(raw.extractionAudit)) out.extractionAudit = raw.extractionAudit;
  if (isPlainObject(raw.anchorMix)) out.anchorMix = raw.anchorMix;
  return out;
}

function sanitizeTrack(raw: unknown, fallbackSceneId: string): SasplayImportedTrack | null {
  if (!isPlainObject(raw) || !isSafeKey(raw.id) || !isSafeKey(raw.pluginId)) return null;
  const sceneId = isSafeKey(raw.sceneId) ? raw.sceneId.trim() : fallbackSceneId;
  const contentType =
    raw.contentType === 'sample' || raw.contentType === 'audio' ? raw.contentType : 'midi';
  const track: SasplayImportedTrack = {
    id: raw.id.trim(),
    pluginId: raw.pluginId.trim(),
    sceneId,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'Track',
    role: typeof raw.role === 'string' ? raw.role : null,
    contentType,
    volume: clamp(typeof raw.volume === 'number' ? raw.volume : 0.8, 0, 2, 0.8),
    pan: clamp(typeof raw.pan === 'number' ? raw.pan : 0, -1, 1, 0),
    muted: raw.muted === true,
    soloed: raw.soloed === true,
  };
  if (isPlainObject(raw.meta)) track.meta = raw.meta;
  return track;
}

function readStoreEntries(bytes: Uint8Array): { ok: true; entries: Map<string, string> } | { ok: false; error: string } {
  if (!(bytes instanceof Uint8Array) || bytes.length < 22) {
    return { ok: false, error: 'Archive is empty or truncated' };
  }
  if (bytes.length > MAX_ARCHIVE_BYTES) {
    return { ok: false, error: 'Archive exceeds maximum supported size' };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dec = new TextDecoder('utf-8', { fatal: false });
  const entries = new Map<string, string>();
  let offset = 0;
  let count = 0;

  while (offset + 4 <= bytes.length) {
    const sig = view.getUint32(offset, true);
    if (sig === 0x02014b50 || sig === 0x06054b50) {
      // Reached central directory / EOCD cleanly.
      break;
    }
    if (sig !== 0x04034b50) {
      return { ok: false, error: 'Corrupt ZIP local file header signature' };
    }
    if (offset + 30 > bytes.length) {
      return { ok: false, error: 'Truncated ZIP local file header' };
    }
    count += 1;
    if (count > MAX_ENTRIES) {
      return { ok: false, error: 'Archive contains too many entries' };
    }
    const flags = view.getUint16(offset + 6, true);
    if ((flags & 0x08) !== 0) {
      return { ok: false, error: 'Unsupported ZIP data descriptor (GPBF bit 3)' };
    }
    const method = view.getUint16(offset + 8, true);
    if (method !== 0) {
      return { ok: false, error: `Unsupported ZIP compression method (${method}); expected STORE (0)` };
    }
    const expectedCrc = view.getUint32(offset + 14, true);
    const compSize = view.getUint32(offset + 18, true);
    const uncompSize = view.getUint32(offset + 22, true);
    if (compSize !== uncompSize) {
      return { ok: false, error: 'Mismatched STORE entry sizes' };
    }
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > bytes.length) {
      return { ok: false, error: 'Truncated ZIP entry payload' };
    }
    const name = dec.decode(bytes.subarray(nameStart, nameStart + nameLen));
    if (!isSafeEntryName(name)) {
      return { ok: false, error: `Unsafe ZIP entry name: ${name}` };
    }
    if (entries.has(name)) {
      return { ok: false, error: `Duplicate ZIP entry name: ${name}` };
    }
    const payload = bytes.subarray(dataStart, dataEnd);
    if (crc32(payload) !== expectedCrc) {
      return { ok: false, error: `CRC32 mismatch for entry: ${name}` };
    }
    entries.set(name, dec.decode(payload));
    offset = dataEnd;
  }

  if (entries.size === 0) {
    return { ok: false, error: 'Archive contains no entries' };
  }
  return { ok: true, entries };
}

export function parseSasplayZip(bytes: Uint8Array): ParseSasplayResult {
  const read = readStoreEntries(bytes);
  if (!read.ok) return read;

  const projectRaw = read.entries.get('project.json');
  if (!projectRaw) {
    return { ok: false, error: 'Archive missing project.json' };
  }

  let parsedProject: unknown;
  try {
    parsedProject = JSON.parse(projectRaw);
  } catch {
    return { ok: false, error: 'Invalid JSON in project.json' };
  }
  if (!isPlainObject(parsedProject)) {
    return { ok: false, error: 'project.json must be a JSON object' };
  }

  let manifest: Record<string, unknown> | null = null;
  const manifestRaw = read.entries.get('manifest.json');
  if (manifestRaw) {
    try {
      const m: unknown = JSON.parse(manifestRaw);
      if (isPlainObject(m)) manifest = m;
    } catch {
      manifest = null;
    }
  }

  const projectId = isSafeKey(parsedProject.id) ? parsedProject.id.trim() : `import-${Date.now()}`;
  const projectName =
    typeof parsedProject.name === 'string' && parsedProject.name.trim()
      ? parsedProject.name.trim()
      : 'Imported Studio Project';
  const bpm = clampEngineBpm(parsedProject.bpm);
  const beatsPerBar = Math.round(
    clamp(typeof parsedProject.beatsPerBar === 'number' ? parsedProject.beatsPerBar : 4, 1, 32, 4),
  );

  const scenes: BrowserSceneRecord[] = [];
  if (Array.isArray(parsedProject.scenes)) {
    for (const rawScene of parsedProject.scenes) {
      const clean = sanitizeScene(rawScene);
      if (clean) scenes.push(clean);
    }
  }

  const activeSceneId =
    isSafeKey(parsedProject.activeSceneId)
      ? parsedProject.activeSceneId.trim()
      : scenes[0]?.id ?? null;

  const fallbackSceneId = activeSceneId ?? 'scene-1';
  const tracks: SasplayImportedTrack[] = [];
  if (Array.isArray(parsedProject.tracks)) {
    for (const rawTrack of parsedProject.tracks) {
      const clean = sanitizeTrack(rawTrack, fallbackSceneId);
      if (clean) tracks.push(clean);
    }
  }

  const drumPattern = Array.isArray(parsedProject.drumPattern)
    ? parsedProject.drumPattern.map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0))
    : [];

  const activeScene = scenes.find((s) => s.id === activeSceneId) ?? scenes[0];
  const key = sanitizeKey(parsedProject.key) ?? activeScene?.key;
  const chords = sanitizeChords(parsedProject.chords) ?? activeScene?.chords;

  return {
    ok: true,
    project: {
      manifest,
      projectId,
      projectName,
      bpm,
      beatsPerBar,
      ...(key ? { key } : {}),
      ...(chords ? { chords } : {}),
      activeSceneId,
      scenes,
      tracks,
      drumPattern,
    },
  };
}

export function restoreSasplayProject(
  project: ParsedSasplayProject,
  opts: {
    storage?: StorageLike;
    pluginStore?: BrowserPluginStateStore;
  } = {},
): { success: boolean; error?: string; scenesRestored: number; tracksRestored: number } {
  const scenesMap: Record<string, BrowserSceneRecord> = Object.create(null);
  for (const scene of project.scenes) {
    if (isSafeKey(scene.id)) {
      scenesMap[scene.id] = { ...scene };
    }
  }
  const state: BrowserProjectState = {
    projectId: project.projectId,
    bpm: project.bpm,
    beatsPerBar: project.beatsPerBar,
    activeSceneId: project.activeSceneId,
    scenes: scenesMap,
    updatedAt: new Date().toISOString(),
  };
  const saved = saveProjectState(state, opts.storage);
  if (!saved.success) {
    return { success: false, error: saved.error, scenesRestored: 0, tracksRestored: 0 };
  }

  let tracksRestored = 0;
  if (opts.pluginStore) {
    for (const t of project.tracks) {
      opts.pluginStore.addTrack(
        t.pluginId,
        {
          id: t.id,
          sceneId: t.sceneId,
          name: t.name,
          role: t.role,
          contentType: t.contentType,
          volume: t.volume,
          pan: t.pan,
          muted: t.muted,
          soloed: t.soloed,
          ...(t.meta ? { meta: t.meta } : {}),
        },
        t.sceneId,
      );
      tracksRestored += 1;
    }
  }

  return {
    success: true,
    scenesRestored: project.scenes.length,
    tracksRestored,
  };
}
