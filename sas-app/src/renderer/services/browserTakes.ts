/**
 * One recording as the page holds it: 16-bit microphone blocks on the audio context's clock, cut into takes where the
 * loop wrapped. A cut names a frame, not a moment, so a late event or a slow page cannot move it.
 */
import type { RecordingGap } from '../../shared/recording-gap';

export interface MicrophoneBlock { frame: number; samples: Int16Array; peak: number }

export interface Take {
  index: number;
  /** Counted from the recording's first frame. */
  start: number;
  end: number;
  /** The context time of the wrap that closed it, in nanoseconds, or undefined when Stop did. */
  boundaryNs?: number;
  samples: Int16Array;
}

export class BrowserTakes {
  /** Sound of the microphone that never arrived. What the loop played before the microphone was open is none. */
  gap: RecordingGap | null = null;
  private blocks: Int16Array[] = [];
  private held = 0;
  private first: number | null = null;
  /** The context frame the next take starts on. */
  private from = 0;
  private cuts: { frame: number; ns: number }[] = [];
  private index = 0;

  /** `opening`: the context frame the loop began on, asked when the first sound arrives; null when nothing plays. */
  constructor(private readonly rate: number, private readonly finished: (take: Take) => void, private readonly opening: () => number | null = () => null,
    /** Hears all sound of the recording in order, without a hole, before it is cut. */
    private readonly heard: (samples: Int16Array) => void = () => undefined) {}

  add(block: MicrophoneBlock): void {
    // The first take begins where the loop did, though the microphone opened later: a take that Stop ends is placed there.
    const opens = this.first === null;
    if (this.first === null) this.first = this.from = this.opening() ?? block.frame;
    const early = this.from + this.held - block.frame;
    if (early >= block.samples.length) return;
    if (early > 0) block = { ...block, frame: block.frame + early, samples: block.samples.subarray(early) };
    const gap = block.frame - (this.from + this.held);
    // Frames that never came are silence, so that everything after them keeps its place.
    if (gap > 0) {
      if (!opens) {
        this.gap = this.gap ? { ...this.gap, lostFrames: this.gap.lostFrames + gap, lostCount: (this.gap.lostCount ?? 1) + 1 }
          : { lostFrames: gap, lostAtFrame: this.from + this.held - this.first };
      }
      this.keep(new Int16Array(gap));
    }
    this.keep(block.samples);
    this.flush();
  }

  /** The loop wrapped at this context time. It may lie in the past, or a little ahead of what has arrived. `cut`: it opens a take. */
  cutAt(ns: number, cut?: () => void): void {
    const frame = Math.round((ns / 1e9) * this.rate);
    const last = this.cuts.at(-1)?.frame ?? this.from;
    if (this.first === null || frame <= last) return;
    this.cuts.push({ frame, ns });
    cut?.();
    this.flush();
  }

  /** The recording is over: what is left is the last take. */
  end(): void {
    this.flush();
    this.cuts = [];
    if (this.held > 0) this.take(this.held);
  }

  private keep(samples: Int16Array): void {
    this.blocks.push(samples);
    this.held += samples.length;
    this.heard(samples);
  }

  private flush(): void {
    while (this.cuts.length > 0 && this.cuts[0].frame <= this.from + this.held) {
      const cut = this.cuts.shift()!;
      this.take(cut.frame - this.from, cut.ns);
    }
  }

  private take(length: number, boundaryNs?: number): void {
    const samples = new Int16Array(length);
    let at = 0;
    while (at < length) {
      const block = this.blocks[0];
      const used = Math.min(block.length, length - at);
      samples.set(block.subarray(0, used), at);
      at += used;
      if (used === block.length) this.blocks.shift();
      else this.blocks[0] = block.subarray(used);
    }
    const start = this.from - (this.first ?? 0);
    this.from += length;
    this.held -= length;
    this.finished({ index: this.index++, start, end: start + length, boundaryNs, samples });
  }
}

/** A mono 16-bit WAV file. */
export function takeWav(samples: Int16Array, rate: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const text = (at: number, s: string): void => { for (let i = 0; i < s.length; i++) bytes[at + i] = s.charCodeAt(i); };
  text(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, samples[i], true);
  return bytes;
}
