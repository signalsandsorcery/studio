import type { BridgeResult } from '../../../../audio-engine/bridge-interface';
import type { CoreHostingEngine } from '../../core-plugin-hosting';
import { FakeHostCore } from './core-s5-fake-host';

type Json = Record<string, unknown>;
type Refusal = { method: string; errorCode?: string; error: string; details?: unknown };
export const SYNTH_ID = 'Surge XT';
export const SYNTH_CLASS = 'VST3-Surge XT-4e479fad-190e4fbd';
export const VALHALLA_ID = 'VST3-ValhallaRoom-2b3c4d5e-6f7a8b9c';
export const VALHALLA_CLASS = 'VST3-SyntheticRoom-56200000-00000001';

export class FakeHostingCore extends FakeHostCore implements CoreHostingEngine {
  readonly hosting: Array<{ method: string; params: Json }> = [];
  readonly timeoutAfterApply = new Set<string>();
  readonly scanIndex = new Map([
    [VALHALLA_ID, { classId: VALHALLA_CLASS, instrument: false, name: 'ValhallaRoom' }],
    [SYNTH_ID, { classId: SYNTH_CLASS, instrument: true, name: SYNTH_ID }],
  ]);
  failNextFacade: Refusal | null = null;
  failAfterCopy: { errorCode: string; error: string } | null = null;
  private clipSerial = 0;

  hostingOf(method: string): Json[] {
    return this.hosting.filter(call => call.method === method).map(call => call.params);
  }

  appSubmits(): Json[] {
    return this.submits().filter(call => call._via === undefined);
  }

  allGroups(): Array<string | undefined> {
    return this.groups();
  }

