import { barsToSeconds } from '../../shared/utils/time-signature';
import type { TrackControlState } from './browserAudioEngine';
import { readStem, stemFile, stemKey, stemSignature } from './browserFreezeStorage';
import type { LoopWindow } from './browserLoopWindow';
import type { SceneSnapshot } from './browserGrimoireControl';
import { readTrackAudio } from './browserSamples';
import type { TrackInsertOf } from './browserFxInsert';
import {
  createCoreFader, disconnectCoreFader, scheduleCoreFaderGateAt, setCoreFader, setCoreFaderLevelsSilentGate,
  type CoreFader,
} from './browserCoreFader';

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

/** `ring` is what the last notes still sound after the scene's end. A track frozen before that was kept has none. */
type PreparedStem = { freezeId: string; buffer: AudioBuffer; ring?: AudioBuffer };
type PlayingStem = PreparedStem & { loop: string; source: AudioBufferSourceNode; rings: AudioBufferSourceNode[]; fader: CoreFader; ctx: BaseAudioContext; mixed?: boolean };
type Tracks = Map<string, TrackControlState>;

const framesOf = (beats: number, bpm: number, ctx: BaseAudioContext): number => Math.round((beats * 60 * ctx.sampleRate) / bpm);

/** `audio` in a buffer of `frames`, from frame `at`; a negative `at` skips that many of its first frames. */
export function placed(ctx: BaseAudioContext, audio: AudioBuffer, frames: number, at = 0): AudioBuffer {
  if (audio.length === frames && at === 0) return audio;
  const out = ctx.createBuffer(audio.numberOfChannels, frames, audio.sampleRate);
  if (at >= frames) return out;
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const from = Math.max(0, -at);
    out.copyToChannel(audio.getChannelData(c).subarray(from, from + frames - Math.max(0, at)), c, Math.max(0, at));
  }
  return out;
}

/** Decoding at another rate may give a few frames more or fewer: those are no ring. */
const NO_RING_FRAMES = 64;

/**
 * Pure-JS RIFF/WAVE decoder for frozen stems (`WAVE_FORMAT_IEEE_FLOAT` tag 3 & `WAVE_FORMAT_PCM` tag 1),
 * avoiding Android Chrome / OS MediaCodec rejections on 32-bit IEEE float WAVs while resampling cleanly
 * to `ctx.sampleRate`. Falls back to `ctx.decodeAudioData` for non-standard containers.
 */
export async function decodeStemWavBuffer(ctx: BaseAudioContext, bytes: ArrayBuffer): Promise<AudioBuffer> {
  if (bytes.byteLength >= 44) {
    const view = new DataView(bytes);
    const tag = (off: number): string =>
      String.fromCharCode(view.getUint8(off), view.getUint8(off + 1), view.getUint8(off + 2), view.getUint8(off + 3));
    if (tag(0) === 'RIFF' && tag(8) === 'WAVE') {
      let fmtCode = 0;
      let channels = 0;
      let sampleRate = 0;
      let bitsPerSample = 0;
      let dataOffset = -1;
      let dataSize = 0;
      let offset = 12;
      while (offset + 8 <= bytes.byteLength) {
        const chunkId = tag(offset);
        const chunkSize = view.getUint32(offset + 4, true);
        const body = offset + 8;
        if (chunkId === 'fmt ' && chunkSize >= 16 && body + 16 <= bytes.byteLength) {
          fmtCode = view.getUint16(body, true);
          channels = view.getUint16(body + 2, true);
          sampleRate = view.getUint32(body + 4, true);
          bitsPerSample = view.getUint16(body + 14, true);
        } else if (chunkId === 'data') {
          dataOffset = body;
          dataSize = Math.min(chunkSize, bytes.byteLength - body);
          break;
        }
        offset = body + chunkSize + (chunkSize & 1);
      }
      const bytesPerSample = bitsPerSample >> 3;
      const supported =
        ((fmtCode === 3 && bitsPerSample === 32) || (fmtCode === 1 && (bitsPerSample === 16 || bitsPerSample === 24 || bitsPerSample === 32))) &&
        channels >= 1 &&
        channels <= 8 &&
        sampleRate >= 8000 &&
        sampleRate <= 384_000 &&
        dataOffset >= 0 &&
        bytesPerSample > 0;
      if (supported) {
        const frameStride = channels * bytesPerSample;
        const srcFrames = Math.floor(dataSize / frameStride);
        if (srcFrames > 0) {
          const targetRate = ctx.sampleRate || sampleRate;
          const outFrames = targetRate === sampleRate ? srcFrames : Math.max(1, Math.round((srcFrames * targetRate) / sampleRate));
          const out = ctx.createBuffer(channels, outFrames, targetRate);
          for (let ch = 0; ch < channels; ch++) {
            const src = new Float32Array(srcFrames);
            for (let i = 0; i < srcFrames; i++) {
              const p = dataOffset + i * frameStride + ch * bytesPerSample;
              let s = 0;
              if (fmtCode === 3) {
                s = view.getFloat32(p, true);
              } else if (bitsPerSample === 16) {
                s = view.getInt16(p, true) / 32768;
              } else if (bitsPerSample === 24) {
                const v = view.getUint8(p) | (view.getUint8(p + 1) << 8) | (view.getInt8(p + 2) << 16);
                s = v / 8388608;
              } else {
                s = view.getInt32(p, true) / 2147483648;
              }
              src[i] = Number.isFinite(s) ? s : 0;
            }
            const dst = out.getChannelData(ch);
            if (targetRate === sampleRate) {
              dst.set(src);
            } else {
              const ratio = sampleRate / targetRate;
              for (let j = 0; j < outFrames; j++) {
                const pos = j * ratio;
                const idx = Math.min(srcFrames - 1, Math.floor(pos));
                const next = Math.min(srcFrames - 1, idx + 1);
                const frac = pos - idx;
                dst[j] = src[idx] + (src[next] - src[idx]) * frac;
              }
            }
          }
          return out;
        }
      }
    }
  }
  return ctx.decodeAudioData(bytes.slice(0));
}

