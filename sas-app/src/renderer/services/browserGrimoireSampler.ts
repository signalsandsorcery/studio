import { clipLength, windowNotes } from './browserLoopWindow';
import { fetchWebSamplePackIndex, validateWebSamplePackManifest, type WebSamplePackManifest, type SamplePackSlice } from '../../shared/audio/webSamplePackManifest';
import { fetchAndCacheSamplePack, fetchSamplePackSlice } from './browserSamplePackCache';
import type { TrackControlState, NormalizedMidiNote } from './browserAudioEngine';

import { grimoireModule, usesGrimoire, type SceneSnapshot } from './browserGrimoireControl';
import { BrowserFreezePlayback } from './browserFreezePlayback';
import { parseOwnSound } from '../../shared/audio/own-sounds';
import { readTrackAudio } from './browserSamples';
import { getWebSynthPresetById, resolveDefaultWebSynthPreset, type WebSynthPreset } from '../../shared/audio/webSynthPresets';
import {
  getSurgePresetById,
  isSurgeAvailable,
  isSurgePresetId,
  resolveDefaultSurgePreset,
} from './browserSurgePresets';
import { auditionSurgePreset, createSurgeVoice } from './browserSurgeSynth';
import {
  getWasmPresetById,
  initWasmInstrumentCatalogs,
  instrumentIdFromPresetId,
  isWasmInstrumentLoaded,
  isWasmInstrumentPresetId,
  unwrapPlayablePresetId,
} from './browserWasmInstruments';
import { auditionWasmInstrumentPreset, createWasmInstrumentVoice } from './browserWasmSynth';
import type { BrowserFxInsert, TrackInsertOf } from './browserFxInsert';
import { PAGE_HOME } from './browserWorklets';
import {
  createCoreFader, disconnectCoreFader, scheduleCoreFaderGateAt, setCoreFader, setCoreFaderLevelsSilentGate,
  type CoreFader,
} from './browserCoreFader';
import {
  buildMetronomeClickZones,
  METRONOME_BEAT_NOTE,
  METRONOME_CLICK_DURATION_SEC,
  METRONOME_DOWNBEAT_NOTE,
} from './browserMetronome';

const base = `${PAGE_HOME}sampler/`;
/** What a list of sounds calls the folder it lies in. The lists name the page's first address, also where the page has moved. */
const BESIDE_THE_LIST = [base, '/lab/sampler/', '/studio/sampler/'];
const prefix = 'grimoire:';
type Zone = SamplePackSlice & { root: number; low: number; high: number };
/** A sound of a stock pack, or (without one) of the musician's own file, named by its digest. */
type Sound = { pack: WebSamplePackManifest; own?: undefined; zones: Zone[] } | { pack?: undefined; own: string; root: number | null };
const stock = new Map<string, Sound>();
function soundOf(id: string | undefined): Sound | undefined {
  const own = parseOwnSound(id);
  return own ? { own: own.sha256, root: own.root } : stock.get(id ?? '');
}
const drums: string[] = [];
const instruments: Array<{ categoryId: string; subdir: string; manifest: Record<string, unknown> }> = [];
const catalog = new Map<string, WebSamplePackManifest>();

export function drumFiles() { return drums.slice(); }
export function instrumentFolders() { return instruments.slice(); }
export function starterPackCatalog(): WebSamplePackManifest[] { return Array.from(catalog.values()); }
export function presetForSample(path: string, category: WebSamplePackManifest['category']) {
  const id = prefix + path.split('/').pop()?.replace(/\.wav$/i, '').replace(/-root-\d+$/, '');
  return stock.get(id)?.pack?.category === category ? id : undefined;
}

/** The last list of sounds that came. Their audio is kept too, so what was heard once plays when the server does not answer. */
const LIST_KEY = 'sas-sampler-list-v1';
function keptList(): WebSamplePackManifest[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(LIST_KEY) ?? '[]');
    return Array.isArray(kept) ? kept.flatMap((entry: unknown) => {
      const checked = validateWebSamplePackManifest(entry);
      return checked.ok ? [checked.manifest] : [];
    }) : [];
  } catch { return []; }
}
function keepList(packs: readonly WebSamplePackManifest[]): void {
  try { localStorage.setItem(LIST_KEY, JSON.stringify(packs)); } catch { /* Full or refused storage: the list is asked for each time. */ }
}

