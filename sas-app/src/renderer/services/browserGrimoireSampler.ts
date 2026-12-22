import { fetchWebSamplePackIndex, type WebSamplePackManifest, type SamplePackSlice } from '../../shared/audio/webSamplePackManifest';
import { fetchAndCacheSamplePack } from './browserSamplePackCache';
import type { TrackControlState } from './browserAudioEngine';

import { grimoireModule, usesGrimoire } from './browserGrimoireControl';
import { getWebSynthPresetById, resolveDefaultWebSynthPreset, type WebSynthPreset } from '../../shared/audio/webSynthPresets';

const base = '/studio/sampler/';
const prefix = 'grimoire:';
type Zone = SamplePackSlice & { root: number; low: number; high: number };
type Sound = { pack: WebSamplePackManifest; zones: Zone[] };
const sounds = new Map<string, Sound>();
const drums: string[] = [];
const instruments: Array<{ categoryId: string; subdir: string; manifest: Record<string, unknown> }> = [];

export function drumFiles() { return drums.slice(); }
export function instrumentFolders() { return instruments.slice(); }
export function presetForSample(path: string, category: WebSamplePackManifest['category']) {
  const id = prefix + path.split('/').pop()?.replace(/\.wav$/i, '').replace(/-root-\d+$/, '');
  return sounds.get(id)?.pack.category === category ? id : undefined;
}

// Same folder/role and ordered zone contracts as the desktop plug-in resolvers.
// This fetches metadata only. Audio is requested for selected voices on play.
export async function initSamplerCatalog() {
  if (typeof AudioWorkletNode === 'undefined' || typeof WebAssembly === 'undefined') return;
  const packs = await fetchWebSamplePackIndex(base + 'packs.json', {
    fetcher: (url) => fetch(url, { signal: AbortSignal.timeout(5000) }),
  });
  for (const pack of packs) {
    if (pack.baseUrl !== base || pack.format !== 'wav') continue;
    if (pack.category === 'drums') {
      for (const [id, slice] of Object.entries(pack.slices ?? {})) {
        if (!slice.label || !/^[\w-]+$/.test(id) || !/^[\w-]+$/.test(slice.label)) continue;
        const role = slice.label === 'snare-standard' ? 'snare' : slice.label === 'hat-closed' ? 'hat' : slice.label;
        drums.push('opfs://browser-packs/' + role + '/' + id + '.wav');
        sounds.set(prefix + id, { pack, zones: [{ ...slice, low: 0, high: 127, root: 60 }] });
      }
    } else {
      const notes = Object.values(pack.notes ?? {}).filter(n => n.rootMidi !== undefined)
        .sort((a,b) => a.rootMidi! - b.rootMidi!);
      const categoryId = notes[0]?.label;
      if (!categoryId || notes.length > 32 || notes.some((n,i) => i && n.rootMidi === notes[i-1].rootMidi)) continue;
      const zones = notes.map((n,i) => ({
        ...n, root: n.rootMidi!,
        low: i ? Math.floor((notes[i-1].rootMidi! + n.rootMidi!) / 2) + 1 : 0,
        high: i+1 < notes.length ? Math.floor((notes[i+1].rootMidi! + n.rootMidi!) / 2) : 127,
      }));
      sounds.set(prefix + pack.packId, { pack, zones });
      instruments.push({ categoryId, subdir: pack.packId, manifest: {
        schema_version: 1, instrument_id: pack.packId, category_id: categoryId,
        category_display: categoryId, prompt: pack.packId, open_ended: false,
        zones: zones.map(z => ({ sample: pack.packId + '-root-' + z.root + '.wav',
          root_midi: z.root, min_midi: z.low, max_midi: z.high })),
      } });
    }
  }
}

const modules = new WeakMap<AudioContext, Promise<WebAssembly.Module>>();
const downloads = new Map<string, Promise<Uint8Array>>();
function load(ctx: AudioContext) {
  let promise = modules.get(ctx);
  if (!promise) {
    promise = Promise.all([
      grimoireModule(),
      ctx.audioWorklet.addModule(base + 'worklet.js?v=2'),
    ]).then(([module]) => module).catch(error => { modules.delete(ctx); throw error; });
    modules.set(ctx, promise);
  }
  return promise;
}

function bytesFor(pack: WebSamplePackManifest) {
  let promise = downloads.get(pack.packId);
  if (!promise) {
    promise = fetchAndCacheSamplePack(pack).then(r => {
      if (!r.ok) throw new Error(r.code);
      return r.bytes;
    }).finally(() => downloads.delete(pack.packId));
    downloads.set(pack.packId, promise);
  }
  return promise;
}

type Voice = { node: AudioWorkletNode; gain: GainNode; pan: StereoPannerNode };
function close(v: Voice) {
  v.node.port.postMessage({ type: 'dispose' });
  v.node.disconnect();
  v.gain.disconnect();
  v.pan.disconnect();
  v.node.port.close();
}

