/**
 * A song saved by Studio on the Web (a .sasplay file), as the edits that make the same song in a NEW desktop project.
 * Pure: no file, no database, no engine. It never names an id of the file in what it returns, so nothing it makes can
 * be mistaken for a track or a scene of another project.
 *
 * The caller makes an empty project, then, in this order:
 *   1. submits `setup`, then each of `scenes` (one `scene.insert` holds a scene with its buses, tracks and notes);
 *   2. writes `prompts` (writeCoreSceneContract) and `panelData` (the panel data port, one write each);
 *   3. adds `arrangement` with the new project's id in `projectId` (`arrangement.insert`, never in a batch);
 *   4. makes each of `panelCalls` as the panel that owns it does (ducking, Motion, a track's volume curve), once the
 *      notes and the tempo are there: ducking follows the kicks it finds;
 *   5. loads an instrument for each of `instruments`, activates `activeSceneId`, and shows `left` to the musician.
 *
 * What the file holds and a desktop project has no place for is never dropped in silence: it is in `left`.
 */
import { randomUUID } from 'crypto';
import type { ArrangementDoc } from '@signalsandsorcery/arranger-contract';
import type { CrossfadeMeta } from '../../shared/transition/crossfade-meta';
import type { FadeMeta } from '../../shared/transition/fade-meta';
import { toDuck, toMotion } from '../../shared/sasplay/panel-shape';
import { panelLabel } from './arranger/arrangement-export-plan';
import { toVolumeLane } from '../../shared/sasplay/volume-lane';
import { stripControlChars } from '../../shared/utils/sanitize-text';
import { tryParseTimeSignature } from '../../shared/utils/time-signature';
import { DB_MAX, DB_MIN, sliderToDb } from '../../shared/utils/volume-conversion';
import { remapArrangementDoc } from './arranger/arrangement-remap';
import { CHORD_ROOT, coreChordsFromLegacy, coreKeyFromLegacy, sceneSlots, type LegacyChordEntry } from './core-chords';
import { TICKS_PER_QUARTER, type CoreMeter, type CoreNote } from './core-document';
import type { CoreIntent } from './core-intents';
import { META_REGISTRY } from './core-meta';

export interface WebSongTrack {
  id: string;
  pluginId: string;
  sceneId: string;
  name: string;
  role: string | null;
  contentType: 'midi' | 'sample' | 'audio';
  /** The fader's place, 0 to 1. */
  volume: number;
  pan: number;
  muted: boolean;
  soloed: boolean;
  altGroupId?: string;
  altGroupOrder?: number;
  meta?: Record<string, unknown>;
  midiClip?: { notes: ReadonlyArray<{ pitch: number; startBeat: number; durationBeats: number; velocity: number; channel?: number }> };
  rowOrder?: number;
  voice?: { family: string; groupId: string; voiceIndex: number; label: string; partition?: string; role?: string };
  fade?: FadeMeta;
  crossfade?: CrossfadeMeta;
}

export interface WebSongScene {
  id: string;
  name?: string;
  color?: string;
  genre?: string;
  contractPrompt?: string;
  key?: { tonic: string; mode: string };
  /** One chord a beat, as `root:quality`; `-` is none. */
  chords?: readonly string[];
  bars?: number;
  timeSignature?: string;
  frozen?: boolean;
  levelDb?: number;
  panelBuses?: Record<string, { volumeDb: number; muted: boolean; soloed: boolean; fx?: readonly unknown[]; duck?: unknown; motion?: unknown }>;
}

/** What the Web's reader of the file answers (parseSasplayZip), less the fields nothing here uses. */
export interface WebSong {
  projectName: string;
  bpm: number;
  beatsPerBar: number;
  activeSceneId: string | null;
  scenes: readonly WebSongScene[];
  tracks: readonly WebSongTrack[];
  arrangement?: ArrangementDoc;
}

export type WebSongLeftKind = 'sound' | 'effects' | 'shape' | 'audio' | 'frozen' | 'channel' | 'chords' | 'alternatives' | 'other';

export interface WebSongLeft {
  kind: WebSongLeftKind;
  /** One sentence for the musician. */
  message: string;
  /** The tracks or scenes it is about, by name. */
  names: string[];
}

export interface WebSongPanelCall {
  pluginId: string;
  sceneId: string;
  method: 'setPanelBusSidechain' | 'setPanelBusMotion' | 'setTrackVolumeAutomation';
  args: unknown[];
  /** What the musician reads when it did not come across. */
  what: string;
}