function registerCatalogPacks(packs: readonly WebSamplePackManifest[], registerVoices: boolean, replace = false): void {
  if (replace) {
    catalog.clear();
    if (registerVoices) {
      stock.clear();
      drums.length = 0;
      instruments.length = 0;
    }
  }
  for (const listed of packs) {
    if (!BESIDE_THE_LIST.includes(listed.baseUrl) || listed.format !== 'wav') continue;
    const pack = { ...listed, baseUrl: base };
    catalog.set(pack.packId, pack);
    if (!registerVoices) continue;
    if (pack.category === 'drums') {
      for (const [id, slice] of Object.entries(pack.slices ?? {})) {
        if (!slice.label || !/^[\w-]+$/.test(id) || !/^[\w-]+$/.test(slice.label)) continue;
        const role = slice.label === 'snare-standard' ? 'snare' : slice.label === 'hat-closed' ? 'hat' : slice.label;
        const path = 'opfs://browser-packs/' + role + '/' + id + '.wav';
        if (!drums.includes(path)) drums.push(path);
        stock.set(prefix + id, { pack, zones: [{ ...slice, low: 0, high: 127, root: 60 }] });
      }
    } else if (pack.category === 'instruments') {
      const notes = Object.values(pack.notes ?? {}).filter(n => n.rootMidi !== undefined)
        .sort((a,b) => a.rootMidi! - b.rootMidi!);
      const categoryId = notes[0]?.label;
      if (!categoryId || notes.length > 32 || notes.some((n,i) => i && n.rootMidi === notes[i-1].rootMidi)) continue;
      if (stock.has(prefix + pack.packId)) continue;
      const zones = notes.map((n,i) => ({
        ...n, root: n.rootMidi!,
        low: i ? Math.floor((notes[i-1].rootMidi! + n.rootMidi!) / 2) + 1 : 0,
        high: i+1 < notes.length ? Math.floor((notes[i+1].rootMidi! + n.rootMidi!) / 2) : 127,
      }));
      stock.set(prefix + pack.packId, { pack, zones });
      instruments.push({ categoryId, subdir: pack.packId, manifest: {
        schema_version: 1, instrument_id: pack.packId, category_id: categoryId,
        category_display: categoryId, prompt: pack.packId, open_ended: false,
        zones: zones.map(z => ({ sample: pack.packId + '-root-' + z.root + '.wav',
          root_midi: z.root, min_midi: z.low, max_midi: z.high })),
      } });
    }
  }
  if (replace) {
    for (const packId of Array.from(downloads.keys())) {
      if (!catalog.has(packId)) downloads.delete(packId);
    }
    for (const key of Array.from(sliceDownloads.keys())) {
      const packId = key.split(':')[0];
      if (!catalog.has(packId)) sliceDownloads.delete(key);
    }
  }
}

/** Fetches starter pack metadata (`packs.json`) only; never downloads audio bundles. */
/** The packs this server offers, or the last list that came. Throws when there is neither: no answer is not "none offered". */
export async function refreshStarterPackCatalog(force = false): Promise<WebSamplePackManifest[]> {
  if (!force && catalog.size > 0) return starterPackCatalog();
  let answered = true;
  const came = await fetchWebSamplePackIndex(base + 'packs.json', {
    onNoAnswer: () => { answered = false; },
    fetcher: (url) => fetch(url, { signal: AbortSignal.timeout(5000) }),
  });
  if (came.length > 0) keepList(came);
  const packs = came.length > 0 ? came : keptList();
  const registerVoices = typeof AudioWorkletNode !== 'undefined' && typeof WebAssembly !== 'undefined';
  registerCatalogPacks(packs, registerVoices, came.length > 0);
  if (!answered && catalog.size === 0) throw Error('The list of starter packs did not arrive. Check your connection and try again.');
  return starterPackCatalog();
}

// Same folder/role and ordered zone contracts as the desktop plug-in resolvers.
// This fetches metadata only. Audio is requested for selected voices on play.
export async function initSamplerCatalog() {
  if (typeof AudioWorkletNode === 'undefined' || typeof WebAssembly === 'undefined') return;
  const came = await fetchWebSamplePackIndex(base + 'packs.json', {
    fetcher: (url) => fetch(url, { signal: AbortSignal.timeout(5000) }),
  });
  if (came.length > 0) keepList(came);
  const packs = came.length > 0 ? came : keptList();
  registerCatalogPacks(packs, true, came.length > 0);
}

const SOUND_MISSING_MESSAGE = "This track's sound could not be downloaded. Check your connection, then try again";
const soundMissing = () => Error(SOUND_MISSING_MESSAGE);
class StaleSoundPackError extends Error {
  constructor() { super(SOUND_MISSING_MESSAGE); }
}

let loading: Promise<void> | null = null;
const askAgain = () => loading ??= initSamplerCatalog().finally(() => { loading = null; });
/** The list of sounds never came, and this track needs it. */
function lacksSound(track: TrackControlState): boolean {
  const id = voiceId(track);
  return usesGrimoire() && !stock.size && !(id && (getWebSynthPresetById(id) || isSurgePresetId(id) || isWasmInstrumentPresetId(id) || parseOwnSound(id)));
}
/** The page asks for the list of sounds once, as it loads. If that failed, Play, a freeze and a drawn note ask again. */
async function findSound(track: TrackControlState): Promise<string | undefined> {
  if (lacksSound(track)) await askAgain();
  return voiceId(track);
}

const modules = new WeakMap<AudioContext, Promise<WebAssembly.Module>>();
const downloads = new Map<string, Promise<Uint8Array>>();
const sliceDownloads = new Map<string, Promise<Uint8Array>>();
/** Reading a pack and checking it takes longer than making a track of it, and the next track often has the same one. */
const KEEP_PACK_MS = 10_000;
function load(ctx: AudioContext) {
  let promise = modules.get(ctx);
  if (!promise) {
    promise = Promise.all([
      grimoireModule(),
      // 6 is crates/grimoire-web/sampler/worklet.js of the engine's commit ef17ba3a, which keeps its place when Chrome repeats a frame number.
      ctx.audioWorklet.addModule(base + 'worklet.js?v=6').catch((error: unknown) => {
        console.warn('The engine worklet was not loaded:', error);
        throw Error('The audio engine could not be loaded. Check your connection, then press Play again.');
      }),
    ]).then(([module]) => module).catch(error => { modules.delete(ctx); throw error; });
    modules.set(ctx, promise);
  }
  return promise;
}