async function createVoice(ctx: AudioContext, sound: Sound | undefined, synth?: WebSynthPreset): Promise<Voice> {
  const [module, bytes] = await Promise.all([load(ctx), sound ? bytesFor(sound.pack) : undefined]);
  const zones = sound && bytes ? sound.zones.map(({low, high, root, offsetBytes, lengthBytes}) =>
    ({ low, high, root, bytes: bytes.slice(offsetBytes, offsetBytes + lengthBytes).buffer })) : [];
  const node = new AudioWorkletNode(ctx, 'grimoire-sampler', {
    numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
    processorOptions: { module, synth, drums: sound?.pack.category === 'drums', zones },
  });
  const voice = { node, gain: ctx.createGain(), pan: ctx.createStereoPanner() };
  node.connect(voice.gain).connect(voice.pan);
  try {
    await new Promise<void>((resolve,reject) => {
      const timeout = setTimeout(() => reject(Error('Sampler startup timed out')), 5000);
      node.onprocessorerror = () => { clearTimeout(timeout); reject(Error('Sampler unavailable')); };
      node.port.onmessage = e => {
        if (e.data?.type === 'ready') { clearTimeout(timeout); resolve(); }
      };
    });
    return voice;
  } catch (error) {
    close(voice);
    throw error;
  }
}

function synthPatch(t: TrackControlState) {
  if (!usesGrimoire() || t.pluginId !== '@signalsandsorcery/synth-generator') return;
  return getWebSynthPresetById(t.presetId) ?? resolveDefaultWebSynthPreset(t.pluginId, t.role);
}

export async function auditionGrimoire(ctx: AudioContext, presetId?: string) {
  const patch = getWebSynthPresetById(presetId) ?? resolveDefaultWebSynthPreset('synth');
  await ctx.resume();
  const voice = await createVoice(ctx, undefined, patch);
  voice.pan.connect(ctx.destination);
  const frame = Math.ceil((ctx.currentTime + 0.03) * ctx.sampleRate);
  voice.node.port.postMessage({type:'notes', notes:[{
    id:1, key:patch.category === 'bass' ? 40 : 64, velocity:0.8, frame,
    end: frame + Math.round(ctx.sampleRate * 0.6),
  }]});
  setTimeout(() => close(voice), (patch.release + 0.8) * 1000);
}

type Slot = { id: string; ctx: AudioContext; ready: Promise<void>; voice?: Voice };

export class BrowserSamplers {
  private slots = new Map<string, Slot>();
  private serial = 0;

  reset() {
    for (const slot of this.slots.values()) slot.voice?.node.port.postMessage({type:'reset'});
  }

  prune(ctx: AudioContext | null, tracks: Map<string, TrackControlState>) {
    for (const [key, slot] of this.slots) {
      if (slot.ctx !== ctx || !tracks.has(key) ||
          (synthPatch(tracks.get(key)!)?.id ?? tracks.get(key)?.presetId) !== slot.id) {
        this.slots.delete(key);
        if (slot.voice) close(slot.voice);
      }
    }
  }

  async sync(ctx: AudioContext, tracks: Map<string, TrackControlState>, output: (track: string) => AudioNode | null) {
    this.prune(ctx, tracks);
    for (const t of tracks.values()) {
      if (t.presetId?.startsWith(prefix) && !sounds.has(t.presetId)) throw Error('Web sample pack unavailable');
    }
    const pending = [];
    for (const [key, t] of tracks) {
      const synth = synthPatch(t);
      const id = synth?.id ?? t.presetId;
      if (!id || (!synth && !id.startsWith(prefix))) continue;
      const sound = sounds.get(id);
      if (!sound && !synth) continue;
      let slot = this.slots.get(key);
      if (!slot) {
        const next: Slot = { id, ctx, ready: Promise.resolve() };
        this.slots.set(key, next);
        next.ready = createVoice(ctx, sound, synth).then(voice => {
          if (this.slots.get(key) !== next) close(voice);
          else next.voice = voice;
        }).catch(error => {
          if (this.slots.get(key) === next) { this.slots.delete(key); throw error; }
        });
        slot = next;
      }
      const current = slot;
      pending.push(current.ready.then(() => {
        if (this.slots.get(key) !== current || !current.voice) return;
        const bus = output(key);
        const {pan} = current.voice;
        pan.disconnect();
        if (bus) pan.connect(bus);
      }));
    }
    await Promise.all(pending);
    this.mix(tracks);
  }

  mix(tracks: Map<string, TrackControlState>) {
    if (!this.slots.size) return;
    const solo = Array.from(tracks.values()).some(t => t.solo);
    for (const [key, slot] of this.slots) {
      if (!slot.voice) continue;
      const t = tracks.get(key);
      const silent = !t || t.muted || (solo && !t.solo);
      slot.voice.gain.gain.value = silent ? 0 : t.volume;
      slot.voice.pan.pan.value = t?.pan ?? 0;
      if (silent) slot.voice.node.port.postMessage({type:'reset'});
    }
  }

  schedule(track: string, key: number, velocity: number, when: number, duration: number) {
    const slot = this.slots.get(track);
    if (!slot) return false;
    const rate = slot.ctx.sampleRate;
    const frame = Math.round(when * rate);
    slot.voice?.node.port.postMessage({type:'notes', notes:[{
      id: ++this.serial, key, velocity, frame, end: frame + Math.max(1,Math.round(duration * rate)),
    }]});
    return true;
  }
}
