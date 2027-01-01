/**
 * Reads a song saved by Studio on the Web (a .sasplay file): an uncompressed ZIP with a project.json. Pure, for every
 * host: bytes in, a checked song or one sentence of refusal out. It writes nothing. Values out of range are brought into
 * it, unknown fields are left out, and a damaged file is refused whole.
 */
import { validateDoc, type ArrangementDoc } from '@signalsandsorcery/arranger-contract';
import { clampSceneBars } from '../utils/bars-clamp';
import { clampEngineBpm } from '../utils/bpm-clamp';
import { uniqueBrowserId } from '../utils/browser-ids';
import { crc32 } from '../utils/crc32';
import { UNSAFE_OBJECT_KEYS } from '../utils/safe-object-keys';
import { SLIDER_UNITY } from '../utils/volume-conversion';
import type { AnimationSpec } from '../types/plugin-sdk.types';
import { readSasplayMidi, type SasplayMidiClip } from './midi';
import { toPanelBus, toSceneLevelDb, type BrowserPanelBus } from './panel-bus';
import { toPanelFxChain } from './panel-fx';
import { readRowFields, type SasplayRowFields } from './rows';
import { openedAudio } from './track-audio';

export interface BrowserSceneRecord {
  id: string;
  name?: string;
  color?: string;
  genre?: string;
  contractPrompt?: string;
  key?: { tonic: string; mode: string };
  chords?: string[];
  extractionAudit?: Record<string, unknown>;
  bars?: number;
  timeSignature?: string;
  frozen?: boolean;
  anchorMix?: Record<string, unknown>;
  /** Each panel's mix bus in this scene, by panel id. A panel without one has a neutral bus. */
  panelBuses?: Record<string, BrowserPanelBus>;
  /** The scene's own fader. 0 dB when unset. */
  levelDb?: number;
  /** What Animate does to the scene's tracks. In this browser only: a saved song file does not hold it. */
  animations?: AnimationSpec[];
  /** Transition-as-scene metadata. Present when `sceneType === 'transition'`. */
  sceneType?: 'scene' | 'transition';
  transitionFromSceneId?: string | null;
  transitionToSceneId?: string | null;
  updatedAt: string;
}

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

// A playable song bundle (the player's .sasplay: manifest.json with an integer proposalVersion and no
// project.json) is a different kind of file, not a broken project. Name it so the user is not sent looking for a
// missing project.json.
export const PLAYABLE_SONG_MESSAGE =
  'This file is a playable song for the player, not a Studio project, so Studio cannot open it.';

/** What the user reads, with the fault for whoever has to find it. */
const damaged = (fault: string): { ok: false; error: string } => ({ ok: false, error: `This song file is damaged, so it was not opened. (${fault})` });
const repacked = (fault: string): { ok: false; error: string } =>
  ({ ok: false, error: `Another program packed this song file again, so it cannot be read. Open the original file. (${fault})` });
const notASong = (fault: string): { ok: false; error: string } => ({ ok: false, error: `This file is not a song saved by Studio. (${fault})` });

function isPlayableSongManifest(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const m: unknown = JSON.parse(raw);
    if (!isPlainObject(m)) return false;
    if (Number.isInteger(m.proposalVersion)) return true;
    return typeof m.protocolVersion === 'string' && /^1\.\d+(?:\.\d+)?$/.test(m.protocolVersion) && Array.isArray(m.nodes);
  } catch {
    return false;
  }
}

function isSafeEntryName(name: string): boolean {
  if (!name || name.startsWith('/') || name.includes('\\') || name.includes('\0')) return false;
  if (name.endsWith(' ') || name.endsWith('.')) return false;
  return !name.split('/').some((seg) => seg === '..' || seg === '');
}