export interface WebSongPlan {
  name: string;
  setup: CoreIntent[];
  scenes: CoreIntent[];
  activeSceneId: string;
  prompts: Array<{ sceneId: string; prompt: string }>;
  panelData: Array<{ pluginId: string; sceneId: string; key: string; value: unknown }>;
  panelCalls: WebSongPanelCall[];
  /** `projectId` is empty: the caller writes the new project's. */
  arrangement: ArrangementDoc | null;
  /** Tracks with notes and no instrument yet. `webSound` is the Web's own name for the sound it played. */
  instruments: Array<{ trackId: string; sceneId: string; pluginId: string; webSound: string | null }>;
  left: WebSongLeft[];
}

export type WebSongPlanResult = { ok: true; plan: WebSongPlan } | { ok: false; error: string };

/** core-host-methods.ts PANEL_TRACK_ORDER_KEY; that module brings the whole host with it. */
const PANEL_TRACK_ORDER_KEY = 'panelTrackOrder';

/** The core's own limits. A song past one is refused before a project is made, never cut. */
const MAX_SCENES = 128;
const MAX_TRACKS = 512;
const MAX_BUSES = 128;
const MAX_NOTES = 65_536;
const MAX_ALT_GROUPS = 32;
const MAX_ALT_ORDER = 1023;
const MAX_BARS = 256;
const TICK_END = 2 ** 32;
const NAME_BYTES = 256;
const TEXT_BYTES = 64;

const LEFT_MESSAGE: Record<WebSongLeftKind, string> = {
  sound: 'The Web\'s built-in sounds are not in the desktop app. These tracks play its default instrument: choose a sound for each.',
  effects: 'The Web\'s built-in effects are not in the desktop app. These tracks and panels play without theirs: add effects again there.',
  shape: 'Ducking, Motion or a volume curve could not be read here. Set it again.',
  audio: 'The file holds no audio. These loop and audio tracks were left out: add them again from your own files.',
  frozen: 'These scenes were frozen on the Web. They open unfrozen and play live.',
  channel: 'The desktop app keeps no MIDI channels. The notes of these tracks are all there, without their channel.',
  chords: 'Some chords of these scenes could not be read and were left out.',
  alternatives: 'These tracks were alternatives in a group the desktop app cannot hold. They play as ordinary tracks.',
  other: 'These could not be read and were left out.',
};

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));
const levelOf = (db: number | undefined): number => (typeof db === 'number' && Number.isFinite(db) ? clamp(db, DB_MIN, DB_MAX) : 0);

/** Text the core takes: no control characters, cut at whole characters to `bytes` of UTF-8. */
function text(raw: string | null | undefined, bytes: number): string {
  let out = '';
  let used = 0;
  for (const ch of stripControlChars(raw ?? '').trim()) {
    used += Buffer.byteLength(ch, 'utf8');
    if (used > bytes) break;
    out += ch;
  }
  return out;
}

function meterOf(signature: string | undefined, fallback: CoreMeter): CoreMeter {
  const m = tryParseTimeSignature(signature);
  return m && m.num >= 1 && m.num <= 32 && [2, 4, 8, 16].includes(m.den) ? { num: m.num, den: m.den } : fallback;
}