function bytesFor(pack: WebSamplePackManifest) {
  let promise = downloads.get(pack.packId);
  if (!promise) {
    promise = fetchAndCacheSamplePack(pack, { storeLater: true }).then(r => {
      if (!r.ok) {
        console.warn(`Sound pack ${pack.packId}: ${r.code} ${r.error}`);
        if (r.code === 'SIZE_MISMATCH' || r.code === 'SHA256_MISMATCH' || r.code === 'NOT_FOUND') {
          throw new StaleSoundPackError();
        }
        throw soundMissing();
      }
      return r.bytes;
    });
    downloads.set(pack.packId, promise);
    const forget = (): void => { downloads.delete(pack.packId); };
    promise.then(() => { setTimeout(forget, KEEP_PACK_MS); }, forget);
  }
  return promise;
}

function zoneBytesFor(pack: WebSamplePackManifest, zone: SamplePackSlice): Promise<Uint8Array> {
  if (downloads.has(pack.packId) || zone.lengthBytes >= pack.byteSize || typeof fetchSamplePackSlice !== 'function') {
    return bytesFor(pack).then(bytes => bytes.slice(zone.offsetBytes, zone.offsetBytes + zone.lengthBytes));
  }
  const key = `${pack.packId}:${pack.sha256.slice(0, 12)}:${zone.offsetBytes}:${zone.lengthBytes}`;
  let promise = sliceDownloads.get(key);
  if (!promise) {
    promise = fetchSamplePackSlice(pack, { offsetBytes: zone.offsetBytes, lengthBytes: zone.lengthBytes }).then(r => {
      if (!r.ok) {
        console.warn(`Sound pack slice ${pack.packId} [${zone.offsetBytes}+${zone.lengthBytes}]: ${r.code} ${r.error}`);
        if (r.code === 'SIZE_MISMATCH' || r.code === 'SHA256_MISMATCH' || r.code === 'NOT_FOUND') {
          throw new StaleSoundPackError();
        }
        throw soundMissing();
      }
      return r.bytes;
    });
    sliceDownloads.set(key, promise);
    const forget = (): void => { sliceDownloads.delete(key); };
    promise.then(() => { setTimeout(forget, KEEP_PACK_MS); }, forget);
  }
  return promise;
}

type Voice = { node: AudioWorkletNode; fader: CoreFader; mixed?: boolean };
const clickId = Symbol('metronome');
type SlotKey = string | typeof clickId;
type Plan = {
  bpm: number;
  barBeats: number;
  loopBeats: number;
  notes: NormalizedMidiNote[];
};
type Slot = {
  id: string; ctx: AudioContext; ready: Promise<void>; voice?: Voice;
  signature?: string;
  output?: AudioNode | null;
  insert?: BrowserFxInsert | null;
  cancel?: () => void;
};

function voiceId(t: TrackControlState) {
  const rawPresetId = unwrapPlayablePresetId(t.presetId) ?? t.presetId;
  if (rawPresetId?.startsWith(prefix) || parseOwnSound(rawPresetId)) return rawPresetId;
  if (t.pluginId?.includes('drum') || rawPresetId?.startsWith('web-drum-kit')) {
    // Older single-hit projects store a kit name and a role instead of a pack ID.
    const role = (t.role ?? 'kick').toLowerCase();
    const folder = /snare|clap/.test(role) ? 'snare' : /hat|cymbal/.test(role) ? 'hat'
      : /tom/.test(role) ? 'tom-mid' : role;
    const byRole = (name: string) => drums.filter(path => path.includes('/' + name + '/'));
    let matches = byRole(role);
    if (!matches.length && role !== folder) matches = byRole(folder);
    // Match the default kick used for unrecognised legacy single-hit roles.
    if (!matches.length) matches = byRole('kick');
    const path = matches[rawPresetId?.endsWith('-bright') ? 1 : 0] ?? matches[0];
    return path ? presetForSample(path, 'drums') : undefined;
  }
  if (rawPresetId && isWasmInstrumentPresetId(rawPresetId)) {
    const wasmPreset = getWasmPresetById(rawPresetId);
    if (wasmPreset && isWasmInstrumentLoaded(wasmPreset.instrumentId)) {
      return wasmPreset.sourcePresetId;
    }
  }
  if (rawPresetId && getWebSynthPresetById(rawPresetId)) {
    return rawPresetId;
  }
  if (isSurgeAvailable()) {
    const surgePreset = (isSurgePresetId(rawPresetId) ? getSurgePresetById(rawPresetId) : null)
      ?? resolveDefaultSurgePreset(t.pluginId, t.role);
    if (surgePreset) return surgePreset.id;
  }
  return (getWebSynthPresetById(rawPresetId) ?? resolveDefaultWebSynthPreset(t.pluginId, t.role)).id;
}

const CLICK_VOICE_ID = 'transport-click';

function close(v: Voice) {
  v.node.port.postMessage({ type: 'dispose' });
  v.node.disconnect();
  disconnectCoreFader(v.fader);
  v.node.port.close();
}