  protected apply(command: string, p: Json): { scope: string[]; result: Json } | BridgeResult<unknown> {
    if (command.startsWith('synthetic.')) return this.hostEdit(command.slice(10), p);
    if (command === 'meta.patch' && record(p.target) && p.target.kind === 'scene') {
      const scene = typeof p.target.id === 'string' && this.scene(p.target.id);
      const map = scene && duckMap(scene, p.set, p.remove);
      if (!scene || !map) return { ok: false, errorCode: 'INVALID_PARAMS', error: 'expected scene Duck settings' };
      (scene.meta as Json)['app.busDuck'] = map;
      return { scope: ['scene:' + scene.id + ':meta'], result: {} };
    }
    if (command === 'meta.patch' && (p.target as Json | undefined)?.kind === 'track') {
      const id = (p.target as Json).id;
      const row = typeof id === 'string' && this.track(id);
      if (!row) return { ok: false, errorCode: 'NOT_FOUND', error: 'Unknown track' };
      if (!p.set || typeof p.set !== 'object' || Array.isArray(p.set) ||
          !Array.isArray(p.remove) || p.remove.some(key => typeof key !== 'string') ||
          Object.hasOwn(p.set, 'app.altGroup')) {
        return { ok: false, errorCode: 'INVALID_PARAMS', error: 'Invalid track metadata' };
      }
      const before = (row.track.meta ?? {}) as Json;
      const meta: Json = { ...before, ...structuredClone(p.set) };
      for (const key of p.remove) delete meta[key];
      if (JSON.stringify(before) === JSON.stringify(meta)) {
        return { ok: false, errorCode: 'UNCHANGED', error: 'Unchanged metadata' };
      }
      row.track.meta = meta;
      return { scope: ['track:' + id + ':meta'], result: {} };
    }
    if (command === 'track.move' && typeof p.sceneId === 'string') {
      const source = typeof p.trackId === 'string' && this.track(p.trackId);
      const dest = this.scene(p.sceneId);
      if (!source || !dest) return { ok: false, errorCode: 'NOT_FOUND', error: 'Unknown move endpoint' };
      if (source.scene === dest) {
        if (p.busId !== null && !(dest.buses as Json[]).some(b => b.id === p.busId)) {
          return { ok: false, errorCode: 'INVALID_PARAMS', error: 'Unknown destination bus' };
        }
        const out = super.apply(command, p);
        if ('scope' in out) source.track.busId = p.busId;
        return out;
      }
      // Cross-scene moves cannot carry the old scene's bus or lose the clip.
      const tracks = dest.tracks as Json[];
      const index = p.index;
      if (p.busId !== null || typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > tracks.length) {
        return { ok: false, errorCode: 'INVALID_PARAMS', error: 'Expected an unassigned bus and valid destination index' };
      }
      source.scene.tracks = (source.scene.tracks as Json[]).filter(t => t !== source.track);
      source.track.busId = null;
      tracks.splice(index, 0, source.track);
      return { scope: ['scene:' + source.scene.id + ':tracks', 'scene:' + p.sceneId + ':tracks'], result: {} };
    }
    if (command === 'slot.insert') {
      const owner = typeof p.owner === 'string' && this.track(p.owner);
      if (!owner) return { ok: false, errorCode: 'NOT_FOUND', error: 'Unknown slot owner' };
      const chain = owner.track.chain as Json[];
      const index = p.index;
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > chain.length ||
          !record(p.slot) || !['motion', 'ducker'].includes(String(p.slot.type))) {
        return { ok: false, errorCode: 'INVALID_PARAMS', error: 'Invalid synthetic animation slot' };
      }
      const id = '56200004-0000-4000-8000-' + String(++this.slotSerial).padStart(12, '0');
      chain.splice(index, 0, { ...structuredClone(p.slot), id });
      return { scope: ['track:' + p.owner + ':chain'], result: { slotId: id } };
    }
    if (command === 'slot.setParams' && typeof p.slotId === 'string' && record(p.params)) {
      if (Object.keys(p.params).some(key => ['id', 'type', '__proto__', 'constructor', 'prototype'].includes(key))) {
        return { ok: false, errorCode: 'INVALID_PARAMS', error: 'Not a slot parameter' };
      }
      for (const deck of this.project.decks as { scenes: Json[] }[]) {
        for (const scene of deck.scenes) {
          for (const track of scene.tracks as Json[]) {
            const slot = (track.chain as Json[]).find(s => s.id === p.slotId);
            if (!slot || (slot.type !== 'motion' && slot.type !== 'ducker')) continue;
            Object.assign(slot, structuredClone(p.params));
            return { scope: ['track:' + track.id + ':chain'], result: {} };
          }
        }
      }
      return { ok: false, errorCode: 'NOT_FOUND', error: 'No animation slot' };
    }
    if (command === 'track.remove') {
      const clip = this.track(String(p.trackId))?.track.clipId;
      const out = super.apply(command, p);
      if ('scope' in out && typeof clip === 'string') this.clips.delete(clip);
      return out;
    }
    if (command !== 'track.insert') return super.apply(command, p);
    const scene = this.scene(String(p.sceneId));
    if (!scene) return { ok: false, errorCode: 'NOT_FOUND', error: 'unknown scene' };
    const tracks = scene.tracks as Json[];
    const track = p.track as Json | undefined;
    const notes = (p.clip as Json | undefined)?.notes;
    const index = p.index;
    if (!track || typeof track.id !== 'string' || !track.id || this.track(track.id) ||
        typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > tracks.length ||
        !Array.isArray(notes) || notes.length !== 0) {
      return { ok: false, errorCode: 'INVALID_PARAMS', error: 'expected a new track, insertion index and empty MIDI clip' };
    }
    const clipId = '56200001-0000-4000-8000-' + String(++this.clipSerial).padStart(12, '0');
    tracks.splice(index, 0, { ...structuredClone(track), clipId });
    this.clips.set(clipId, []);
    // As the engine: an inserted track is named by its own key alone.
    return { scope: [`track:${track.id}`], result: { trackId: track.id, clipId } };
  }

  private slotSerial = 0;

  private bus(id: string) {
    for (const deck of this.project.decks as { scenes: Json[] }[]) {
      for (const scene of deck.scenes) {
        const buses = scene.buses as Json[];
        const bus = buses.find(b => b.id === id);
        if (bus) return { scene, buses, bus };
      }
    }
    return null;
  }

  private copyTrackToScene(p: Json) {
    const invalid = { ok: false, errorCode: 'INVALID_PARAMS', error: 'invalid track copy' };
    const source = typeof p.sourceTrackId === 'string' && this.track(p.sourceTrackId);
    const dest = typeof p.destSceneId === 'string' && this.scene(p.destSceneId);
    if (!source || !dest) return { ok: false, errorCode: 'NOT_FOUND', error: 'missing track or scene' };
    const track = structuredClone(source.track);
    const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
    if (typeof track.clipId !== 'string' || !Array.isArray(track.chain) ||
        !track.chain.every(s => record(s) && typeof s.id === 'string')) return invalid;
    const used = new Set(this.clips.keys());
    const collect = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(collect);
      else if (record(value)) {
        for (const key of ['id', 'clipId']) if (typeof value[key] === 'string') used.add(value[key] as string);
        Object.values(value).forEach(collect);
      }
    };
    collect(this.project);
    let serial = 0;
    const mint = () => {
      let id: string;
      do { id = '56200009-0000-4000-8000-' + String(++serial).padStart(12, '0'); } while (used.has(id));
      used.add(id);
      return id;
    };
    const asked = p.newSasTrackId;
    if (typeof asked === 'string' && uuid.test(asked) && used.has(asked)) return invalid;
    const id = typeof asked === 'string' && uuid.test(asked) ? asked : mint();
    used.add(id);
    const remap = new Map([[String(track.id), id]]);
    for (const slot of track.chain) {
      const next = mint();
      remap.set(slot.id, next);
      slot.id = next;
    }
    const clipId = mint();
    remap.set(track.clipId, clipId);
    const notes = structuredClone(this.clips.get(track.clipId) ?? []);
    let meta = JSON.stringify(track.meta ?? {});
    for (const [old, next] of remap) meta = meta.replaceAll(old, next);
    // M8: J2 inserts audio clips separately, with fresh IDs on the same package source.
    const copy = { ...track, id, clipId, meta: JSON.parse(meta) as Json, name: String(track.name) + ' (copy)',
      busId: null, audioClips: [] };
    (dest.tracks as Json[]).unshift(copy);
    this.clips.set(clipId, notes);
    return { scope: ['scene:' + dest.id + ':tracks'], result: { trackId: id } };
  }

  private hostEdit(method: string, p: Json) {
    const invalid = { ok: false, errorCode: 'INVALID_PARAMS', error: method };
    const missing = { ok: false, errorCode: 'NOT_FOUND', error: method };
    if (method === 'track.copyToScene') return this.copyTrackToScene(p);
    const id = p.panelBusId;
    if (method.startsWith('panelBus.')) {
      if (typeof id !== 'string' || !id) return invalid;
      const existing = this.bus(id);
      if (method === 'panelBus.create') {
        const scene = typeof p.sceneId === 'string' && this.scene(p.sceneId);
        if (!scene || existing || this.track(id) || typeof p.generatorType !== 'string') return invalid;
        (scene.buses as Json[]).push({ id, generatorType: p.generatorType, levelDb: 0, muted: false, soloed: false, chain: [] });
        return { scope: ['scene:' + scene.id + ':buses'], result: {} };
      }
      if (!existing) return missing;
      const { scene, buses, bus } = existing;
      const scope = ['scene:' + scene.id + ':buses'];
      if (method === 'panelBus.routeTrack') {
        const found = typeof p.trackId === 'string' && this.track(p.trackId);
        if (!found || found.scene !== scene || found.track.busId !== null) return invalid;
        found.track.busId = id;
        return { scope: [...scope, 'track:' + p.trackId + ':busId'], result: {} };
      }
      if (method === 'panelBus.destroy') {
        for (const track of scene.tracks as Json[]) {
          if (track.busId !== id) continue;
          track.busId = null;
          scope.push('track:' + track.id + ':busId');
        }
        const map = (scene.meta as Json)['app.busDuck'];
        if (record(map) && Object.hasOwn(map, id)) {
          delete map[id];
          scope.push('scene:' + scene.id + ':meta');
        }
        buses.splice(buses.indexOf(bus), 1);
        return { scope, result: {} };
      }
      if (method === 'panelBus.setMotion' || method === 'panelBus.setSidechain') {
        const type = method === 'panelBus.setMotion' ? 'motion' : 'ducker';
        const chain = bus.chain as Json[];
        const slot = chain.find(s => s.type === type);
        const config = type === 'motion' ? motionConfig({ ...slot, ...p }) : duckConfig(p);
        if (!config) return invalid;
        if (slot) Object.assign(slot, config);
        else chain.push({ id: '56200004-0000-4000-8000-' + String(++this.slotSerial).padStart(12, '0'),
          type, enabled: true, ...config });
        return { scope, result: { success: true } };
      }
      if (method === 'panelBus.loadFx') {
        const fx = typeof p.pluginId === 'string' && this.scanIndex.get(p.pluginId);
        if (!fx || fx.instrument) return missing;
        const chain = bus.chain as Json[];
        const index = chain.length;
        const slotId = '56200004-0000-4000-8000-' + String(++this.slotSerial).padStart(12, '0');
        chain.push({ id: slotId, type: 'external', enabled: true, identifier: fx.classId });
        return { scope, result: { index } };
      }
      if (method === 'panelBus.removeFx' || method === 'panelBus.setFxEnabled') {
        const chain = bus.chain as Json[];
        const i = p.pluginIndex;
        if (typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= chain.length ||
            chain[i].type !== 'external') return invalid;
        if (method === 'panelBus.removeFx') chain.splice(i, 1);
        else if (typeof p.enabled === 'boolean') chain[i].enabled = p.enabled;
        else return invalid;
        return { scope, result: {} };
      }
      if (method === 'panelBus.setVolume' && Number.isFinite(p.volumeDb)) bus.levelDb = p.volumeDb;
      else if (method === 'panelBus.setMute' && typeof p.muted === 'boolean') bus.muted = p.muted;
      else if (method === 'panelBus.setSolo' && typeof p.solo === 'boolean') bus.soloed = p.solo;
      else return invalid;
      return { scope, result: {} };
    }
    const owner = typeof p.trackId === 'string' && this.track(p.trackId);
    if (!owner) return missing;
    const chain = owner.track.chain as Json[];
    const scope = ['track:' + p.trackId + ':chain'];
    const valid = (i: unknown): i is number => typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < chain.length;
    if (method === 'sampler.setSingleSound') {
      const { pluginIndex, samplePath, openEnded = true } = p;
      if (pluginIndex !== 0 || chain[0]?.type !== 'sampler' || typeof samplePath !== 'string' ||
          !samplePath.trim() || samplePath.includes('\0') || typeof openEnded !== 'boolean') return invalid;
      chain[0].zones = [{ samplePath, rootKey: 60, minKey: 0, maxKey: 127, openEnded }];
      return { scope, result: { success: true, trackId: p.trackId, pluginIndex, samplePath, openEnded } };
    }
    const isSimulacrumId = (raw: unknown): boolean =>
      typeof raw === 'string' &&
      ['simulacrum', 'sas.simulacrum', 'simulacrum-wasm', 'internal:simulacrum'].includes(raw.toLowerCase());
    const hasInstrument = () =>
      chain.some(
        slot =>
          slot.type === 'sampler' ||
          slot.identifier === 'sas.simulacrum' ||
          [...this.scanIndex.values()].some(entry => entry.instrument && entry.classId === slot.identifier),
      );
    if (method === 'plugin.loadBuiltIn') {
      if (p.builtInName === 'simulacrum') {
        if (hasInstrument() || (p.index !== undefined && p.index !== 0)) return invalid;
        const id = '56200004-0000-4000-8000-' + String(++this.slotSerial).padStart(12, '0');
        chain.unshift({ id, type: 'external', enabled: true, format: 'vst3', identifier: 'sas.simulacrum', stateRef: null });
        return { scope, result: { success: true, trackId: p.trackId, builtInName: 'simulacrum', index: 0 } };
      }
      if (p.builtInName !== 'sampler' || p.index !== 0 || hasInstrument()) return invalid;
      const id = '56200004-0000-4000-8000-' + String(++this.slotSerial).padStart(12, '0');
      chain.unshift({ id, type: 'sampler', enabled: true, zones: [] });
      return { scope, result: { success: true, trackId: p.trackId, builtInName: 'sampler', index: 0 } };
    }
    if (method === 'plugin.load') {
      if (isSimulacrumId(p.pluginId)) {
        const index = p.index === undefined ? chain.length : p.index;
        if (index !== 0 || hasInstrument()) return invalid;
        const slotId = '56200004-0000-4000-8000-' + String(++this.slotSerial).padStart(12, '0');
        chain.splice(0, 0, { id: slotId, type: 'external', enabled: true, format: 'vst3', identifier: 'sas.simulacrum', stateRef: null });
        return { scope, result: { index: 0 } };
      }
      const fx = typeof p.pluginId === 'string' && this.scanIndex.get(p.pluginId);
      if (!fx) return missing;
      if (fx.instrument && (p.index !== 0 || hasInstrument())) return invalid;
      const index = p.index === undefined ? chain.length : p.index;
      if (index !== chain.length && !valid(index)) return invalid;
      const slotId = '56200004-0000-4000-8000-' + String(++this.slotSerial).padStart(12, '0');
      chain.splice(index, 0, { id: slotId, type: 'external', enabled: true, identifier: fx.classId, ...(fx.instrument ? {} : { syntheticMix: 0.5 }) });
      return { scope, result: { index } };
    }
    const index = method === 'plugin.move' ? p.fromIndex : p.pluginIndex;
    if (!valid(index) || chain[index].type !== 'external') return missing;
    if (method === 'plugin.setRawState') {
      if (typeof p.state !== 'string' || !p.state) return invalid;
      chain[index].syntheticRawState = p.state;
      return { scope, result: { success: true } };
    }
    if (method === 'plugin.setParameter') {
      const value = p.value;
      if (p.paramIndex !== 0 || typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1 ||
          typeof chain[index].syntheticMix !== 'number') return invalid;
      chain[index].syntheticMix = value;
    } else if (method === 'plugin.remove') chain.splice(index, 1);
    else if (method === 'plugin.setEnabled' && typeof p.enabled === 'boolean') chain[index].enabled = p.enabled;
    else if (method === 'plugin.move' && valid(p.toIndex)) chain.splice(p.toIndex, 0, chain.splice(index, 1)[0]);
    else return invalid;
    return { scope, result: {} };
  }

  // Audio methods live in the public sample and clip-edit subclasses.
  async coreHostingCall(method: string, params: Json): Promise<BridgeResult<unknown>> {
    this.hosting.push({ method, params: structuredClone(params) });
    if (this.failNextFacade?.method === method) {
      const { error, errorCode, details } = this.failNextFacade;
      this.failNextFacade = null;
      return { ok: false, error, errorCode, details };
    }
    if (method === 'panelBus.getMotion' || method === 'panelBus.getSidechain') {
      const found = typeof params.panelBusId === 'string' && this.bus(params.panelBusId);
      if (!found) return { ok: false, errorCode: 'NOT_FOUND', error: method };
      const type = method === 'panelBus.getMotion' ? 'motion' : 'ducker';
      const slot = (found.bus.chain as Json[]).find(s => s.type === type);
      if (!slot) return { ok: true, data: { present: false } };
      if (type === 'motion') return { ok: true, data: { present: true, ...motionConfig(slot) } };
      return { ok: true, data: { present: true, amount: slot.amount, presetId: slot.preset,
        duckLengthQn: Number(slot.duckLengthTicks) / ticks, onsetCount: (slot.onsetsTicks as number[]).length } };
    }
    if (method === 'plugin.listParameters') {
      const owner = typeof params.trackId === 'string' && this.track(params.trackId);
      const i = params.pluginIndex;
      const slot = owner && typeof i === 'number' && Number.isInteger(i) && (owner.track.chain as Json[])[i];
      if (!slot || typeof slot.syntheticMix !== 'number') return { ok: false, errorCode: 'NOT_FOUND', error: method };
      return { ok: true, data: [{ index: 0, name: 'Generated Mix', value: slot.syntheticMix }] };
    }
    if (method === 'plugin.getRawState') {
      const owner = typeof params.trackId === 'string' && this.track(params.trackId);
      const i = params.pluginIndex;
      const slot = owner && typeof i === 'number' && Number.isInteger(i) && (owner.track.chain as Json[])[i];
      if (!slot || typeof slot.syntheticRawState !== 'string') return { ok: false, errorCode: 'NOT_FOUND', error: method };
      return { ok: true, data: { state: slot.syntheticRawState } };
    }
    if (method === 'plugin.list' || method === 'panelBus.listFx') {
      const id = method === 'plugin.list' ? params.trackId : params.panelBusId;
      const owner = typeof id === 'string' && ((method === 'plugin.list' ? this.track(id)?.track : undefined) ?? this.bus(id)?.bus);
      if (!owner) return { ok: false, errorCode: 'NOT_FOUND', error: method };
      return { ok: true, data: (owner.chain as Json[]).map((slot, index) => {
        if (slot.identifier === 'sas.simulacrum') {
          return { index, pluginId: slot.id, enabled: slot.enabled, classId: 'sas.simulacrum',
            name: 'Simulacrum', type: 'internal', identifier: 'sas.simulacrum', pluginKey: 'internal:simulacrum' };
        }
        const fx = [...this.scanIndex].find(([, entry]) => entry.classId === slot.identifier);
        return { index, pluginId: slot.id, enabled: slot.enabled, classId: slot.identifier,
          name: fx?.[1].name ?? slot.identifier, identifier: fx?.[0] ?? slot.identifier };
      }) };
    }
    if (['track.copyToScene', 'plugin.loadBuiltIn', 'sampler.setSingleSound', 'plugin.load', 'plugin.setRawState', 'plugin.setParameter', 'plugin.remove', 'plugin.setEnabled', 'plugin.move', 'panelBus.create',
      'panelBus.routeTrack', 'panelBus.destroy', 'panelBus.setMute', 'panelBus.setSolo', 'panelBus.setVolume',
      'panelBus.setMotion', 'panelBus.setSidechain', 'panelBus.loadFx', 'panelBus.setFxEnabled', 'panelBus.removeFx'].includes(method)) {
      const r = await this.coreIntentSubmit({ command: 'synthetic.' + method, params, actor: params.actor,
        group: params.group, _via: method });
      if (!r.ok) return r;
      if (method === 'track.copyToScene' && this.failAfterCopy) {
        this.failNext = this.failAfterCopy;
        this.failAfterCopy = null;
      }
      if (['track.copyToScene', 'panelBus.setMotion', 'panelBus.setSidechain', 'panelBus.loadFx', 'plugin.loadBuiltIn', 'sampler.setSingleSound', 'plugin.setRawState'].includes(method)) return { ok: true, data: (r.data as { result: Json }).result };
      if (method === 'plugin.remove') return { ok: true, data: { success: true } };
      return { ok: true, data: method === 'plugin.load' ? (r.data as { result: Json }).result.index : true };
    }
    return { ok: false, errorCode: 'METHOD_NOT_FOUND', error: 'Unsupported synthetic hosting method: ' + method };
  }
}