/** `A:min7`, `Bb` or `F#:maj7`; null when it names no chord. */
function chordAt(symbol: string, position: number): LegacyChordEntry | null {
  const m = /^([A-G](?:#|b)?):?(.*)$/.exec(symbol.trim());
  return m && CHORD_ROOT.test(m[1]) ? { root: m[1], quality: m[2] === '' ? 'maj' : m[2], position } : null;
}

function harmonyOf(scene: WebSongScene, lengthBars: number, meter: CoreMeter): { values: Record<string, unknown>; lost: boolean } {
  const key = coreKeyFromLegacy(scene.key);
  const values: Record<string, unknown> = { key: key.ok && key.key ? { ...key.key } : null };
  const symbols = scene.chords ?? [];
  const slots = sceneSlots(lengthBars, meter);
  // One chord a bar is the short form; the Web itself reads it so.
  const each = symbols.length === lengthBars && symbols.length !== slots ? meter.num : 1;
  const entries: LegacyChordEntry[] = [];
  let lost = !key.ok;
  symbols.forEach((symbol, i) => {
    if (symbol.trim() === '-' || symbol.trim() === '') return;
    for (let beat = 0; beat < each; beat++) {
      const entry = chordAt(symbol, i * each + beat);
      const one = entry && coreChordsFromLegacy({ key: null, chords: [entry] }, { lengthBars, meter });
      if (entry && one && one.ok && one.dropped.length === 0) entries.push(entry);
      else lost = true;
    }
  });
  const all = coreChordsFromLegacy({ key: null, chords: entries }, { lengthBars, meter });
  if (all.ok) values.chords = { locked: false, seed: null, segments: all.chords.segments.map((s) => ({ ...s })) };
  else lost = true;
  return { values, lost };
}

function notesOf(track: WebSongTrack): CoreNote[] {
  return (track.midiClip?.notes ?? []).map((n) => {
    const start = Math.round(n.startBeat * TICKS_PER_QUARTER);
    return {
      start,
      dur: Math.max(1, Math.round(n.durationBeats * TICKS_PER_QUARTER)),
      pitch: n.pitch,
      vel: clamp(Math.round(n.velocity), 1, 127),
    };
  });
}

/** Every text that is one of the file's ids, as the new id; one that names something left out is emptied. */
function remapIds<T extends object>(value: T, idKeys: readonly string[], ids: ReadonlyMap<string, string>): T {
  return Object.fromEntries(Object.entries(value).map(([key, v]) =>
    [key, idKeys.includes(key) && typeof v === 'string' ? ids.get(v) ?? '' : v])) as T;
}

/**
 * The document without the scenes and tracks that were left out, so that every id in it is one of the project's. A
 * clip's chosen alternatives are kept by group, so they follow `groups`: each scene's groups, old id to new.
 */
function keepCarried(
  doc: ArrangementDoc, scenes: ReadonlyMap<string, string>, tracks: ReadonlyMap<string, string>,
  groups: ReadonlyMap<string, ReadonlyMap<string, string>>,
): ArrangementDoc {
  const only = <V>(record: Record<string, V>, keep: (key: string, value: V) => boolean): Record<string, V> =>
    Object.fromEntries(Object.entries(record).filter(([key, value]) => keep(key, value)));
  const variants = Object.fromEntries(Object.entries(doc.variants)
    .filter(([, v]) => scenes.has(String(v.sceneId)))
    .map(([id, v]) => [id, { ...v, layers: only(v.layers, (track) => tracks.has(track)) }]));
  const instances = Object.fromEntries(Object.entries(doc.instances)
    .filter(([, i]) => String(i.variantId) in variants)
    .map(([id, i]) => {
      if (!i.altPicks) return [id, i];
      const now = groups.get(String(variants[String(i.variantId)].sceneId));
      return [id, { ...i, altPicks: Object.fromEntries(Object.entries(i.altPicks).flatMap(([g, order]) => (now?.has(g) ? [[now.get(g), order]] : []))) }];
    }));
  return {
    ...doc,
    variants,
    instances,
    ...(doc.trackStates ? { trackStates: only(doc.trackStates, (id) => tracks.has(id)) } : {}),
    ...(doc.sceneGains ? { sceneGains: only(doc.sceneGains, (id) => scenes.has(id)) } : {}),
    ...(doc.layout ? {
      layout: {
        ...(doc.layout.sceneOrder ? { sceneOrder: doc.layout.sceneOrder.filter((id) => scenes.has(String(id))) } : {}),
        ...(doc.layout.trackOrder ? {
          trackOrder: Object.fromEntries(Object.entries(doc.layout.trackOrder)
            .filter(([id]) => scenes.has(id))
            .map(([id, list]) => [id, list.filter((track) => tracks.has(String(track)))])),
        } : {}),
      },
    } : {}),
  } as ArrangementDoc;
}

export function planWebSongImport(song: WebSong, newId: () => string = randomUUID): WebSongPlanResult {
  const left = new Map<WebSongLeftKind, string[]>();
  const leave = (kind: WebSongLeftKind, name: string): void => {
    const names = left.get(kind);
    if (names) names.push(name);
    else left.set(kind, [name]);
  };

  const sceneIds = new Map(song.scenes.map((scene) => [scene.id, newId()]));
  if (sceneIds.size === 0) return { ok: false, error: 'This song file holds no scenes, so there is nothing to open.' };
  if (sceneIds.size !== song.scenes.length) return { ok: false, error: 'Two scenes in this song file share one id, so it cannot be read safely.' };

  const trackIds = new Map<string, string>();
  const carried: WebSongTrack[] = [];
  for (const track of song.tracks) {
    const name = text(track.name, NAME_BYTES) || 'Track';
    if (trackIds.has(track.id)) return { ok: false, error: 'Two tracks in this song file share one id, so it cannot be read safely.' };
    if (!sceneIds.has(track.sceneId)) leave('other', name);
    else if (track.contentType !== 'midi') leave('audio', name);
    else {
      trackIds.set(track.id, newId());
      carried.push(track);
    }
  }
  const tooMany = (what: string, limit: number): WebSongPlanResult =>
    ({ ok: false, error: `This song has more than ${limit} ${what}, which is more than one desktop project can hold.` });
  if (song.scenes.length > MAX_SCENES) return tooMany('scenes', MAX_SCENES);
  if (carried.length > MAX_TRACKS) return tooMany('tracks', MAX_TRACKS);
  if (carried.some((t) => (t.midiClip?.notes.length ?? 0) > MAX_NOTES)) return tooMany('notes in one track', MAX_NOTES);

  const meter = meterOf(`${song.beatsPerBar}/4`, { num: 4, den: 4 });
  const ids = new Map([...sceneIds, ...trackIds]);
  const scenes: CoreIntent[] = [];
  const prompts: WebSongPlan['prompts'] = [];
  const panelData: WebSongPlan['panelData'] = [];
  const panelCalls: WebSongPanelCall[] = [];
  const instruments: WebSongPlan['instruments'] = [];
  const altGroups = new Map<string, Map<string, string>>();
  let busCount = 0;

  for (const [index, scene] of song.scenes.entries()) {
    const sceneId = sceneIds.get(scene.id) as string;
    const name = text(scene.name, NAME_BYTES) || `Scene ${index + 1}`;
    const sceneMeter = meterOf(scene.timeSignature, meter);
    const lengthBars = clamp(Math.round(scene.bars ?? 4), 1, MAX_BARS);
    const harmony = harmonyOf(scene, lengthBars, sceneMeter);
    if (harmony.lost) leave('chords', name);
    if (scene.frozen) leave('frozen', name);
    const mine = carried.filter((track) => track.sceneId === scene.id);

    // A desktop panel gets its bus when somebody first uses it, so one that was never touched is not made here.
    const busIds = new Map<string, string>();
    const buses: unknown[] = [];
    for (const [pluginId, bus] of Object.entries(scene.panelBuses ?? {})) {
      const levelDb = levelOf(bus.volumeDb);
      if (!mine.some((track) => track.pluginId === pluginId)) continue;
      const about = `${name}: ${panelLabel(pluginId)}`;
      if (bus.fx?.length) leave('effects', about);
      const duck = toDuck(bus.duck);
      const motion = toMotion(bus.motion);
      if ((bus.duck !== undefined && !duck) || (bus.motion !== undefined && !motion)) leave('shape', about);
      if (duck && duck.amount > 0) {
        panelCalls.push({ pluginId, sceneId, method: 'setPanelBusSidechain', args: [sceneId, duck.amount, duck.presetId, duck.source, duck.length], what: `Ducking (${about})` });
      }
      if (motion && motion.amount > 0) panelCalls.push({ pluginId, sceneId, method: 'setPanelBusMotion', args: [sceneId, motion], what: `Motion (${about})` });
      if (levelDb === 0 && !bus.muted && !bus.soloed) continue;
      const id = newId();
      busIds.set(pluginId, id);
      buses.push({ id, generatorType: 'midi', levelDb, muted: bus.muted, soloed: bus.soloed, chain: [] });
    }
    busCount += buses.length;

    const groupIds = new Map<string, string>();
    const clips: unknown[] = [];
    const tracks = mine.map((track) => {
      const id = trackIds.get(track.id) as string;
      const clipId = newId();
      const trackName = text(track.name, NAME_BYTES) || 'Track';
      const notes = notesOf(track);
      const kept = notes.filter((n) => n.start < TICK_END && n.dur < TICK_END);
      if (kept.length < notes.length) leave('other', `${trackName} (${notes.length - kept.length} notes)`);
      if (track.midiClip?.notes.some((n) => (n.channel ?? 0) !== 0)) leave('channel', trackName);
      clips.push({ id: clipId, notes: kept });

      let group: { altGroupId: string; altOrder: number } | null = null;
      if (track.altGroupId !== undefined && track.altGroupOrder !== undefined) {
        const key = JSON.stringify([track.pluginId, track.altGroupId]);
        if (!groupIds.has(key) && groupIds.size < MAX_ALT_GROUPS) groupIds.set(key, newId());
        const altGroupId = groupIds.get(key);
        if (altGroupId !== undefined && track.altGroupOrder <= MAX_ALT_ORDER) {
          group = { altGroupId, altOrder: track.altGroupOrder };
          altGroups.set(scene.id, (altGroups.get(scene.id) ?? new Map<string, string>()).set(track.altGroupId, altGroupId));
        }
        else leave('alternatives', trackName);
      }

      const curve = toVolumeLane(track.meta?.volumeLane);
      if (curve.length > 0) {
        panelCalls.push({ pluginId: track.pluginId, sceneId, method: 'setTrackVolumeAutomation', args: [id, curve], what: `The volume curve of ${trackName}` });
      } else if (track.meta?.volumeLane !== undefined && !(Array.isArray(track.meta.volumeLane) && track.meta.volumeLane.length === 0)) leave('shape', trackName);

      const webSound = typeof track.meta?.presetId === 'string' && track.meta.presetId !== '' ? track.meta.presetId : null;
      instruments.push({ trackId: id, sceneId, pluginId: track.pluginId, webSound });
      leave('sound', trackName);
      if (Array.isArray(track.meta?.fx) && track.meta.fx.length > 0) leave('effects', trackName);
      return {
        id, name: trackName, role: track.role === null ? null : text(track.role, TEXT_BYTES) || null, kind: 'midi',
        busId: busIds.get(track.pluginId) ?? null,
        levelDb: levelOf(sliderToDb(track.volume)), pan: clamp(track.pan, -1, 1), muted: track.muted, soloed: track.soloed,
        clipId, chain: [], audioClips: [], meta: { [META_REGISTRY.track.owner]: track.pluginId },
        ...(group ?? {}),
      };
    });

    const genre = text(scene.genre, NAME_BYTES);
    scenes.push({
      command: 'scene.insert',
      params: {
        deckId: 'loop-a', index, clips,
        scene: {
          id: sceneId, name, lengthBars, meter: sceneMeter, levelDb: levelOf(scene.levelDb), muted: false, buses, tracks,
          meta: { ...(scene.color ? { [META_REGISTRY.scene.color]: scene.color } : {}), ...(genre ? { [META_REGISTRY.scene.genre]: genre } : {}) },
          ...harmony.values,
        },
      },
    });
    if (scene.contractPrompt?.trim()) prompts.push({ sceneId, prompt: scene.contractPrompt });

    const put = (pluginId: string, key: string, value: unknown): void => { panelData.push({ pluginId, sceneId, key, value }); };
    const voiceGroups = new Map<string, string>();
    /** A group is often named after its first track. Any other name still has to be one name for all its voices. */
    const groupOf = (id: string): string => {
      const known = ids.get(id) ?? voiceGroups.get(id) ?? newId();
      voiceGroups.set(id, known);
      return known;
    };
    const placed = new Map<string, Array<{ id: string; place: number }>>();
    for (const track of mine) {
      const id = trackIds.get(track.id) as string;
      if (track.voice) {
        const { family, ...voice } = track.voice;
        put(track.pluginId, `track:${id}:${family}`, { ...voice, groupId: groupOf(voice.groupId) });
      }
      for (const [key, meta] of [['fade', track.fade], ['crossfade', track.crossfade]] as const) {
        if (!meta) continue;
        const value = remapIds(meta, Object.keys(meta).filter((k) => k !== 'groupId' && /(DbId|SceneId)$/.test(k)), ids);
        put(track.pluginId, `track:${id}:${key}`, meta.groupId ? { ...value, groupId: groupOf(meta.groupId) } : value);
      }
      if (track.rowOrder !== undefined) placed.set(track.pluginId, [...(placed.get(track.pluginId) ?? []), { id, place: track.rowOrder }]);
    }
    for (const [pluginId, rows] of placed) {
      put(pluginId, PANEL_TRACK_ORDER_KEY, rows.sort((a, b) => a.place - b.place).map((row) => row.id));
    }
  }
  if (busCount > MAX_BUSES) return tooMany('panel levels', MAX_BUSES);

  const arrangement = song.arrangement
    ? remapArrangementDoc(keepCarried(song.arrangement, sceneIds, trackIds, altGroups), { arrangementId: newId(), projectId: '', sceneIds, trackIds })
    : null;
  return {
    ok: true,
    plan: {
      name: text(song.projectName, NAME_BYTES) || 'Web song',
      setup: [
        { command: 'project.setTempo', params: { bpm: song.bpm } },
        ...(meter.num === 4 ? [] : [{ command: 'project.setMeter', params: { ...meter } }]),
      ],
      scenes,
      activeSceneId: (song.activeSceneId && sceneIds.get(song.activeSceneId)) || (sceneIds.get(song.scenes[0].id) as string),
      prompts, panelData, panelCalls, arrangement, instruments,
      left: [...left].map(([kind, names]) => ({ kind, message: LEFT_MESSAGE[kind], names: [...new Set(names)] })),
    },
  };
}