async function voiceOptions(sound: Sound | undefined, synth?: WebSynthPreset, id?: string) {
  if (sound?.own) {
    const bytes = await readTrackAudio({ sha256: sound.own, storage: 'opfs' });
    return {
      synth,
      surgePresetId: undefined as string | undefined,
      wasmPresetId: undefined as string | undefined,
      drums: sound.root === null,
      zones: [{ low: 0, high: 127, root: sound.root ?? 60, bytes }],
    };
  }
  let current = sound;
  let zoneBuffers: Uint8Array[] | undefined;
  if (current?.pack) {
    try {
      zoneBuffers = await Promise.all(current.zones.map(z => zoneBytesFor(current!.pack!, z)));
    } catch (error) {
      // An open tab can hold an older packs.json across a deploy (404 / HTML / SIZE_MISMATCH).
      if (error instanceof StaleSoundPackError && id?.startsWith(prefix)) {
        await askAgain();
        const refreshed = soundOf(id);
        if (refreshed?.pack) {
          current = refreshed;
          zoneBuffers = await Promise.all(refreshed.zones.map(z => zoneBytesFor(refreshed.pack!, z)));
        } else {
          throw error;
        }
      } else {
        throw error;
      }
    }
  }
  const zones = current?.pack && zoneBuffers
    ? current.zones.map(({ low, high, root }, i) => ({ low, high, root, bytes: zoneBuffers![i].slice().buffer }))
    : [];
  return {
    synth,
    surgePresetId: undefined as string | undefined,
    wasmPresetId: undefined as string | undefined,
    drums: current?.pack?.category === 'drums',
    zones,
  };
}

// Offline rendering uses exactly the live preset resolver and sample slices.
export async function offlineVoice(track: TrackControlState): ReturnType<typeof voiceOptions> {
  const candidatePreset = unwrapPlayablePresetId(track.presetId) ?? track.presetId;
  if (candidatePreset && isWasmInstrumentPresetId(candidatePreset)) {
    const instId = instrumentIdFromPresetId(candidatePreset);
    if (instId && !isWasmInstrumentLoaded(instId)) {
      await initWasmInstrumentCatalogs();
    }
  }
  const rawId = await findSound(track);
  const id = unwrapPlayablePresetId(rawId) ?? rawId;
  if (id && isWasmInstrumentPresetId(id)) {
    return { synth: undefined, surgePresetId: undefined, wasmPresetId: id, drums: false, zones: [] };
  }
  if (isSurgePresetId(id) && isSurgeAvailable()) {
    return { synth: undefined, surgePresetId: id, wasmPresetId: undefined, drums: false, zones: [] };
  }
  const preset = getWebSynthPresetById(id);
  const sound = soundOf(id);
  if (!sound && !preset) throw soundMissing();
  return voiceOptions(sound, preset ?? undefined, id);
}

async function createVoiceFromOptions(
  ctx: AudioContext,
  module: WebAssembly.Module,
  options: Record<string, unknown>,
): Promise<Voice> {
  const node = new AudioWorkletNode(ctx, 'grimoire-sampler', {
    numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
    processorOptions: { module, ...options },
  });
  const voice: Voice = { node, fader: createCoreFader(ctx) };
  node.connect(voice.fader.input);
  try {
    await new Promise<void>((resolve,reject) => {
      const timeout = setTimeout(() => reject(Error('The audio engine did not start in time. Press Play again; if it keeps failing, reload the page.')), 5000);
      node.onprocessorerror = () => { clearTimeout(timeout); reject(Error('The audio engine could not start this sound. Freeze some tracks to make room, or reload the page, then press Play again.')); };
      node.port.onmessage = e => {
        if (e.data?.type === 'ready') {
          clearTimeout(timeout);
          if (e.data.transport === 1) resolve();
          else reject(Error('The page is older than its audio engine. Reload the page.'));
        }
      };
    });
    return voice;
  } catch (error) {
    close(voice);
    throw error;
  }
}

async function createVoice(ctx: AudioContext, sound: Sound | undefined, synth?: WebSynthPreset, id?: string): Promise<Voice> {
  const [module, options] = await Promise.all([load(ctx), voiceOptions(sound, synth, id)]);
  return createVoiceFromOptions(ctx, module, options);
}

async function createClickVoice(ctx: AudioContext): Promise<Voice> {
  const module = await load(ctx);
  return createVoiceFromOptions(ctx, module, {
    drums: true,
    zones: buildMetronomeClickZones(ctx.sampleRate),
  });
}

/** The sound a track plays with now. */
export async function trackVoiceId(track: TrackControlState): Promise<string> {
  const id = await findSound(track);
  if (!id) throw soundMissing();
  return id;
}

/** A voice beside the scene's own, for the sound `id` of trackVoiceId. The caller connects its fader and closes it. */
export async function openTrackVoice(ctx: AudioContext, rawId: string): Promise<{ node: AudioWorkletNode; fader: CoreFader; close: () => void }> {
  const id = unwrapPlayablePresetId(rawId) ?? rawId;
  if (isWasmInstrumentPresetId(id)) {
    const voice = await createWasmInstrumentVoice(ctx, id);
    return { ...voice, close: () => close(voice) };
  }
  if (isSurgePresetId(id) && isSurgeAvailable()) {
    const voice = await createSurgeVoice(ctx, id);
    return { ...voice, close: () => close(voice) };
  }
  const sound = soundOf(id);
  const patch = getWebSynthPresetById(id);
  if (!sound && !patch) throw soundMissing();
  const voice = await createVoice(ctx, sound, patch ?? undefined);
  return { ...voice, close: () => close(voice) };
}

