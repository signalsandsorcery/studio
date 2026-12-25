/**
 * The finished takes of a recording that are on no track yet: a crash cut it short, or the page went before the panel
 * placed them.
 *
 * A panel puts takes on tracks when the recording is stopped, or later, when their scene is open again. Until then only a
 * note here names them, so that their audio is not swept away. Each recording has its own note, and the page that made it
 * holds a lock with the note's name: a note whose lock is free has no page any more, and its takes are placed in their
 * scene, where the panel would have put them. The pass that a crash cut off is one of them, but for its last second or two.
 */
import type { RecordingChunkFinalizedEvent } from '../../shared/types/plugin-sdk.types';
import { PLUGIN_ERROR_IPC_KEY } from '../../shared/plugin-error-ipc';
import { barsToSeconds } from '../../shared/utils/time-signature';
import type { ByteStore } from './browserByteStore';
import { BrowserRunningPass, readPass, removePieces, UnreadablePiece } from './browserRunningPass';

const PREFIX = 'sas-recording:';

/** Why the running pass is not back: no room for it, a piece that cannot be read, or something else. */
export type WhyLeft = 'room' | 'damaged' | 'other';

interface Note {
  projectId: string;
  sceneId: string;
  pluginId: string;
  takes: { filePath: string; offset: number }[];
  /** The pass no take holds yet: the frame of the recording it begins on, and where in the scene that is. */
  running?: {
    from: number; offset: number;
    /** A piece could not be read when the page was opened before. */
    damaged?: boolean;
    /** What the musician was already told about it. */
    told?: WhyLeft;
  };
}
/** The open project, its scene now, and what places a take there. */
export type RecordingPlace = { projectId: string; sceneId: string | null; bars: number; bpm: number; timeSignature: string };

export interface LostTakesHost {
  place(): RecordingPlace;
  /** How late the microphone hears the loop, in frames. A browser may say it only once its sound has run for a moment: until then it is not known. */
  latency(): { frames: number; known: boolean };
  hasScene(sceneId: string): boolean;
  invoke(pluginId: string, method: string, args: unknown[], sceneId: string): Promise<unknown>;
  tell(count: number): void;
  /** The running pass could not be brought back this time. */
  tellLeft?(why: WhyLeft): void;
  /** Where the running pass is kept, and how a pass that a crash cut off becomes a file like any take. */
  pieces?: { store: ByteStore; save(wav: Uint8Array<ArrayBuffer>): Promise<string> };
}

/** Where a take starts in its scene, in frames: the recorder panel's own rule (takePlacement.ts), at one sample rate. */
export function takeOffset(take: RecordingChunkFinalizedEvent, before: RecordingChunkFinalizedEvent | null, loopSeconds: number, latency: number): number {
  if (take.deckPositionFrames !== undefined) return take.deckPositionFrames - latency || 0;
  const [from = 0, to = 0] = [take.recorderSampleStart, take.recorderSampleEnd];
  const opened = before !== null && (before.boundaryHostTimeNs ?? -1) >= 0 && before.recorderSampleEnd === from;
  const closed = (take.boundaryHostTimeNs ?? -1) >= 0;
  return (opened || !closed ? 0 : Math.round(loopSeconds * take.sampleRate) - (to - from)) - latency || 0;
}

const failed = (answer: unknown): boolean => answer !== null && typeof answer === 'object' && PLUGIN_ERROR_IPC_KEY in answer;

const noRoom = (error: unknown): boolean => (error instanceof DOMException && error.name === 'QuotaExceededError')
  || (error as { code?: unknown } | null)?.code === 'STORAGE_FULL';

interface Running {
  key: string; place: RecordingPlace; last: RecordingChunkFinalizedEvent | null; pass: BrowserRunningPass | null;
  latency: { frames: number; known: boolean };
  /** Where in the scene the pass that no take holds yet begins, in frames, as it was played. */
  from: number;
}

