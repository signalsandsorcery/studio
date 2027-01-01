/**
 * A track's sound on Web, in the panel host's terms: `getTrackPlugins`, `getPluginState` / `setPluginState`, their raw
 * twins, and `getTrackSound`. The panel's sound history and linked sounds are built on these.
 *
 * Web has one built-in synth, so a track's instrument is that synth and its whole state is the preset it plays. The
 * state is opaque to the panels: base64, written and read only here. The raw and the wrapped form are the same bytes.
 * The refusals are Desktop's (main/services/core-plugin-hosting.ts and core-host-methods.ts).
 *
 * What a browser cannot do is refused by name, thrown and never returned: these calls promise a value or nothing, so a
 * returned refusal would read as success.
 */

import { getWebSynthPresetById, resolveDefaultWebSynthPreset } from '../../shared/audio/webSynthPresets';
import {
  getSurgePresetById,
  isSurgeAvailable,
  isSurgePresetId,
  resolveDefaultSurgePreset,
  SURGE_INSTRUMENT_ID,
} from './browserSurgePresets';
import {
  formatSimulacrumPresetBadge,
  getAnySynthPresetById,
  getWasmInstrumentSpec,
  instrumentIdFromPresetId,
  isWasmInstrumentLoaded,
  normalizeInstrumentAlias,
  resolveDefaultBrowserSynthInstrumentId,
  resolveDefaultPresetForInstrument,
  SIMULACRUM_INSTRUMENT_ID,
} from './browserWasmInstruments';
import { PluginError, type InstrumentZone, type PluginSynthInfo, type TrackSoundSnapshot } from '../../shared/types/plugin-sdk.types';
import type { BrowserPluginStateStore, BrowserPluginTrack } from './browserPluginState';
import { UNSUPPORTED_ON_WEB, unsupportedOnWebMessage } from './unsupportedOnWeb';

/** The instrument's id: the built-in Web Audio fallback synth. */
export const WEB_SYNTH_ID = 'web-synth';
export const OPEN_WEB_SYNTH_PRESET_BROWSER_EVENT = 'sas:open-web-synth-preset-browser';
const STATE_FORMAT = 'sas-web-synth';

/** Which kind of sound a panel's tracks have, as on Desktop (main/tools/lib/track-sound-context.ts). */
const SOUND_FAMILY: Readonly<Record<string, 'synth' | 'drum' | 'instrument'>> = {
  '@signalsandsorcery/synth-generator': 'synth',
  '@signalsandsorcery/bass-generator': 'synth',
  '@signalsandsorcery/ensemble-generator': 'synth',
  '@signalsandsorcery/arp-generator': 'synth',
  '@signalsandsorcery/pad-generator': 'synth',
  '@signalsandsorcery/drum-generator': 'drum',
  '@signalsandsorcery/instrument-generator': 'instrument',
};
export const soundFamily = (pluginId: string): 'synth' | 'drum' | 'instrument' | null =>
  Object.prototype.hasOwnProperty.call(SOUND_FAMILY, pluginId) ? SOUND_FAMILY[pluginId] : null;

function isInstrumentAvailableOnWeb(instrumentId: string): boolean {
  if (instrumentId === WEB_SYNTH_ID) return true;
  if (instrumentId === SURGE_INSTRUMENT_ID) return isSurgeAvailable();
  return isWasmInstrumentLoaded(instrumentId);
}

/** Resolves which synth engine a track currently plays; defaults to Simulacrum when loaded (else Surge XT / Web Poly Synth). */
export function resolveTrackSynthInstrumentId(track?: BrowserPluginTrack | null): string {
  const savedPresetId = typeof track?.meta?.presetId === 'string' ? track.meta.presetId : null;
  const fromPreset = instrumentIdFromPresetId(savedPresetId);
  if (fromPreset && isInstrumentAvailableOnWeb(fromPreset)) {
    return fromPreset;
  }
  const explicitInst = normalizeInstrumentAlias(
    typeof track?.meta?.instrumentId === 'string' ? track.meta.instrumentId : null,
  );
  if (explicitInst && isInstrumentAvailableOnWeb(explicitInst)) {
    return explicitInst;
  }
  return resolveDefaultBrowserSynthInstrumentId();
}