export async function auditionGrimoire(ctx: AudioContext, rawPresetId?: string) {
  const presetId = unwrapPlayablePresetId(rawPresetId) ?? rawPresetId;
  if (presetId && isWasmInstrumentPresetId(presetId)) {
    await auditionWasmInstrumentPreset(ctx, presetId);
    return;
  }
  if (isSurgePresetId(presetId) || (isSurgeAvailable() && !getWebSynthPresetById(presetId))) {
    await auditionSurgePreset(ctx, presetId);
    return;
  }
  const patch = getWebSynthPresetById(presetId) ?? resolveDefaultWebSynthPreset('synth');
  await ctx.resume();
  const voice = await createVoice(ctx, undefined, patch);
  voice.fader.output.connect(ctx.destination);
  const frame = Math.ceil((ctx.currentTime + 0.03) * ctx.sampleRate);
  voice.node.port.postMessage({type:'notes', notes:[{
    id:1, key:patch.category === 'bass' ? 40 : 64, velocity:0.8, frame,
    end: frame + Math.round(ctx.sampleRate * 0.6),
  }]});
  setTimeout(() => close(voice), (patch.release + 0.8) * 1000);
}

/** A track whose voice could not start: it stays silent while the rest of the scene plays. */
export interface FailedVoice {
  trackId: string;
  error: string;
}

function reasonOf(reason: unknown): string {
  return reason instanceof Error && reason.message ? reason.message : String(reason);
}

/** Not one track of the scene could start. */
export class NothingToHear extends Error {
  constructor(readonly failed: readonly FailedVoice[], cause: unknown) {
    super(reasonOf(cause));
  }
}

/**
 * How a scene's voices came out: the ones that failed, and the error that fails the whole scene when every voice
 * failed (the sampler itself is unavailable). One failed voice among working ones never fails the scene.
 */
export function settleVoices(trackIds: readonly string[], settled: readonly PromiseSettledResult<unknown>[]):
  { failed: FailedVoice[]; fatal?: unknown } {
  const failed: FailedVoice[] = [];
  const rejected: PromiseRejectedResult[] = [];
  for (const [i, result] of settled.entries()) {
    if (result.status === 'fulfilled') continue;
    rejected.push(result);
    failed.push({ trackId: trackIds[i], error: reasonOf(result.reason) });
  }
  return rejected.length > 0 && rejected.length === settled.length ? { failed, fatal: rejected[0].reason } : { failed };
}

export class BrowserSamplers {
  private failed: FailedVoice[] = [];

  /** The voices the last prepared scene could not start (empty when every voice started). */
  failedVoices(): readonly FailedVoice[] { return this.failed; }

  private slots = new Map<SlotKey, Slot>();
  /** A track's post-fader, pre-mute point, for its meter: its stem's while frozen, else its voice's. */
  tapOf(id: string): AudioNode | undefined {
    return this.frozen.tapOf(id) ?? this.slots.get(id)?.voice?.fader.tap;
  }
  readonly frozen: BrowserFreezePlayback;
  /** The list of sounds came after a scene had started without it. */
  onSoundsLoaded: () => void = () => undefined;

  constructor(private readonly insertOf: TrackInsertOf = () => null) {
    this.frozen = new BrowserFreezePlayback(insertOf);
  }

  private revision = 0;

  reset() {
    this.revision++;
    this.frozen.reset();
    for (const slot of this.slots.values()) {
      slot.cancel?.();
      slot.signature = undefined;
      slot.voice?.node.port.postMessage({type:'reset'});
    }
  }

  /** Let every voice go. A silent one still costs the audio thread its share; the next Play makes them again. */
  rest() {
    this.revision++;
    for (const slot of this.slots.values()) {
      slot.cancel?.();
      if (slot.voice) close(slot.voice);
    }
    this.slots.clear();
  }

  prune(ctx: AudioContext | null, tracks: Map<string, TrackControlState>) {
    this.frozen.prune(ctx, tracks);
    for (const [key, slot] of this.slots) {
      const track = key === clickId ? undefined : tracks.get(key);
      if (slot.ctx !== ctx || (key !== clickId && (!track || voiceId(track) !== slot.id))) {
        this.slots.delete(key);
        slot.cancel?.();
        if (slot.voice) close(slot.voice);
      }
    }
  }

  private async connect(key: SlotKey, rawId: string, ctx: AudioContext, bus: () => AudioNode | null) {
    const id = unwrapPlayablePresetId(rawId) ?? rawId;
    let slot = this.slots.get(key);
    if (!slot) {
      const isClick = key === clickId;
      const wasmId = !isClick && isWasmInstrumentPresetId(id) ? id : null;
      const surgeId = !isClick && !wasmId && isSurgePresetId(id) && isSurgeAvailable() ? id : null;
      const sound = isClick || wasmId || surgeId ? undefined : soundOf(id);
      const patch = isClick || wasmId || surgeId ? null : getWebSynthPresetById(id);
      if (!isClick && !wasmId && !surgeId && !sound && !patch) throw soundMissing();
      const next: Slot = { id, ctx, ready: Promise.resolve() };
      this.slots.set(key, next);
      const making = isClick
        ? createClickVoice(ctx)
        : wasmId
          ? createWasmInstrumentVoice(ctx, wasmId)
          : surgeId
            ? createSurgeVoice(ctx, surgeId)
            : createVoice(ctx, sound, patch ?? undefined, id);
      next.ready = making.then(voice => {
        if (this.slots.get(key) !== next) close(voice);
        else next.voice = voice;
      }).catch(error => {
        if (this.slots.get(key) === next) { this.slots.delete(key); throw error; }
      });
      slot = next;
    }
    await slot.ready;
    if (this.slots.get(key) !== slot || !slot.voice) return;
    // The track's effects come before its fader, as on Desktop.
    const insert = key === clickId ? null : this.insertOf(key, 'live');
    if (insert && insert !== slot.insert) {
      slot.voice.node.disconnect();
      slot.voice.node.connect(insert.input);
      insert.routeTo(slot.voice.fader.input);
      slot.insert = insert;
    }
    const out = bus();
    if (out !== slot.output) {
      if (slot.output) slot.voice.fader.output.disconnect();
      if (out) slot.voice.fader.output.connect(out);
      slot.output = out;
    }
    return slot;
  }

