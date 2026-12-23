/**
 * The pass that is being recorded, kept a second at a time, so that a crash costs a second or two and not the pass.
 *
 * Each piece is a small WAV of its own, named by the recording and the frame it starts on. Together they are the recording
 * without a hole, from its first frame. What a finished take holds is taken away again.
 */
import type { ByteStore } from './browserByteStore';
import { takeWav } from './browserTakes';

const PIECE_SECONDS = 1;
const WAV_HEADER = 44;
/** A rest shorter than this is what a wrap left behind, not something a musician played. */
const WORTH_SECONDS = 0.5;

const pieceName = (recording: string, start: number): string => `${recording}.${start}`;
const partsOf = (name: string): { recording: string; start: number } => {
  const dot = name.lastIndexOf('.');
  return { recording: name.slice(0, dot), start: Number(name.slice(dot + 1)) };
};

export class BrowserRunningPass {
  private waiting: Int16Array[] = [];
  private held = 0;
  /** The frame the next piece starts on, counted from the recording's first. */
  private from = 0;
  private kept: { start: number; end: number }[] = [];
  private work: Promise<void>;
  private over = false;

  /** `ready`: nothing is written before it, as only then other pages know that this recording is alive. */
  constructor(private readonly store: ByteStore, private readonly recording: string, private readonly rate: number, ready: Promise<unknown>) {
    this.work = ready.then(() => undefined, () => { this.over = true; });
  }

  add(samples: Int16Array): void {
    if (this.over) return;
    this.waiting.push(samples);
    this.held += samples.length;
    if (this.held < this.rate * PIECE_SECONDS) return;
    const piece = new Int16Array(this.held);
    let at = 0;
    for (const part of this.waiting) { piece.set(part, at); at += part.length; }
    const [start, end] = [this.from, this.from + this.held];
    this.waiting = [];
    this.held = 0;
    this.from = end;
    this.next(async () => {
      if (this.over) return;
      const storage = await this.store.write(pieceName(this.recording, start), takeWav(piece, this.rate).buffer);
      this.kept.push({ start, end });
      // A private window's files go with the window: nothing would find them again.
      if (storage === 'idb') { await this.store.remove(pieceName(this.recording, start), 'idb'); this.kept = []; this.over = true; }
    });
  }

  /** Everything before this frame is in a finished take. */
  passed(frame: number): void {
    this.next(() => this.remove(({ end }) => end <= frame));
  }

  /** The recording is over, or its room is needed. */
  drop(): Promise<void> {
    this.over = true;
    this.next(() => this.remove(() => true));
    return this.work;
  }

  private async remove(which: (piece: { start: number; end: number }) => boolean): Promise<void> {
    for (const piece of this.kept.filter(which)) {
      await this.store.remove(pieceName(this.recording, piece.start), 'opfs');
      this.kept = this.kept.filter((other) => other !== piece);
    }
  }

  /** One after the other. The recording itself does not depend on any of it. */
  private next(step: () => Promise<void>): void {
    this.work = this.work.then(step).catch((error: unknown) => {
      if (!this.over) console.warn('[RunningPass] the running take is only safe when it is finished:', error);
      this.over = true;
    });
  }
}

/** One of the pieces is there, but cannot be read. */
export class UnreadablePiece extends Error {}

/**
 * What was kept of a recording from this frame on, as a WAV, or null when that is nothing worth a take. A piece that cannot
 * be read is an error, or with `damaged` the end of the pass.
 */
export async function readPass(store: ByteStore, recording: string, from: number, damaged = false): Promise<Uint8Array<ArrayBuffer> | null> {
  const starts = (await store.written()).map(({ name }) => partsOf(name)).filter((piece) => piece.recording === recording)
    .map(({ start }) => start).sort((a, b) => a - b);
  const parts: Int16Array[] = [];
  let [rate, end] = [0, from];
  for (const start of starts) {
    const bytes = await store.read(pieceName(recording, start), 'opfs').then((piece) => piece.arrayBuffer()).catch((error: unknown) => {
      if (damaged) return null;
      throw new UnreadablePiece(String(error));
    });
    if (!bytes || bytes.byteLength <= WAV_HEADER) break;
    const samples = new Int16Array(bytes.slice(WAV_HEADER));
    if (start + samples.length <= end) continue;
    if (start > end) break; // a hole: what follows would sound at the wrong time
    rate = new DataView(bytes).getUint32(24, true);
    parts.push(samples.subarray(end - start));
    end = start + samples.length;
  }
  if (!(rate > 0) || end - from < rate * WORTH_SECONDS) return null;
  const pass = new Int16Array(end - from);
  let at = 0;
  for (const part of parts) { pass.set(part, at); at += part.length; }
  return takeWav(pass, rate);
}

/** Takes away the pieces of the recordings that `gone` names. */
export async function removePieces(store: ByteStore, gone: (recording: string) => Promise<boolean>): Promise<void> {
  const answers = new Map<string, Promise<boolean>>();
  for (const { name } of await store.written().catch(() => [])) {
    const { recording } = partsOf(name);
    if (!answers.has(recording)) answers.set(recording, gone(recording));
    if (await answers.get(recording)) await store.remove(name, 'opfs').catch(() => undefined);
  }
}