function presetOf(track: BrowserPluginTrack): { id: string; name: string } {
  const saved = typeof track.meta?.presetId === 'string' ? track.meta.presetId : null;
  const activeInst = resolveTrackSynthInstrumentId(track);
  if (saved) {
    const anyHit = getAnySynthPresetById(saved);
    if (anyHit && anyHit.instrumentId === activeInst && isInstrumentAvailableOnWeb(anyHit.instrumentId)) {
      return { id: anyHit.id, name: anyHit.name };
    }
  }
  const resolvedDefault = resolveDefaultPresetForInstrument(activeInst, track.pluginId, track.role);
  if (resolvedDefault) {
    return { id: resolvedDefault.id, name: resolvedDefault.name };
  }
  if (isSurgeAvailable()) {
    const surge = (isSurgePresetId(saved) ? getSurgePresetById(saved) : null)
      ?? resolveDefaultSurgePreset(track.pluginId, track.role);
    if (surge) return { id: surge.id, name: surge.name };
  }
  const web = getWebSynthPresetById(saved) ?? resolveDefaultWebSynthPreset(track.pluginId, track.role);
  return { id: web.id, name: web.name };
}

export function encodePresetState(presetId: string): string {
  return btoa(JSON.stringify({ format: STATE_FORMAT, version: 1, presetId }));
}

/** The preset a state names, or null for a state this synth cannot read (another plugin's, or damaged). */
export function decodePresetState(state: string): { id: string; name: string } | null {
  try {
    const read = JSON.parse(atob(state)) as { format?: unknown; version?: unknown; presetId?: unknown } | null;
    if (read?.format !== STATE_FORMAT || read.version !== 1 || typeof read.presetId !== 'string') return null;
    const hit = getAnySynthPresetById(read.presetId);
    if (hit && isInstrumentAvailableOnWeb(hit.instrumentId)) {
      return { id: hit.id, name: hit.name };
    }
    if (isSurgePresetId(read.presetId)) {
      const surge = getSurgePresetById(read.presetId);
      return surge ? { id: surge.id, name: surge.name } : null;
    }
    const web = getWebSynthPresetById(read.presetId);
    return web ? { id: web.id, name: web.name } : null;
  } catch {
    return null;
  }
}

/** One change of a track's preset, as the edit history holds it (undefined: the panel's default). */
export interface SoundStep {
  pluginId: string;
  sceneId: string;
  trackId: string;
  before: string | undefined;
  after: string | undefined;
  /** A drum track's sample path, which its panel reads too. */
  samplePaths?: { before: string | undefined; after: string | undefined };
}

/** The calls by which a panel gives a track a new sound, Shuffle among them. */
const SOUND_WRITES = new Set(['shufflePreset', 'setTrackDrumKit', 'setTrackInstrumentSampler']);

/** What the instrument picker sends for its first entry, the default. */
const DEFAULT_INSTRUMENT_ID = 'Surge XT';

interface TrackSoundHost {
  store: BrowserPluginStateStore;
  write<T>(apply: () => T): Promise<T>;
  record(step: SoundStep): void;
  changed(method: string, step: SoundStep): void;
}

const METHODS = new Set([
  'getTrackPlugins', 'getPluginState', 'getRawPluginState', 'setPluginState', 'setRawPluginState', 'getTrackSound',
  'getTrackInstrument', 'showInstrumentEditor', 'hideInstrumentEditor',
  'loadSynthPlugin', 'removePlugin', 'setSynthParameters', 'setTrackInstrument',
]);