  /** Pre-load and connect voices for a queued scene silently so its loop boundary switch is instant. */
  async warm(
    ctx: AudioContext,
    tracks: Map<string, TrackControlState>,
    output: (id?: string) => AudioNode | null,
    bpm: number,
    scene?: SceneSnapshot,
  ): Promise<void> {
    const stems = await this.frozen.prepare(ctx, tracks, bpm, scene).catch(() => new Set<string>());
    if (!usesGrimoire()) return;
    const jobs: Promise<void>[] = [];
    for (const [key, track] of tracks) {
      if (stems.has(key) || !track.midiNotes?.length) continue;
      jobs.push((async () => {
        try {
          const id = await findSound(track);
          if (!id) return;
          const slot = await this.connect(key, id, ctx, () => output(key));
          if (slot?.voice && !slot.voice.mixed) {
            setCoreFader(slot.ctx, slot.voice.fader, 0, track.pan, false, true);
            slot.voice.mixed = true;
          }
        } catch {
          // Best-effort warmup: errors are surfaced normally if/when the scene activates.
        }
      })());
    }
    await Promise.allSettled(jobs);
  }

  // Prepare whole clips first. All voices then receive one common future audio
  // frame, so loading a sample or compiling a dense clip cannot delay its peers.
  async prepare(ctx: AudioContext, tracks: Map<string, TrackControlState>,
    output: (id?: string) => AudioNode | null, bpm: number, barBeats: number,
    clickStep: number, metronome: boolean, onError: () => void, scene?: SceneSnapshot) {
    if (!usesGrimoire()) return;
    const revision = ++this.revision;
    const stems = await this.frozen.prepare(ctx, tracks, bpm, scene);
    if (revision !== this.revision) return;
    const heard = Array.from(tracks).filter(([key, track]) => stems.has(key) || track.midiNotes?.length);
    const late = heard.filter(([key, track]) => !stems.has(key) && lacksSound(track));
    if (late.length) {
      const asked = askAgain();
      // The other tracks start now, and these join them. A scene with nothing else to play waits for its sounds.
      if (late.length < heard.length) void asked.then(() => { if (stock.size) this.onSoundsLoaded(); });
      else await asked;
      if (revision !== this.revision) return;
    }
    const ready: {slot: Slot; signature: string}[] = [];
    const stage = async (key: SlotKey, id: string | undefined, plan: Plan) => {
      if (!id) throw soundMissing();
      const slot = await this.connect(key, id, ctx, () => output(key === clickId ? undefined : key));
      if (!slot?.voice || revision !== this.revision) return;
      slot.cancel?.();
      const signature = JSON.stringify(plan);
      if (slot.signature === signature) return;
      const node = slot.voice.node;
      await new Promise<void>((resolve, reject) => {
        const done = (error?: Error) => {
          clearTimeout(timeout);
          slot.cancel = undefined;
          if (error) reject(error);
          else resolve();
        };
        const timeout = setTimeout(() => done(Error('The audio engine did not take the notes in time. Press Play again; if it keeps failing, reload the page.')), 5000);
        slot.cancel = () => done();
        node.onprocessorerror = () => {
          if (this.slots.get(key) !== slot) return;
          this.slots.delete(key);
          if (slot.voice) close(slot.voice);
          done(Error('The audio engine stopped. Reload the page, then press Play again.'));
          onError();
        };
        node.port.onmessage = ({data}) => {
          if (data.type === 'prepared' && data.revision === revision) {
            done(data.ok ? undefined : Error('The notes of this track could not be played. Undo the last change to them, then press Play again.'));
          } else if (data.type === 'transport-error') {
            onError();
          } else if (data.type === 'late') {
            console.warn('Grimoire received a late transport command', data.frames);
          }
        };
        node.port.postMessage({type:'plan', revision, ...plan});
      });
      ready.push({slot, signature});
    };
    const jobs: Promise<void>[] = [];
    const jobKeys: SlotKey[] = [];
    for (const [key, track] of tracks) {
      if (stems.has(key)) continue;
      if (!track.midiNotes?.length) {
        const slot = this.slots.get(key);
        if (slot) {
          slot.cancel?.();
          slot.signature = undefined;
          slot.voice?.node.port.postMessage({type:'reset'});
        }
        continue;
      }
      jobKeys.push(key);
      const { window, midiNotes } = track;
      jobs.push(stage(key, voiceId(track), window
        ? { bpm, barBeats, loopBeats: window.beats, notes: windowNotes(midiNotes, clipLength(midiNotes, track.loopBeats, barBeats), window) }
        : { bpm, barBeats, loopBeats: track.loopBeats ?? 0, notes: midiNotes }));
    }
    if (metronome) {
      const notes = Array.from({ length: Math.round(barBeats / clickStep) }, (_, i) => ({
        pitch: i === 0 ? METRONOME_DOWNBEAT_NOTE : METRONOME_BEAT_NOTE,
        velocity: 1,
        startBeat: i * clickStep,
        durationBeats: METRONOME_CLICK_DURATION_SEC * bpm / 60,
      }));
      jobKeys.push(clickId);
      jobs.push(stage(clickId, CLICK_VOICE_ID, { bpm, barBeats, loopBeats: barBeats, notes }));
    } else {
      const click = this.slots.get(clickId);
      if (click?.voice) {
        click.cancel?.();
        click.signature = undefined;
        click.voice.node.port.postMessage({type:'reset'});
      }
    }
    // One voice that cannot start leaves that track silent and names it; the rest of the scene plays. Only a scene
    // whose every voice failed (the sampler itself is unavailable) fails Play.
    const settled = await Promise.allSettled(jobs);
    if (revision !== this.revision) return;
    const outcome = settleVoices(jobKeys.map(key => key === clickId ? 'metronome' : key), settled);
    for (const [i, result] of settled.entries()) {
      if (result.status === 'fulfilled') continue;
      const slot = this.slots.get(jobKeys[i]);
      if (slot) {
        slot.cancel?.();
        slot.signature = undefined;
        slot.voice?.node.port.postMessage({type:'reset'});
      }
    }
    this.failed = outcome.fatal ? [] : [...outcome.failed, ...this.frozen.missing];
    if (outcome.fatal) throw new NothingToHear(outcome.failed, outcome.fatal);
    for (const key of stems.keys()) {
      const live = this.slots.get(key);
      if (!live) continue;
      this.slots.delete(key);
      live.cancel?.();
      if (live.voice) close(live.voice);
    }
    this.mix(tracks);
    return (frame: number, beat: number, tempoOnly: boolean) => {
      if (revision !== this.revision) return;
      this.frozen.launch(ctx, stems, tracks, output, frame, beat, bpm);
      for (const {slot, signature} of ready) {
        slot.signature = signature;
        slot.voice?.node.port.postMessage({type:'launch', revision, frame, beat, tempoOnly});
      }
    };
  }

