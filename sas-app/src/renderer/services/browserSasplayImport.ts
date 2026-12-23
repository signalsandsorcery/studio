// Pure-TS .sasplay STORE ZIP importer & restorer (zero external npm dependencies).
// Mirrors browserSasplayExport.ts: reads uncompressed (method 0) ZIP entries,
// validates schema/bounds safely (no prototype-pollution keys), and restores
// project scenes + plugin tracks into browser storage.

import { openedAudio } from './browserSamples';
import { SLIDER_UNITY } from '../../shared/utils/volume-conversion';
import { toPanelBus, toSceneLevelDb } from './browserMixer';
import { toPanelFxChain } from './browserPanelFx';
import { validateDoc, type ArrangementDoc } from '@signalsandsorcery/arranger-contract';
import { crc32 } from '../../shared/utils/crc32';
import { clampEngineBpm } from '../../shared/utils/bpm-clamp';
import { clampSceneBars } from '../../shared/utils/bars-clamp';
import type { BrowserPluginStateStore, BrowserPluginTrack } from './browserPluginState';
import { readSasplayMidi, type SasplayMidiClip } from './browserSasplayMidi';
import { readRowFields, rowValues, type SasplayRowFields } from './browserSasplayRows';
import {
  saveProjectState,
  type BrowserProjectState,
  type BrowserSceneRecord,
  type StorageLike,
} from './browserProjectPersistence';
import { UNSAFE_OBJECT_KEYS } from '../../shared/utils/safe-object-keys';
import { uniqueBrowserId } from './browserIds';

const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 64;
const UNSAFE_KEYS = UNSAFE_OBJECT_KEYS;
const TIME_SIGNATURE_RE = /^\d+\/\d+$/;

export interface SasplayImportedTrack extends SasplayRowFields {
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
  /** The track's place in a group of alternatives. */
  altGroupId?: string;
  altGroupOrder?: number;
  meta?: Record<string, unknown>;
  midiClip?: SasplayMidiClip;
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
  arrangement?: ArrangementDoc;
}

export type ParseSasplayResult =
  | { ok: true; project: ParsedSasplayProject }
  | { ok: false; error: string; code?: 'PLAYABLE_SONG' };

// #683 (Q-W2): a playable song bundle (the player's .sasplay: manifest.json with an integer proposalVersion and no
// project.json) is a different kind of file, not a broken project. Name it so the user is not sent looking for a
// missing project.json.
export const PLAYABLE_SONG_MESSAGE =
  'This file is a playable song for the player, not a Studio project, so Studio cannot open it.';

function isPlayableSongManifest(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const m: unknown = JSON.parse(raw);
    return isPlainObject(m) && Number.isInteger(m.proposalVersion);
  } catch {
    return false;
  }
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

function isProjectArrangement(value: unknown, projectId: string): value is ArrangementDoc {
  return isPlainObject(value) && value.projectId === projectId && validateDoc(value).length === 0;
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

/** The scene colours a file may set: #rgb or #rrggbb. */
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

function sanitizeScene(raw: unknown): BrowserSceneRecord | null {
  if (!isPlainObject(raw) || !isSafeKey(raw.id)) return null;
  const out: BrowserSceneRecord = {
    id: raw.id.trim(),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
  };
  if (typeof raw.name === 'string') out.name = raw.name;
  if (typeof raw.color === 'string' && HEX_COLOR_RE.test(raw.color.trim())) out.color = raw.color.trim();
  if (typeof raw.genre === 'string') out.genre = raw.genre;
  if (typeof raw.contractPrompt === 'string') out.contractPrompt = raw.contractPrompt;
  const key = sanitizeKey(raw.key);
  if (key) out.key = key;
  const chords = sanitizeChords(raw.chords);
  if (chords) out.chords = chords;
  else if (Array.isArray(raw.chords) && raw.chords.length === 0) out.chords = []; // cleared: not the default progression
  if (typeof raw.bars === 'number') out.bars = clampSceneBars(raw.bars);
  if (typeof raw.timeSignature === 'string' && TIME_SIGNATURE_RE.test(raw.timeSignature.trim())) {
    out.timeSignature = raw.timeSignature.trim();
  }
  if (typeof raw.frozen === 'boolean') out.frozen = raw.frozen;
  if (isPlainObject(raw.extractionAudit)) out.extractionAudit = raw.extractionAudit;
  if (isPlainObject(raw.anchorMix)) out.anchorMix = raw.anchorMix;
  if (typeof raw.levelDb === 'number') out.levelDb = toSceneLevelDb(raw.levelDb);
  if (isPlainObject(raw.panelBuses)) {
    out.panelBuses = Object.fromEntries(
      Object.entries(raw.panelBuses).filter(([id]) => isSafeKey(id)).map(([id, bus]) => [id, toPanelBus(bus)]),
    );
  }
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
    volume: clamp(typeof raw.volume === 'number' ? raw.volume : SLIDER_UNITY, 0, 1, SLIDER_UNITY),
    pan: clamp(typeof raw.pan === 'number' ? raw.pan : 0, -1, 1, 0),
    muted: raw.muted === true,
    soloed: raw.soloed === true,
  };
  if (isPlainObject(raw.meta)) {
    const { fx: rawFx, ...meta } = raw.meta;
    const fx = toPanelFxChain(rawFx);
    track.meta = { ...meta, ...(fx.length > 0 ? { fx } : {}), ...(meta.audio === undefined ? {} : { audio: openedAudio(meta.audio) }) };
  }
  if (isSafeKey(raw.altGroupId) && Number.isSafeInteger(raw.altGroupOrder) && (raw.altGroupOrder as number) >= 0) {
    track.altGroupId = raw.altGroupId.trim();
    track.altGroupOrder = raw.altGroupOrder as number;
  }
  Object.assign(track, readRowFields(raw));
  return track;
}