export class BrowserLostTakes {
  /** The notes of this page's recordings, by their key. */
  private readonly notes = new Map<string, Note>();
  /** The recordings that run, each by the recorder's own object for it: one may begin while the last take of another is saved.
   * Their takes belong to the scene they began in, wherever the musician looks meanwhile. */
  private readonly running = new Map<object | undefined, Running>();
  private restoring: { key: string; note: Note } | null = null;
  /** Cut-off passes this page has tried to bring back, by their note's key. */
  private readonly tried = new Set<string>();
  private recovering: Promise<void> = Promise.resolve();

  constructor(private readonly host: LostTakesHost) {}

  begin(recording?: object): void {
    this.running.set(recording, { key: PREFIX + crypto.randomUUID(), place: this.host.place(), last: null, pass: null, latency: this.host.latency(), from: 0 });
  }

  /** The recording's sound, as it comes in. `place`: where in the scene it began, in frames. */
  sound(pluginId: string, samples: Int16Array, rate: number, place = 0, recording?: object): void {
    const running = this.running.get(recording);
    if (!running || !this.host.pieces || !navigator.locks) return;
    if (!running.pass) {
      const { note, held } = this.noteOf(running, pluginId);
      if (!note) return;
      running.from = place;
      note.running = { from: 0, offset: place - this.latencyOf(running) || 0 };
      this.write(running.key, note);
      running.pass = new BrowserRunningPass(this.host.pieces.store, running.key.slice(PREFIX.length), rate, held);
    } else if (!running.latency.known) {
      const latency = this.latencyOf(running);
      const note = this.notes.get(running.key);
      if (running.latency.known && note?.running) {
        note.running.offset = running.from - latency || 0;
        this.write(running.key, note);
      }
    }
    running.pass.add(samples);
  }

  /** The delay this recording is placed by: the browser's first true word holds for all of it. */
  private latencyOf(running: Running): number {
    if (!running.latency.known) running.latency = this.host.latency();
    return running.latency.frames;
  }

  /** The recording is over: its takes are all told, and the pieces are not needed. */
  async end(recording?: object): Promise<void> {
    await this.makeRoom(recording);
    this.running.delete(recording);
  }

  /** Gives up the pieces of the running pass: a finished take needs their room. */
  async makeRoom(recording?: object): Promise<void> {
    const running = this.running.get(recording);
    if (!running) return;
    const note = this.notes.get(running.key);
    if (note?.running) {
      delete note.running;
      this.write(running.key, note);
    }
    await running.pass?.drop();
  }

  private noteOf({ key, place: { projectId, sceneId } }: Running, pluginId: string): { note: Note | null; held: Promise<void> } {
    const made = this.notes.get(key);
    if (made || !sceneId) return { note: made ?? null, held: Promise.resolve() };
    const note: Note = { projectId, sceneId, pluginId, takes: [] };
    this.notes.set(key, note);
    const held = this.hold(key);
    held.catch(() => undefined);
    return { note, held };
  }

  /** A take of the running recording is finished. */
  keep(pluginId: string, take: RecordingChunkFinalizedEvent, nextPlace = 0, recording?: object): void {
    const running = this.running.get(recording);
    if (!running) return;
    const { key, last, pass, place: { bars, bpm, timeSignature } } = running;
    const latency = this.latencyOf(running);
    const { note } = this.noteOf(running, pluginId);
    if (!note) return;
    note.takes.push({ filePath: take.filePath, offset: takeOffset(take, last, barsToSeconds(bars, bpm, timeSignature), latency) });
    running.last = take;
    // In one write with the take: a crash finds the pass in the one or in the other.
    running.from = nextPlace;
    if (note.running) note.running = { from: take.recorderSampleEnd ?? 0, offset: nextPlace - latency || 0 };
    this.write(key, note);
    pass?.passed(take.recorderSampleEnd ?? 0);
  }

  /** The recording this file is a take of, while the take is on no track yet. */
  recordingOf(filePath: unknown): string | null {
    const all = [...this.notes, ...(this.restoring ? [[this.restoring.key, this.restoring.note] as const] : [])];
    return all.find(([, { takes }]) => takes.some((take) => take.filePath === filePath))?.[0] ?? null;
  }

  /** The panel put this file on a track. */
  placed(filePath: unknown): void {
    for (const [key, note] of this.notes) {
      const at = note.takes.findIndex((take) => take.filePath === filePath);
      if (at < 0) continue;
      note.takes.splice(at, 1);
      this.write(key, note);
      return;
    }
  }

