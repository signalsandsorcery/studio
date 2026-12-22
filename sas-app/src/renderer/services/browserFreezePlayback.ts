import type { TrackControlState } from './browserAudioEngine';
import { readStem, stemFile, stemKey, stemSignature } from './browserFreezeStorage';
import type { SceneSnapshot } from './browserGrimoireControl';

type PreparedStem = { freezeId: string; buffer: AudioBuffer };
type PlayingStem = PreparedStem & { source: AudioBufferSourceNode; gain: GainNode; pan: StereoPannerNode };
type Tracks = Map<string, TrackControlState>;

// Frozen tracks replace their live voices. Start the whole dry buffer on the
// shared render frame and let Web Audio handle looping, including after seeks.
export class BrowserFreezePlayback {
  private playing = new Map<string, PlayingStem>();

  private stop(id: string, stem: PlayingStem): void {
    stem.source.stop();
    stem.source.disconnect();
    stem.gain.disconnect();
    stem.pan.disconnect();
    this.playing.delete(id);
  }

  reset(): void {
    for (const [id, stem] of this.playing) this.stop(id, stem);
  }

  has(id: string): boolean {
    return this.playing.has(id);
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
      if (this.playing.has(id)) continue;
      const source = ctx.createBufferSource();
      const gain = ctx.createGain();
      const pan = ctx.createStereoPanner();
      source.buffer = stem.buffer;
      source.loop = true;
      const bus = output(id);
      if (!bus) throw Error('Missing frozen track output');
      source.connect(gain).connect(pan).connect(bus);
      this.playing.set(id, { ...stem, source, gain, pan });
      source.start(frame / ctx.sampleRate, (beat * 60 / bpm) % stem.buffer.duration);
    }
    this.mix(tracks);
  }

  mix(tracks: Tracks): void {
    if (!this.playing.size) return;
    const solo = Array.from(tracks.values()).some(t => t.solo);
    for (const [id, { gain, pan }] of this.playing) {
      const t = tracks.get(id);
      gain.gain.value = !t || t.muted || (solo && !t.solo) ? 0 : t.volume;
      pan.pan.value = t?.pan ?? 0;
    }
  }
}