const ticks = 48000;
const record = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const between = (n: unknown, min: number, max: number): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max;
const oneOf = (n: unknown, values: string[]) => typeof n === 'string' && values.includes(n);

function motionConfig(p: Json) {
  const { amount, target, mode, filter, shape, rateQn, patternQn, phase01, baseHz, depthOct,
    resonance01, sweepFromHz, sweepToHz, sweepCurve, barQn, loopLengthQn } = p;
  if (!between(amount, 0, 1) || !oneOf(target, ['filter', 'amp', 'pan']) || !oneOf(mode, ['lfo', 'sweep']) ||
      !oneOf(filter, ['lp', 'hp', 'bp']) || !oneOf(shape, ['sine', 'triangle', 'saw', 'square', 'random']) ||
      !between(rateQn, 1 / 16, 16) || !Array.isArray(patternQn) || patternQn.length > 16 ||
      !patternQn.every(n => between(n, 1 / 16, 16)) || !between(phase01, 0, 1) || !between(baseHz, 100, 20000) ||
      !between(depthOct, 0, 8) || !between(resonance01, 0, 1) || !between(sweepFromHz, 20, 20000) ||
      !between(sweepToHz, 20, 20000) || !oneOf(sweepCurve, ['lin', 'exp']) ||
      !between(barQn, 1 / ticks, 128) || !between(loopLengthQn, 1 / ticks, Number.MAX_SAFE_INTEGER / ticks)) return null;
  return { amount, target, mode, filter, shape, rateQn, patternQn: [...patternQn], phase01, baseHz,
    depthOct, resonance01, sweepFromHz, sweepToHz, sweepCurve, barQn, loopLengthQn };
}