function unavailable(feature: string): never {
  throw new PluginError('NOT_IMPLEMENTED', unsupportedOnWebMessage(feature), { reason: UNSUPPORTED_ON_WEB, retryable: false });
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The zones of a saved instrument. One malformed zone drops the whole sound. */
function zonesOf(value: unknown): InstrumentZone[] {
  if (!Array.isArray(value)) return [];
  const zones: InstrumentZone[] = [];
  for (const z of value as unknown[]) {
    if (!isRecord(z) || typeof z.samplePath !== 'string' || typeof z.rootKey !== 'number'
      || typeof z.minKey !== 'number' || typeof z.maxKey !== 'number') return [];
    zones.push({ samplePath: z.samplePath, rootKey: z.rootKey, minKey: z.minKey, maxKey: z.maxKey, openEnded: z.openEnded === true });
  }
  return zones;
}

function resolveAllowedInstrumentId(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const norm = normalizeInstrumentAlias(raw);
  if (!norm) return null;
  if (norm === WEB_SYNTH_ID || norm === DEFAULT_INSTRUMENT_ID || norm === SURGE_INSTRUMENT_ID) return norm;
  return isWasmInstrumentLoaded(norm) ? norm : null;
}

export class BrowserTrackSound {
  constructor(private readonly host: TrackSoundHost) {}

  handles(method: string): boolean { return METHODS.has(method); }

  async invoke(pluginId: string, method: string, args: readonly unknown[]): Promise<unknown> {
    switch (method) {
      case 'getTrackPlugins': return this.plugins(args[0]);
      case 'getTrackSound': return this.sound(pluginId, args[0]);
      case 'getTrackInstrument': {
        const track = this.track(args[0]);
        if (!track || soundFamily(track.pluginId) !== 'synth') return null;
        const instId = resolveTrackSynthInstrumentId(track);
        const defaultInstId = resolveDefaultBrowserSynthInstrumentId();
        if (instId === defaultInstId) return null;
        const wasmSpec = getWasmInstrumentSpec(instId);
        return {
          id: instId,
          pluginId: instId,
          name: instId === SURGE_INSTRUMENT_ID ? 'Surge XT' : wasmSpec ? wasmSpec.name : 'Web Poly Synth',
          manufacturer: instId === SURGE_INSTRUMENT_ID ? 'Surge Synth Team' : wasmSpec ? wasmSpec.manufacturer : 'Signals & Sorcery',
          type: 'internal',
          category: 'Synth',
          format: instId === WEB_SYNTH_ID ? 'web-audio' : 'wasm',
          isDefault: false,
          missing: false,
        };
      }
      case 'showInstrumentEditor':
      case 'hideInstrumentEditor': {
        const track = this.ownedTrack(pluginId, args[0]);
        if (soundFamily(track.pluginId) !== 'synth') return unavailable('Plug-in windows');
        const open = method === 'showInstrumentEditor';
        this.emitOpenPresetBrowser(pluginId, track.id, open, 'editor');
        return undefined;
      }
      case 'getPluginState':
      case 'getRawPluginState': return encodePresetState(presetOf(this.synthTrack(pluginId, args[0], args[1])).id);
      case 'setPluginState':
      case 'setRawPluginState': return this.setState(pluginId, method, args);
      case 'loadSynthPlugin': {
        const track = this.ownedTrack(pluginId, args[0]);
        if (typeof args[1] !== 'string' || !args[1]) throw new PluginError('VALIDATION_ERROR', 'pluginName is required');
        const target = resolveAllowedInstrumentId(args[1]);
        if (!target || soundFamily(track.pluginId) !== 'synth') return unavailable('Loading a plugin');
        await this.switchInstrument(pluginId, method, track.id, target);
        return 0;
      }
      case 'setTrackInstrument': {
        const track = this.ownedTrack(pluginId, args[0]);
        const target = resolveAllowedInstrumentId(args[1]);
        if (!target || soundFamily(track.pluginId) !== 'synth') return unavailable('Loading a plugin');
        await this.switchInstrument(pluginId, method, track.id, target);
        return undefined;
      }
      case 'removePlugin':
        this.synthTrack(pluginId, args[0], args[1]);
        return unavailable('Removing the built-in synth');
      default: {
        this.ownedTrack(pluginId, args[0]);
        const names = Object.keys(isRecord(args[1]) ? args[1] : {});
        if (names.length === 0 || (isRecord(args[3]) && args[3].skipUnknown === true)) return undefined;
        return unavailable('Setting a synth parameter by name');
      }
    }
  }

  private async switchInstrument(
    pluginId: string,
    method: string,
    trackId: string,
    targetInstrumentId: string,
  ): Promise<void> {
    // Switching to Surge XT when Surge catalog isn't loaded in unit tests stays a clean no-op, as before.
    if (targetInstrumentId === SURGE_INSTRUMENT_ID && !isSurgeAvailable()) {
      return;
    }
    const step = await this.host.write((): SoundStep | null => {
      const track = this.ownedTrack(pluginId, trackId);
      const currentInst = resolveTrackSynthInstrumentId(track);
      const currentPreset = presetOf(track);
      if (currentInst === targetInstrumentId && typeof track.meta?.presetId === 'string') {
        return null;
      }
      const nextPreset = resolveDefaultPresetForInstrument(targetInstrumentId, track.pluginId, track.role);
      if (!nextPreset || nextPreset.id === currentPreset.id) {
        return null;
      }
      const before = typeof track.meta?.presetId === 'string' ? track.meta.presetId : undefined;
      const made: SoundStep = { pluginId, sceneId: track.sceneId, trackId: track.id, before, after: nextPreset.id };
      this.host.store.setTrackPreset(track.id, track.sceneId, nextPreset.id);
      this.host.record(made);
      return made;
    });
    if (step) this.host.changed(method, step);
    this.emitOpenPresetBrowser(pluginId, trackId, true, 'switch');
  }

  private emitOpenPresetBrowser(
    pluginId: string,
    trackId: string,
    open: boolean,
    source: 'editor' | 'switch',
  ): void {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(
        new CustomEvent(OPEN_WEB_SYNTH_PRESET_BROWSER_EVENT, {
          detail: { pluginId, trackId, open, source },
        }),
      );
    }
  }

  /** The track as it is before a call that gives it a new sound, for `recordChange`. Not for a panel's replay. */
  beforeChange(pluginId: string, method: string, args: readonly unknown[]): BrowserPluginTrack | undefined {
    const isPresetMetaWrite =
      method === 'updateTrack' &&
      isRecord(args[1]) &&
      Object.keys(args[1]).length === 1 &&
      isRecord(args[1].meta) &&
      Object.keys(args[1].meta).length === 1 &&
      typeof args[1].meta.presetId === 'string';
    if ((!SOUND_WRITES.has(method) && !isPresetMetaWrite) || (isRecord(args[1]) && args[1].restore === true)) return undefined;
    const track = this.track(args[0]);
    return track?.pluginId === pluginId
      ? { ...track, meta: track.meta ? { ...track.meta } : undefined }
      : undefined;
  }

  /** A new sound is one Undo step, as on Desktop. The sound that was already playing is none. */
  recordChange(was: BrowserPluginTrack): void {
    const now = this.track(was.id);
    if (!now) return;
    const text = (t: BrowserPluginTrack, key: string): string | undefined => {
      const value = t.meta?.[key];
      return typeof value === 'string' ? value : undefined;
    };
    const [before, after] = [text(was, 'presetId'), text(now, 'presetId')];
    const step = { pluginId: was.pluginId, sceneId: was.sceneId, trackId: was.id, before, after };
    if (soundFamily(was.pluginId) === 'drum') {
      const samplePaths = { before: text(was, 'samplePath'), after: text(now, 'samplePath') };
      if (before !== after || samplePaths.before !== samplePaths.after) this.host.record({ ...step, samplePaths });
    } else if (soundFamily(was.pluginId) === 'synth' ? presetOf(now).id !== presetOf(was).id : before !== after) {
      this.host.record(step);
    }
  }

  private track(trackId: unknown): BrowserPluginTrack | undefined {
    return this.host.store.listAllTracks().find(t => t.id === trackId);
  }

  /** Any panel's track may be read. */
  private plugins(trackId: unknown): PluginSynthInfo[] {
    const track = this.track(trackId);
    if (!track) {
      const id = typeof trackId === 'string' ? trackId : '';
      throw new PluginError('TRACK_NOT_FOUND', `Track not found: ${id}`, { trackId: id });
    }
    if (soundFamily(track.pluginId) !== 'synth') return [];
    const instrumentId = resolveTrackSynthInstrumentId(track);
    const wasmSpec = getWasmInstrumentSpec(instrumentId);
    return [{
      index: 0,
      name: instrumentId === SURGE_INSTRUMENT_ID
        ? 'Surge XT'
        : wasmSpec
          ? wasmSpec.name
          : 'Web Poly Synth',
      type: instrumentId === WEB_SYNTH_ID ? 'Internal' : 'WASM',
      enabled: true,
      role: 'instrument',
      instrumentId,
    }];
  }

  private ownedTrack(pluginId: string, trackId: unknown): BrowserPluginTrack {
    const track = this.track(trackId);
    if (!track || track.pluginId !== pluginId) {
      const id = typeof trackId === 'string' ? trackId : '';
      throw new PluginError('NOT_OWNED', `Plugin "${pluginId}" does not own track "${id}"`, { pluginId, trackId: id, reason: 'NOT_OWNED' });
    }
    return track;
  }

  /** The panel's own synth track, with the one plug-in it has. */
  private synthTrack(pluginId: string, trackId: unknown, pluginIndex: unknown): BrowserPluginTrack {
    const track = this.ownedTrack(pluginId, trackId);
    if (typeof pluginIndex !== 'number' || !Number.isInteger(pluginIndex) || pluginIndex < 0) {
      throw new PluginError('VALIDATION_ERROR', 'pluginIndex must be a chain index');
    }
    if (pluginIndex !== 0 || soundFamily(pluginId) !== 'synth') {
      throw new PluginError('ENGINE_ERROR', 'Failed to use the plugin state: no plugin at that index', { trackId: track.id, pluginIndex });
    }
    return track;
  }

  private async setState(pluginId: string, method: string, [trackId, pluginIndex, state]: readonly unknown[]): Promise<void> {
    this.synthTrack(pluginId, trackId, pluginIndex);
    if (typeof state !== 'string' || state.length === 0) {
      throw new PluginError('VALIDATION_ERROR', 'state must be a non-empty base64 string');
    }
    const preset = decodePresetState(state);
    if (!preset) {
      throw new PluginError('ENGINE_ERROR', 'Failed to set plugin state: the Web synth could not read this state', { trackId, pluginIndex });
    }
    const step = await this.host.write((): SoundStep | null => {
      const track = this.synthTrack(pluginId, trackId, pluginIndex);
      if (presetOf(track).id === preset.id) return null;
      const before = typeof track.meta?.presetId === 'string' ? track.meta.presetId : undefined;
      const made: SoundStep = { pluginId, sceneId: track.sceneId, trackId: track.id, before, after: preset.id };
      this.host.store.setTrackPreset(track.id, track.sceneId, preset.id);
      this.host.record(made);
      return made;
    });
    if (step) this.host.changed(method, step);
  }

  /** A track's sound, in the terms of the panel that asks. The track is named by its dbId and may be in any scene. */
  private sound(pluginId: string, dbId: unknown): TrackSoundSnapshot | null {
    const family = soundFamily(pluginId);
    const track = this.host.store.listAllTracks().find(t => (t.dbId ?? t.id) === dbId);
    if (!family || !track) return null;
    if (family === 'synth') {
      if (soundFamily(track.pluginId) !== 'synth') return null;
      const preset = presetOf(track);
      const instrumentId = resolveTrackSynthInstrumentId(track);
      const hit = getAnySynthPresetById(preset.id);
      const savedCategory =
        typeof track.meta?.presetCategory === 'string'
          ? track.meta.presetCategory
          : typeof track.meta?.desktopBucket === 'string'
            ? track.meta.desktopBucket
            : null;
      const label =
        instrumentId === SIMULACRUM_INSTRUMENT_ID
          ? formatSimulacrumPresetBadge(preset.name, savedCategory ?? hit?.category, hit?.category)
          : preset.name;
      return { kind: 'preset', state: encodePresetState(preset.id), label, stateType: 'raw', instrumentId };
    }
    const saved = (key: string): unknown => this.host.store.get(pluginId, `track:${String(dbId)}:${key}`, track.sceneId);
    if (family === 'drum') {
      const path = saved('samplePath') ?? (track.pluginId === pluginId ? track.meta?.samplePath : null);
      return typeof path === 'string' && path ? { kind: 'sample', samplePath: path, label: path.split(/[\\/]/).pop() || 'sample' } : null;
    }
    const history = saved('soundHistory');
    const entries = isRecord(history) && Array.isArray(history.entries) ? (history.entries as unknown[]) : [];
    const cursor = isRecord(history) && typeof history.cursor === 'number' ? history.cursor : -1;
    const entry = entries[cursor] ?? entries.at(-1);
    const descriptor = isRecord(entry) && isRecord(entry.descriptor) ? entry.descriptor : null;
    const zones = zonesOf(descriptor?.zones);
    if (!isRecord(entry) || !descriptor || zones.length === 0) return null;
    const label = typeof entry.label === 'string' ? entry.label : undefined;
    const displayName = typeof descriptor.displayName === 'string' ? descriptor.displayName : (label ?? 'instrument');
    return {
      kind: 'instrument', displayName, zones, label: label ?? displayName,
      instrumentId: typeof descriptor.instrumentId === 'string' ? descriptor.instrumentId : null,
    };
  }
}
