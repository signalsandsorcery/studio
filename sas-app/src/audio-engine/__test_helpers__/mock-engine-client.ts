// Test-only model. No imports, engine connection, singleton, clock or filesystem.
type Track = {
  id: string; name: string; muted: boolean; solo: boolean;
  volume: number; pan: number; chainEnabled: boolean;
};
type Note = { pitch: number; velocity: number } & (
  { start: number; len: number } |
  { startBeat: number; durationBeats: number; channel?: number }
);
type Midi = { notes: Note[]; start?: number; end?: number; tempo?: number; denominator?: number };
type Audio = { id: string; filePath: string; position: number; gainDb: number };
type Mix = { dry: number; wet: number };
type Slot = { preset?: string; raw?: string; host?: Mix; enabled: boolean };
type Result<T> = { ok: true; data: T; error?: never } | { ok: false; error: string; data?: never };
const ok = <T>(data: T): Result<T> => ({ ok: true, data });
const fail = (error: string): Result<never> => ({ ok: false, error });
const missingTrack = () => fail('Track not found');
const missingScene = () => fail('Scene not found');

export function createMockEngine({ strict = false }: { strict?: boolean } = {}) {
  let serial = 0;
  const id = (kind: string) => kind + '-' + ++serial;
  const state = {
    scenes: new Map<string, { id: string; name: string; deckId: string }>(),
    activeSceneId: null as string | null,
    sceneTracks: new Map<string, string[]>(),
    tracks: new Map<string, Track>(),
    midiClips: new Map<string, Midi[]>(),
    audioClips: new Map<string, Audio[]>(),
    plugins: new Map<string, Map<number, Slot>>(),
    bpm: 120,
  };
  function edit(key: string, fields: Partial<Track>) {
    const track = state.tracks.get(key);
    if (!track) return missingTrack();
    Object.assign(track, fields);
    return ok(undefined);
  }
  function clear<T>(clips: Map<string, T[]>, key: string) {
    const list = clips.get(key);
    return list ? ok(list.splice(0).length) : missingTrack();
  }
  // A write declares a synthetic slot. Reads never allocate.
  function write<T>(key: string, index: number, apply: (slot: Slot) => T) {
    const slots = state.plugins.get(key);
    if (!slots) return missingTrack();
    if (!Number.isSafeInteger(index) || index < 0) return fail('Invalid plugin index');
    const slot = slots.get(index) ?? { enabled: true };
    slots.set(index, slot);
    return ok(apply(slot));
  }
  const engine = {
    async createScene(name: string, deckId = 'loop-a') {
      const key = id('scene');
      state.scenes.set(key, { id: key, name, deckId });
      state.sceneTracks.set(key, []);
      return ok(key);
    },
    async getSceneList() {
      return ok(Array.from(state.scenes.values(), scene => ({ ...scene })));
    },
    async getSceneInfo(key: string) {
      const scene = state.scenes.get(key);
      return scene ? ok({ ...scene, trackIds: [...state.sceneTracks.get(key)!] }) : missingScene();
    },
    async activateScene(key: string) {
      if (!state.scenes.has(key)) return missingScene();
      state.activeSceneId = key;
      return ok(undefined);
    },
    async deleteScene(key: string) {
      if (!state.scenes.delete(key)) return missingScene();
      state.sceneTracks.delete(key);
      if (state.activeSceneId === key) state.activeSceneId = null;
      return ok(undefined);
    },
    async createTrack(name: string, index?: number, sceneId?: string, appTrackId?: string) {
      if (sceneId !== undefined && !state.scenes.has(sceneId)) return missingScene();
      let key = appTrackId;
      if (key === undefined) {
        do { key = id('track'); } while (state.tracks.has(key));
      }
      if (!key || state.tracks.has(key)) return fail('Invalid or duplicate track');
      state.tracks.set(key, { id: key, name, muted: false, solo: false, volume: 1, pan: 0, chainEnabled: true });
      state.midiClips.set(key, []);
      state.audioClips.set(key, []);
      state.plugins.set(key, new Map());
      if (sceneId !== undefined) {
        const members = state.sceneTracks.get(sceneId)!;
        members.splice(index ?? members.length, 0, key);
      }
      return ok(key);
    },
    async addTrackToScene(key: string, sceneId: string) {
      const members = state.sceneTracks.get(sceneId);
      if (!members) return missingScene();
      if (!state.tracks.has(key)) return missingTrack();
      if (!members.includes(key)) members.push(key);
      return ok(undefined);
    },
    async deleteTrack(key: string) {
      if (!state.tracks.delete(key)) return missingTrack();
      for (const members of state.sceneTracks.values()) {
        const i = members.indexOf(key);
        if (i >= 0) members.splice(i, 1);
      }
      state.midiClips.delete(key);
      state.audioClips.delete(key);
      state.plugins.delete(key);
      return ok(undefined);
    },
    async getTrackInfo(key: string) {
      const track = state.tracks.get(key);
      return track ? ok({ ...track }) : missingTrack();
    },
    async setTrackMute(key: string, muted: boolean) { return edit(key, { muted }); },
    async setTrackSolo(key: string, solo: boolean) { return edit(key, { solo }); },
    async setTrackVolume(key: string, volume: number) { return edit(key, { volume }); },
    async setTrackPan(key: string, pan: number) { return edit(key, { pan }); },
    async setTrackName(key: string, name: string) { return edit(key, { name }); },
    async createMidiClip(key: string, ...args: [Note[]] | [number, number, number, Note[], number?]) {
      const list = state.midiClips.get(key);
      if (!list) return missingTrack();
      const notes = args.length === 1 ? args[0] : args[3];
      const clip: Midi = { notes: notes.map(note => ({ ...note })) };
      if (args.length > 1) {
        const [start, end, tempo, , denominator] = args;
        if (denominator !== undefined && (!Number.isInteger(denominator) || denominator <= 0))
          return fail('Invalid time signature denominator');
        Object.assign(clip, { start, end, tempo, denominator });
      }
      list.push(clip);
      return ok(notes.length);
    },
    async clearMidiClips(key: string) { return clear(state.midiClips, key); },
    async addAudioClip(key: string, filePath: string, position = 0, gainDb = 0) {
      const list = state.audioClips.get(key);
      if (!list) return missingTrack();
      const clip = { id: id('audio'), filePath, position, gainDb };
      list.push(clip);
      return ok(clip.id);
    },
    async clearAudioClips(key: string) { return clear(state.audioClips, key); },
    async setPluginState(key: string, index: number, preset: string) {
      return write(key, index, slot => { slot.preset = preset; });
    },
    async getPluginState(key: string, index: number) {
      const preset = state.plugins.get(key)?.get(index)?.preset;
      return preset === undefined ? fail('Preset not found') : ok(preset);
    },
    async setRawPluginState(key: string, index: number, raw: string | null, host?: Partial<Mix> | null) {
      if (raw === null && !host) return fail('Missing state and host');
      return write(key, index, slot => {
        if (raw !== null) slot.raw = raw;
        if (host) slot.host = { dry: 0, wet: 1, ...slot.host, ...host };
        return { success: true };
      });
    },
    async getRawPluginState(key: string, index: number) {
      const slot = state.plugins.get(key)?.get(index);
      if (slot?.raw === undefined) return fail('Raw state not found');
      return ok({ state: slot.raw, host: slot.host ? { ...slot.host } : null });
    },
    async setPluginEnabled(key: string, index: number, enabled: boolean) {
      return write(key, index, slot => { slot.enabled = enabled; });
    },
    async setTrackSoundChainEnabled(key: string, enabled: boolean) {
      const slots = state.plugins.get(key);
      if (!slots) return missingTrack();
      edit(key, { chainEnabled: enabled });
      let toggled = 0;
      for (const slot of slots.values()) {
        if (slot.enabled !== enabled) toggled++;
        slot.enabled = enabled;
      }
      return ok({ success: true, toggled });
    },
    async transportSetBPM(bpm: number) { state.bpm = bpm; return ok(undefined); },
    async transportGetBPM() { return ok(state.bpm); },
    async sceneRenderOnly(key: string) {
      return state.scenes.has(key) ? ok({ path: 'mock://render/' + key + '.wav' }) : missingScene();
    },
  };
  // Existing bridge smoke tests allow unmodelled methods. Keep these calls
  // observable and let tests requiring full behaviour opt out of the fallback.
  const unmodelledCalls: string[] = [];
  const client = new Proxy(engine, {
    get(target, key, receiver) {
      if (Reflect.has(target, key)) return Reflect.get(target, key, receiver);
      // Promise resolution, JSON and symbol protocols are not engine commands.
      if (typeof key !== 'string' || key === 'then' || key === 'toJSON') return undefined;
      return async () => {
        unmodelledCalls.push(key);
        if (strict) throw new Error(`Unmodelled mock engine method: ${key}`);
        return ok(null);
      };
    },
  });
  return { state, engine: client, unmodelledCalls };
}
