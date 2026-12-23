import type { TrackControlState } from './browserAudioEngine';
import { readStem, stemFile, stemKey, stemSignature } from './browserFreezeStorage';
import type { LoopWindow } from './browserLoopWindow';
import type { SceneSnapshot } from './browserGrimoireControl';
import { createCoreFader, disconnectCoreFader, setCoreFader, type CoreFader } from './browserCoreFader';

/** The part of a repeating stem between the loop markers. A stem shorter than the scene comes round again inside it. */
export function windowBuffer(ctx: BaseAudioContext, stem: AudioBuffer, window: LoopWindow, bpm: number): AudioBuffer {
  const frames = (beats: number): number => Math.round((beats * 60 * stem.sampleRate) / bpm);
  const cut = ctx.createBuffer(stem.numberOfChannels, Math.max(1, frames(window.beats)), stem.sampleRate);
  for (let c = 0; c < stem.numberOfChannels; c += 1) {
    const to = cut.getChannelData(c);
    const from = stem.getChannelData(c);
    for (let i = 0, at = frames(window.startBeat) % stem.length; i < to.length; i += 1) {
      to[i] = from[at];
      at = at + 1 === stem.length ? 0 : at + 1;
    }
  }
  return cut;
}

type PreparedStem = { freezeId: string; buffer: AudioBuffer };
type PlayingStem = PreparedStem & { loop: string; source: AudioBufferSourceNode; fader: CoreFader; ctx: BaseAudioContext; mixed?: boolean };
type Tracks = Map<string, TrackControlState>;

// Frozen tracks replace their live voices. Start the whole dry buffer on the
// shared render frame and let Web Audio handle looping, including after seeks.
export class BrowserFreezePlayback {
  private playing = new Map<string, PlayingStem>();

  private stop(id: string, stem: PlayingStem): void {
    stem.source.stop();
    stem.source.disconnect();
    disconnectCoreFader(stem.fader);
    this.playing.delete(id);
  }

  reset(): void {
    for (const [id, stem] of this.playing) this.stop(id, stem);
  }

  has(id: string): boolean {
    return this.playing.has(id);
  }

  /** The stem's post-fader, pre-mute point, for its meter. */
  tapOf(id: string): AudioNode | undefined {
    return this.playing.get(id)?.fader.tap;
  }

  prune(ctx: AudioContext | null, tracks: Tracks): void {
    for (const [id, stem] of this.playing) {
      if (stem.source.context !== ctx || !tracks.has(id)) this.stop(id, stem);
    }
  }

  async prepare(
    ctx: AudioContext, tracks: Tracks, bpm: number, snapshot?: SceneSnapshot,
  ): Promise<Map<string, PreparedStem>> {
    const stems = new Map<string, PreparedStem>();
    if (!snapshot?.activeSceneId) return stems;
    const sceneId = snapshot.activeSceneId;
    const scene = snapshot.scenes[sceneId];
    if (!scene) return stems;
    for (const [id, track] of tracks) {
      const key = stemKey(snapshot.projectId, { id, pluginId: track.pluginId, sceneId });
      const record = readStem(key);
      if (!record || record.signature !== await stemSignature(track, scene, bpm)) continue;
      const current = this.playing.get(id);
      if (current?.freezeId === record.freezeId) {
        stems.set(id, current);
        continue;
      }
      try {
        const wav = await stemFile(record);
        stems.set(id, { freezeId: record.freezeId, buffer: await ctx.decodeAudioData(await wav.arrayBuffer()) });
      } catch {
        // Browser eviction or a corrupt cache entry leaves the live instrument intact.
        try {
          if (readStem(key)?.freezeId === record.freezeId) localStorage.removeItem(key);
        } catch { /* Storage may be unavailable. */ }
      }
    }
    return stems;
  }

  launch(
    ctx: AudioContext, stems: Map<string, PreparedStem>, tracks: Tracks, output: (id: string) => AudioNode | null,
    frame: number, beat: number, bpm: number,
  ): void {
    for (const [id, stem] of this.playing) {
      if (stem.freezeId !== stems.get(id)?.freezeId) this.stop(id, stem);
    }
    if (!stems.size) return;
    for (const [id, stem] of stems) {
      const window = tracks.get(id)?.window;
      const loop = window ? `${window.startBeat}+${window.beats}@${bpm}` : '';
      const now = this.playing.get(id);
      if (now?.loop === loop) continue;
      if (now) this.stop(id, now);
      const source = ctx.createBufferSource();
      const fader = createCoreFader(ctx);
      const buffer = window ? windowBuffer(ctx, stem.buffer, window, bpm) : stem.buffer;
      source.buffer = buffer;
      source.loop = true;
      const bus = output(id);
      if (!bus) throw Error('Missing frozen track output');
      source.connect(fader.input);
      fader.output.connect(bus);
      this.playing.set(id, { ...stem, source, fader, ctx, loop });
      source.start(frame / ctx.sampleRate, (beat * 60 / bpm) % buffer.duration);
    }
    this.mix(tracks);
  }

  mix(tracks: Tracks): void {
    if (!this.playing.size) return;
    const solo = Array.from(tracks.values()).some(t => t.solo);
    for (const [id, stem] of this.playing) {
      const t = tracks.get(id);
      const heard = !!t && !t.muted && !(solo && !t.solo);
      setCoreFader(stem.ctx, stem.fader, t?.volume ?? 0, t?.pan, heard, !stem.mixed);
      stem.mixed = true;
    }
  }
}