/** A kept file again as the scene's loop of `frames` and its ring. */
function loopAndRing(ctx: BaseAudioContext, kept: AudioBuffer, frames: number): Pick<PreparedStem, 'buffer' | 'ring'> {
  const more = kept.length - frames;
  return more <= NO_RING_FRAMES ? { buffer: kept } : { buffer: placed(ctx, kept, frames), ring: placed(ctx, kept, more, -frames) };
}

// Frozen tracks and sample tracks replace their live voices. Start the whole dry buffer on the
// shared render frame and let Web Audio handle looping, including after seeks.
export class BrowserFreezePlayback {
  constructor(private readonly insertOf: TrackInsertOf = () => null) {}

  private playing = new Map<string, PlayingStem>();
  /** Sample tracks of the last prepared scene whose file this browser does not have. */
  missing: readonly { trackId: string; error: string }[] = [];

  private stop(id: string, stem: PlayingStem): void {
    for (const source of [stem.source, ...stem.rings]) {
      source.stop();
      source.disconnect();
    }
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
    const missing: { trackId: string; error: string }[] = [];
    this.missing = missing;
    if (!snapshot?.activeSceneId) return stems;
    const sceneId = snapshot.activeSceneId;
    const scene = snapshot.scenes[sceneId];
    if (!scene) return stems;
    for (const [id, track] of tracks) {
      if (track.audio !== undefined) {
        // The file plays from the scene's start and the loop is the scene's: a longer file is cut, a shorter one rests.
        const frames = Math.round(barsToSeconds(scene.bars ?? 4, bpm, scene.timeSignature) * ctx.sampleRate);
        const at = Math.round(((track.audio?.offset ?? 0) / (track.audio?.rate ?? ctx.sampleRate)) * ctx.sampleRate);
        const freezeId = `audio:${track.audio?.sha256}:${frames}:${at}`;
        const current = this.playing.get(id);
        try {
          stems.set(id, current?.freezeId === freezeId ? current : {
            freezeId, buffer: placed(ctx, await ctx.decodeAudioData(await readTrackAudio(track.audio)), frames, at),
          });
        } catch (error) {
          missing.push({ trackId: id, error: error instanceof Error ? error.message : String(error) });
        }
        continue;
      }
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
        const kept = await decodeStemWavBuffer(ctx, await wav.arrayBuffer());
        const frames = Math.round(barsToSeconds(scene.bars ?? 4, bpm, scene.timeSignature) * ctx.sampleRate);
        stems.set(id, { freezeId: record.freezeId, ...loopAndRing(ctx, kept, frames) });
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
      if (!bus) throw Error('The track could not be frozen. Try again.');
      // A stem is the instrument alone, so a frozen track's effects still play and can still be changed.
      const insert = this.insertOf(id, 'frozen');
      const input = insert?.input ?? fader.input;
      source.connect(input);
      insert?.routeTo(fader.input);
      fader.output.connect(bus);
      const offset = (beat * 60 / bpm) % buffer.duration;
      const startAt = Math.max(0, frame / ctx.sampleRate);
      source.start(startAt, Math.max(0, offset));
      // From the second round on, the end of the one before rings over it, as when the track plays live. A ring longer than
      // the loop goes on in the third. Between markers that end before the scene does, the notes at the end are not known.
      const ends = !window || Math.abs(framesOf(window.startBeat + window.beats, bpm, ctx) - stem.buffer.length) <= NO_RING_FRAMES;
      const rings = Array.from({ length: stem.ring && ends ? Math.ceil(stem.ring.length / buffer.length) : 0 }, (_, round) => {
        const ring = ctx.createBufferSource();
        ring.buffer = placed(ctx, stem.ring!, buffer.length, -round * buffer.length);
        ring.loop = true;
        ring.connect(input);
        ring.start(Math.max(0, startAt - offset + (round + 1) * buffer.duration));
        return ring;
      });
      this.playing.set(id, { ...stem, source, rings, fader, ctx, loop });
    }
    this.mix(tracks);
  }