  /** Places what pages that are gone have left for the open project. */
  recover(): Promise<void> {
    this.recovering = this.recovering.then(async () => {
      const { locks } = navigator;
      if (!locks) return;
      const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? '').filter((key) => key.startsWith(PREFIX) && !this.notes.has(key));
      for (const key of keys) {
        await locks.request(key, { ifAvailable: true }, async (lock) => {
          // One recording that cannot be brought back does not keep the others.
          if (lock) await this.restore(key).catch((error: unknown) => { console.warn('[LostTakes] a recording was not brought back:', error); });
        });
      }
      if (this.host.pieces) {
        await removePieces(this.host.pieces.store, async (recording) => localStorage.getItem(PREFIX + recording) === null
          && await locks.request(PREFIX + recording, { ifAvailable: true }, (lock) => lock !== null) === true);
      }
    }).catch((error: unknown) => { console.warn('[LostTakes] a recording was not brought back:', error); });
    return this.recovering;
  }

  private async restore(key: string): Promise<void> {
    let note: Note;
    try { note = JSON.parse(localStorage.getItem(key) ?? '') as Note; } catch { localStorage.removeItem(key); return; }
    const now = this.host.place();
    if (note.projectId !== now.projectId) return;
    const sceneId = this.host.hasScene(note.sceneId) ? note.sceneId : now.sceneId;
    if (!sceneId) return;
    const call = async (method: string, ...args: unknown[]): Promise<unknown> => {
      const answer = await this.host.invoke(note.pluginId, method, args, sceneId);
      if (failed(answer)) throw Error(`${method} was refused`);
      return answer;
    };
    this.restoring = { key, note };
    let count = 0;
    const placeAll = async (): Promise<void> => {
      while (note.takes.length > 0) {
        const [{ filePath, offset }] = note.takes;
        const track = await call('createTrack', { name: `Recovered take ${count + 1}` }) as { id: string };
        await call('writeAudioClip', track.id, filePath);
        await call('setTrackMute', track.id, true);
        if (offset !== 0) await call('setAudioOffsetSamples', track.id, offset);
        // One at a time, so that a take is never placed twice.
        note.takes.shift();
        this.store(key, note);
        count += 1;
      }
    };
    try {
      // The finished takes first: they do not depend on what became of the pass.
      await placeAll();
      await this.finishPass(key, note);
      await placeAll();
    } finally {
      if (count > 0) this.host.tell(count);
    }
  }

  /** Makes the pass that was cut off a take like the others. One that cannot be read or saved stays for the next time the page is opened. */
  private async finishPass(key: string, note: Note): Promise<void> {
    const { running } = note;
    if (!running || !this.host.pieces || this.tried.has(key)) return;
    this.tried.add(key);
    const { store, save } = this.host.pieces;
    try {
      const pass = await readPass(store, key.slice(PREFIX.length), running.from, running.damaged);
      if (pass) note.takes.push({ filePath: await save(pass), offset: running.offset });
      delete note.running;
    } catch (error) {
      console.warn('[LostTakes] the running take was not brought back:', error);
      const why = error instanceof UnreadablePiece ? 'damaged' : noRoom(error) ? 'room' : 'other';
      // Next time, what can be read of it is all there is.
      if (why === 'damaged') running.damaged = true;
      if (running.told !== why) this.host.tellLeft?.(why);
      running.told = why;
    }
    this.write(key, note);
  }

  /** Held until the page goes, however it goes. */
  private hold(key: string): Promise<void> {
    return new Promise((resolve, reject) => {
      if (navigator.locks) navigator.locks.request(key, () => { resolve(); return new Promise<void>(() => undefined); }).catch(reject);
      else resolve();
    });
  }

  private store(key: string, note: Note): void {
    if (note.takes.length > 0 || note.running) localStorage.setItem(key, JSON.stringify(note));
    else localStorage.removeItem(key);
  }

  private write(key: string, note: Note): void {
    try { this.store(key, note); } catch { /* A full storage must not stop the recording; the takes are then only as safe as the page. */ }
  }
}