  /**
   * Pre-stage a queued scene's voices and frozen stems ahead of `boundaryFrame` without resetting
   * the currently playing scene. Gates outgoing voices off and incoming voices on sample-accurately
   * at `boundarySec`. Returns `null` if staging cannot complete before the boundary.
   */
  async stageHandover(
    ctx: AudioContext,
    currentTracks: Map<string, TrackControlState>,
    nextTracks: Map<string, TrackControlState>,
    output: (id?: string) => AudioNode | null,
    bpm: number,
    barBeats: number,
    clickStep: number,
    metronome: boolean,
    boundaryFrame: number,
    onError: () => void,
    nextScene?: SceneSnapshot,
  ): Promise<{ failed: FailedVoice[]; commit: () => void; cancel: () => void } | null> {
    if (!usesGrimoire()) return null;
    const revision = ++this.revision;
    const nextStems = await this.frozen.prepare(ctx, nextTracks, bpm, nextScene);
    if (revision !== this.revision) return null;

    const ready: { slot: Slot; signature: string; trackKey: SlotKey }[] = [];
    const stagePlan = async (key: SlotKey, id: string | undefined, plan: Plan): Promise<void> => {
      if (!id) throw soundMissing();
      const slot = await this.connect(key, id, ctx, () => output(key === clickId ? undefined : key));
      if (!slot?.voice || revision !== this.revision) return;
      slot.cancel?.();
      const signature = JSON.stringify(plan);
      const node = slot.voice.node;
      await new Promise<void>((resolve, reject) => {
        const done = (error?: Error): void => {
          clearTimeout(timeout);
          slot.cancel = undefined;
          if (error) reject(error);
          else resolve();
        };
        const timeout = setTimeout(() => done(Error('The audio engine did not take the notes in time. Press Play again; if it keeps failing, reload the page.')), 5000);
        slot.cancel = () => done();
        node.onprocessorerror = () => {
          if (this.slots.get(key) !== slot) return;
          this.slots.delete(key);
          if (slot.voice) close(slot.voice);
          done(Error('The audio engine stopped. Reload the page, then press Play again.'));
          onError();
        };
        node.port.onmessage = ({ data }) => {
          if (data.type === 'prepared' && data.revision === revision) {
            done(data.ok ? undefined : Error('The notes of this track could not be played. Undo the last change to them, then press Play again.'));
          } else if (data.type === 'transport-error') {
            onError();
          } else if (data.type === 'late') {
            console.warn('Grimoire received a late transport command', data.frames);
          }
        };
        node.port.postMessage({ type: 'plan', revision, ...plan });
      });
      if (revision !== this.revision) return;
      ready.push({ slot, signature, trackKey: key });
    };

    const jobs: Promise<void>[] = [];
    const jobKeys: SlotKey[] = [];
    for (const [key, track] of nextTracks) {
      if (nextStems.has(key) || !track.midiNotes?.length) continue;
      jobKeys.push(key);
      const { window, midiNotes } = track;
      jobs.push(stagePlan(key, voiceId(track), window
        ? { bpm, barBeats, loopBeats: window.beats, notes: windowNotes(midiNotes, clipLength(midiNotes, track.loopBeats, barBeats), window) }
        : { bpm, barBeats, loopBeats: track.loopBeats ?? 0, notes: midiNotes }));
    }

    let clickChanged = false;
    if (metronome) {
      const notes = Array.from({ length: Math.round(barBeats / clickStep) }, (_, i) => ({
        pitch: i === 0 ? METRONOME_DOWNBEAT_NOTE : METRONOME_BEAT_NOTE,
        velocity: 1,
        startBeat: i * clickStep,
        durationBeats: METRONOME_CLICK_DURATION_SEC * bpm / 60,
      }));
      const clickPlan: Plan = { bpm, barBeats, loopBeats: barBeats, notes };
      const existingClick = this.slots.get(clickId);
      if (!existingClick || existingClick.signature !== JSON.stringify(clickPlan)) {
        clickChanged = true;
        jobKeys.push(clickId);
        jobs.push(stagePlan(clickId, CLICK_VOICE_ID, clickPlan));
      }
    }

    const settled = await Promise.allSettled(jobs);
    if (revision !== this.revision) return null;

    // Abort cleanly if async loading/planning ran past the upcoming boundary.
    if (boundaryFrame <= Math.round(ctx.currentTime * ctx.sampleRate) + 64) {
      for (const { slot } of ready) {
        slot.cancel?.();
        slot.voice?.node.port.postMessage({ type: 'reset' });
      }
      return null;
    }

    const outcome = settleVoices(jobKeys.map((key) => (key === clickId ? 'metronome' : key)), settled);
    const failed = outcome.fatal ? [] : [...outcome.failed, ...this.frozen.missing];
    if (outcome.fatal) return null;

    const boundarySec = boundaryFrame / ctx.sampleRate;
    const outgoingSlots: Array<{ key: SlotKey; slot: Slot }> = [];
    for (const [key] of currentTracks) {
      if (nextTracks.has(key)) continue;
      const oldSlot = this.slots.get(key);
      if (oldSlot?.voice) {
        scheduleCoreFaderGateAt(oldSlot.voice.fader, false, boundarySec);
        outgoingSlots.push({ key, slot: oldSlot });
      }
    }

    const nextSolo = Array.from(nextTracks.values()).some((t) => t.solo);
    const incomingEntries: Array<{ slot: Slot; signature: string; trackKey: SlotKey; heard: boolean }> = [];
    for (const item of ready) {
      const { slot, signature, trackKey } = item;
      if (!slot.voice) continue;
      if (trackKey === clickId) {
        incomingEntries.push({ slot, signature, trackKey, heard: true });
      } else {
        const track = nextTracks.get(trackKey);
        const heard = !!track && !track.muted && !(nextSolo && !track.solo);
        setCoreFaderLevelsSilentGate(slot.ctx, slot.voice.fader, track?.volume ?? 0, track?.pan);
        scheduleCoreFaderGateAt(slot.voice.fader, heard, boundarySec);
        incomingEntries.push({ slot, signature, trackKey, heard });
      }
      slot.voice.node.port.postMessage({ type: 'launch', revision, frame: boundaryFrame, beat: 0, tempoOnly: false });
    }

    const frozenHandover = this.frozen.stageHandover(
      ctx,
      nextStems,
      nextTracks,
      (id) => output(id),
      boundaryFrame,
      bpm,
    );

    let done = false;
    return {
      failed,
      cancel: (): void => {
        if (done) return;
        done = true;
        const now = ctx.currentTime;
        for (const { slot } of outgoingSlots) {
          if (slot.voice) scheduleCoreFaderGateAt(slot.voice.fader, slot.voice.fader.heard, now);
        }
        for (const { slot } of incomingEntries) {
          slot.cancel?.();
          slot.signature = undefined;
          slot.voice?.node.port.postMessage({ type: 'reset' });
        }
        frozenHandover.cancel();
      },
      commit: (): void => {
        if (done) return;
        done = true;
        for (const { slot } of outgoingSlots) {
          slot.cancel?.();
          slot.signature = undefined;
          slot.voice?.node.port.postMessage({ type: 'reset' });
        }
        if (!metronome) {
          const click = this.slots.get(clickId);
          if (click?.voice) {
            click.cancel?.();
            click.signature = undefined;
            click.voice.node.port.postMessage({ type: 'reset' });
          }
        } else if (!clickChanged) {
          // Existing metronome click already matches tempo/meter and stays running across the seam.
        }
        for (const { slot, signature, trackKey, heard } of incomingEntries) {
          slot.signature = signature;
          if (slot.voice && trackKey !== clickId) {
            slot.voice.fader.heard = heard;
            slot.voice.mixed = true;
          }
        }
        for (const key of nextStems.keys()) {
          const live = this.slots.get(key);
          if (!live) continue;
          this.slots.delete(key);
          live.cancel?.();
          if (live.voice) close(live.voice);
        }
        this.failed = failed;
        frozenHandover.commit();
      },
    };
  }

  mix(tracks: Map<string, TrackControlState>) {
    this.frozen.mix(tracks);
    if (!this.slots.size) return;
    const solo = Array.from(tracks.values()).some(t => t.solo);
    for (const [key, slot] of this.slots) {
      if (!slot.voice || key === clickId) continue;
      const t = tracks.get(key);
      const silent = !t || t.muted || (solo && !t.solo);
      // Muting gates output. It must never rewind or discard a running clip.
      // The Core fader rule (browserCoreFader): balance pan, 50 ms ramps, mute and solo as a step.
      setCoreFader(slot.ctx, slot.voice.fader, t?.volume ?? 0, t?.pan, !silent, !slot.voice.mixed);
      slot.voice.mixed = true;
    }
  }
}