function duckConfig(p: Json) {
  const { amount, presetId, onsetsQn, onsetVels, duckLengthQn, loopLengthQn } = p;
  if (!between(amount, 0, 1) || !oneOf(presetId, ['classic', 'hard', 'subtle']) ||
      !between(loopLengthQn, 1 / ticks, Number.MAX_SAFE_INTEGER / ticks) || !between(duckLengthQn, 0, 128) ||
      !Array.isArray(onsetsQn) || !Array.isArray(onsetVels) ||
      !onsetsQn.every((n, i) => between(n, 0, loopLengthQn) && (!i || n >= onsetsQn[i - 1])) ||
      (onsetVels.length && onsetVels.length !== onsetsQn.length) ||
      !onsetVels.every(v => between(v, 0, 1))) return null;
  return { amount, preset: presetId, onsetsTicks: onsetsQn.map(n => Math.round(n * ticks)),
    onsetVelocities: [...onsetVels], duckLengthTicks: Math.round(duckLengthQn * ticks) };
}

function duckMap(scene: Json, set: unknown, remove: unknown) {
  if (!record(set) || Object.keys(set).length !== 1 || !Array.isArray(remove) || remove.length) return null;
  const map = set['app.busDuck'];
  if (!record(map)) return null;
  for (const [id, knobs] of Object.entries(map)) {
    if (!(scene.buses as Json[]).some(bus => bus.id === id) || !record(knobs) ||
        !oneOf(knobs.source, ['four-floor', 'eighths', 'kicks']) ||
        !oneOf(knobs.length, ['preset', '1/8', '1/4', '1/2', 'bar']) ||
        (knobs.literalOnsets !== undefined && knobs.literalOnsets !== true)) return null;
  }
  return structuredClone(map);
}