  /**
   * Stage frozen/sample stems for a sample-accurate scene handover at `boundaryFrame` without interrupting
   * currently playing stems until `boundarySec`.
   */
  stageHandover(
    ctx: AudioContext,
    nextStems: Map<string, PreparedStem>,
    nextTracks: Tracks,
    output: (id: string) => AudioNode | null,
    boundaryFrame: number,
    bpm: number,
  ): { commit: () => void; cancel: () => void } {
    const boundarySec = boundaryFrame / ctx.sampleRate;
    const outgoing = Array.from(this.playing.entries());
    const incoming = new Map<string, { stem: PlayingStem; heard: boolean }>();
    const solo = Array.from(nextTracks.values()).some((t) => t.solo);
    const cleanupIncoming = (stem: PlayingStem): void => {
      for (const source of [stem.source, ...stem.rings]) {
        try { source.stop(); } catch { /* ignore if not started */ }
        try { source.disconnect(); } catch { /* ignore */ }
      }
      disconnectCoreFader(stem.fader);
    };

    for (const [, stem] of outgoing) {
      scheduleCoreFaderGateAt(stem.fader, false, boundarySec);
    }

    for (const [id, stem] of nextStems) {
      const track = nextTracks.get(id);
      const bus = output(id);
      if (!bus) continue;
      const window = track?.window;
      const loop = window ? `${window.startBeat}+${window.beats}@${bpm}` : '';
      const source = ctx.createBufferSource();
      const fader = createCoreFader(ctx);
      const buffer = window ? windowBuffer(ctx, stem.buffer, window, bpm) : stem.buffer;
      source.buffer = buffer;
      source.loop = true;
      const insert = this.insertOf(id, 'frozen');
      const input = insert?.input ?? fader.input;
      source.connect(input);
      insert?.routeTo(fader.input);
      fader.output.connect(bus);
      const heard = !!track && !track.muted && !(solo && !track.solo);
      setCoreFaderLevelsSilentGate(ctx, fader, track?.volume ?? 0, track?.pan);
      scheduleCoreFaderGateAt(fader, heard, boundarySec);
      source.start(boundarySec, 0);
      const ends = !window || Math.abs(framesOf(window.startBeat + window.beats, bpm, ctx) - stem.buffer.length) <= NO_RING_FRAMES;
      const rings = Array.from({ length: stem.ring && ends ? Math.ceil(stem.ring.length / buffer.length) : 0 }, (_, round) => {
        const ring = ctx.createBufferSource();
        ring.buffer = placed(ctx, stem.ring!, buffer.length, -round * buffer.length);
        ring.loop = true;
        ring.connect(input);
        ring.start(boundarySec + (round + 1) * buffer.duration);
        return ring;
      });
      incoming.set(id, { stem: { ...stem, source, rings, fader, ctx, loop }, heard });
    }

    let settled = false;
    return {
      cancel: (): void => {
        if (settled) return;
        settled = true;
        const now = ctx.currentTime;
        for (const [, stem] of outgoing) {
          scheduleCoreFaderGateAt(stem.fader, stem.fader.heard, now);
        }
        for (const { stem } of incoming.values()) {
          cleanupIncoming(stem);
        }
      },
      commit: (): void => {
        if (settled) return;
        settled = true;
        for (const [id, stem] of outgoing) {
          if (this.playing.get(id) === stem) this.stop(id, stem);
        }
        for (const [id, { stem, heard }] of incoming) {
          stem.fader.heard = heard;
          stem.mixed = true;
          this.playing.set(id, stem);
        }
      },
    };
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