export function isSafeKey(key: unknown): key is string {
  if (typeof key !== 'string') return false;
  const trimmed = key.trim();
  return trimmed.length > 0 && !UNSAFE_KEYS.has(trimmed);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** No song is nested this deeply. More is damage, and would end whatever walks through it with a full stack. */
const DEEPEST = 64;
const deeperThan = (value: unknown, levels: number): boolean =>
  value !== null && typeof value === 'object' && (levels === 0 || Object.values(value).some((one) => deeperThan(one, levels - 1)));

/** A clip without a list of layers plays all of them. The list is there for everyone who reads the arrangement. */
function withLayers(doc: ArrangementDoc): ArrangementDoc {
  return {
    ...doc,
    variants: Object.fromEntries(Object.entries(doc.variants).map(([id, one]) => [id, isPlainObject(one.layers) ? one : { ...one, layers: {} }])) as ArrangementDoc['variants'],
  };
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
  if (
    raw.sceneType === 'transition' &&
    isSafeKey(raw.transitionFromSceneId) &&
    isSafeKey(raw.transitionToSceneId)
  ) {
    out.sceneType = 'transition';
    out.transitionFromSceneId = raw.transitionFromSceneId.trim();
    out.transitionToSceneId = raw.transitionToSceneId.trim();
  }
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
    return damaged('it is empty or cut short');
  }
  if (bytes.length > MAX_ARCHIVE_BYTES) {
    return { ok: false, error: 'This song file is larger than 32 MB, so it was not opened.' };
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
      return entries.size === 0 ? notASong('no ZIP archive') : damaged('ZIP header');
    }
    if (offset + 30 > bytes.length) {
      return damaged('it is cut short');
    }
    count += 1;
    if (count > MAX_ENTRIES) {
      return notASong('too many files in it');
    }
    const flags = view.getUint16(offset + 6, true);
    if ((flags & 0x08) !== 0) {
      return repacked('ZIP data descriptor');
    }
    const method = view.getUint16(offset + 8, true);
    if (method !== 0) {
      return repacked(`ZIP method ${method}`);
    }
    const expectedCrc = view.getUint32(offset + 14, true);
    const compSize = view.getUint32(offset + 18, true);
    const uncompSize = view.getUint32(offset + 22, true);
    if (compSize !== uncompSize) {
      return damaged('ZIP sizes');
    }
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > bytes.length) {
      return damaged('it is cut short');
    }
    const name = dec.decode(bytes.subarray(nameStart, nameStart + nameLen));
    if (!isSafeEntryName(name)) {
      return damaged('a file name in it');
    }
    if (entries.has(name)) {
      return damaged(`duplicate ${name}`);
    }
    const payload = bytes.subarray(dataStart, dataEnd);
    if (crc32(payload) !== expectedCrc) {
      return damaged(`CRC32 of ${name}`);
    }
    entries.set(name, dec.decode(payload));
    offset = dataEnd;
  }

  if (entries.size === 0) {
    return notASong('an empty ZIP archive');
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
    return notASong('no project.json');
  }

  let parsedProject: unknown;
  try {
    parsedProject = JSON.parse(projectRaw);
  } catch {
    return damaged('project.json is no JSON');
  }
  if (!isPlainObject(parsedProject)) {
    return damaged('project.json holds no project');
  }
  if (deeperThan(parsedProject, DEEPEST)) return damaged('project.json is nested too deeply');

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

  // The first Web files have no list of tracks. A list that is something else is damage.
  const [rawScenes, rawTracks] = [parsedProject.scenes ?? [], parsedProject.tracks ?? []];
  if (!Array.isArray(rawScenes) || !Array.isArray(rawTracks)) return damaged('the list of scenes or tracks');
  const scenes: BrowserSceneRecord[] = [];
  const sceneIds = new Set<string>();
  for (const rawScene of rawScenes) {
    const clean = sanitizeScene(rawScene);
    if (!clean) continue;
    if (sceneIds.has(clean.id)) return damaged('duplicate scene');
    sceneIds.add(clean.id);
    scenes.push(clean);
  }
  for (const scene of scenes) {
    if (scene.sceneType !== 'transition') continue;
    if (
      !scene.transitionFromSceneId ||
      !scene.transitionToSceneId ||
      !sceneIds.has(scene.transitionFromSceneId) ||
      !sceneIds.has(scene.transitionToSceneId)
    ) {
      delete scene.sceneType;
      delete scene.transitionFromSceneId;
      delete scene.transitionToSceneId;
    }
  }

  const requested = isSafeKey(parsedProject.activeSceneId) ? parsedProject.activeSceneId.trim() : null;
  const activeSceneId = requested && sceneIds.has(requested) ? requested : scenes[0]?.id ?? null;

  const fallbackSceneId = activeSceneId ?? 'scene-1';
  const tracks: SasplayImportedTrack[] = [];
  const trackIds = new Set<string>();
  for (const rawTrack of rawTracks) {
    const clean = sanitizeTrack(rawTrack, fallbackSceneId);
    if (isPlainObject(rawTrack) && rawTrack.midiClip !== undefined) {
      // A clip belongs to exactly one track. Reject ambiguous composite keys
      // and damaged notes before replacing any part of the active document.
      if (!clean || !isSafeKey(rawTrack.sceneId) || !sceneIds.has(clean.sceneId) ||
          [clean.pluginId, clean.sceneId, clean.id].some(id => id.includes('::'))) {
        return damaged('a track with notes has no place');
      }
      const midiClip = readSasplayMidi(rawTrack.midiClip);
      if (!midiClip) return damaged('the MIDI notes of a track');
      clean.midiClip = midiClip;
    }
    if (!clean) continue;
    if (trackIds.has(clean.id)) return damaged('duplicate track');
    trackIds.add(clean.id);
    tracks.push(clean);
  }

  dropBrokenAltGroups(tracks);

  const { arrangement } = parsedProject;
  if (arrangement != null && !isProjectArrangement(arrangement, projectId)) {
    return damaged('the arrangement');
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
      ...(arrangement ? { arrangement: withLayers(arrangement) } : {}),
    },
  };
}