/** A group belongs to one panel in one scene and has two alternatives or more. What is left of any other is ungrouped. */
function dropBrokenAltGroups(tracks: SasplayImportedTrack[]): void {
  const groupOf = (t: SasplayImportedTrack): string => JSON.stringify([t.pluginId, t.sceneId, t.altGroupId]);
  const orders = new Map<string, Set<number>>();
  for (const t of tracks) {
    if (t.altGroupId === undefined || t.altGroupOrder === undefined) continue;
    orders.set(groupOf(t), (orders.get(groupOf(t)) ?? new Set()).add(t.altGroupOrder));
  }
  for (const t of tracks) {
    if (t.altGroupId === undefined || (orders.get(groupOf(t))?.size ?? 0) >= 2) continue;
    delete t.altGroupId;
    delete t.altGroupOrder;
  }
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
    if (isPlayableSongManifest(read.entries.get('manifest.json'))) {
      return { ok: false, code: 'PLAYABLE_SONG', error: PLAYABLE_SONG_MESSAGE };
    }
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

  const projectId = isSafeKey(parsedProject.id) ? parsedProject.id.trim() : uniqueBrowserId(`import-${Date.now()}`);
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

  const sceneIds = new Set(scenes.map(scene => scene.id));
  const requested = isSafeKey(parsedProject.activeSceneId) ? parsedProject.activeSceneId.trim() : null;
  const activeSceneId = requested && sceneIds.has(requested) ? requested : scenes[0]?.id ?? null;

  const fallbackSceneId = activeSceneId ?? 'scene-1';
  const tracks: SasplayImportedTrack[] = [];
  const trackIds = new Set<string>();
  if (Array.isArray(parsedProject.tracks)) {
    for (const rawTrack of parsedProject.tracks) {
      const clean = sanitizeTrack(rawTrack, fallbackSceneId);
      if (isPlainObject(rawTrack) && rawTrack.midiClip !== undefined) {
        // A clip belongs to exactly one track. Reject ambiguous composite keys
        // and damaged notes before replacing any part of the active document.
        if (!clean || !isSafeKey(rawTrack.sceneId) || !sceneIds.has(clean.sceneId) ||
            [clean.pluginId, clean.sceneId, clean.id].some(id => id.includes('::'))) {
          return { ok: false, error: 'Invalid MIDI track identity' };
        }
        const midiClip = readSasplayMidi(rawTrack.midiClip);
        if (!midiClip) return { ok: false, error: 'Invalid MIDI clip' };
        clean.midiClip = midiClip;
      }
      if (!clean) continue;
      if (trackIds.has(clean.id)) return { ok: false, error: 'Duplicate track ID' };
      trackIds.add(clean.id);
      tracks.push(clean);
    }
  }

  dropBrokenAltGroups(tracks);

  const { arrangement } = parsedProject;
  if (arrangement != null && !isProjectArrangement(arrangement, projectId)) {
    return { ok: false, error: 'Invalid arrangement for this project' };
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
      ...(arrangement ? { arrangement } : {}),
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
    ...(project.arrangement ? { arrangement: project.arrangement } : {}),
    updatedAt: new Date().toISOString(),
  };

  // Stage all rows and clips as one replacement. Appending individual tracks
  // leaks the previous project's notes when scene or track IDs coincide.
  const store = opts.pluginStore;
  const previous = store?.snapshot();
  if (store) {
    const tracks: BrowserPluginTrack[] = [];
    const kv: Record<string, unknown> = Object.create(null);
    for (const { midiClip, rowOrder: _place, voice: _voice, fade: _fade, crossfade: _crossfade, ...track } of project.tracks) {
      tracks.push({
        ...track, dbId: track.id, altGroupId: track.altGroupId ?? null, altGroupOrder: track.altGroupOrder ?? null,
        createdAt: state.updatedAt, updatedAt: state.updatedAt,
      });
      if (midiClip) kv[store.kvKey(track.pluginId, track.sceneId, `track:${track.id}:midi`)] = midiClip;
    }
    Object.assign(kv, rowValues(project.tracks, (...key) => store.kvKey(...key)));
    const applied = store.replaceSnapshot({ tracks, kv });
    if (!applied.success) {
      return { success: false, error: applied.error, scenesRestored: 0, tracksRestored: 0 };
    }
  }
  const saved = saveProjectState(state, opts.storage);
  if (!saved.success) {
    if (store && previous && !store.replaceSnapshot(previous).success) {
      return { success: false, error: 'Import failed and could not restore tracks', scenesRestored: 0, tracksRestored: 0 };
    }
    return { success: false, error: saved.error, scenesRestored: 0, tracksRestored: 0 };
  }

  return {
    success: true,
    scenesRestored: project.scenes.length,
    tracksRestored: store ? project.tracks.length : 0,
  };
}
