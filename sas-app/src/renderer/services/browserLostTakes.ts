/**
 * The finished takes of a recording that are on no track yet: a crash cut it short, or the page went before the panel
 * placed them.
 *
 * A panel puts takes on tracks when the recording is stopped, or later, when their scene is open again. Until then only a
 * note here names them, so that their audio is not swept away. Each recording has its own note, and the page that made it
 * holds a lock with the note's name: a note whose lock is free has no page any more, and its takes are placed in their
 * scene, where the panel would have put them. The pass that a crash cut off is lost.
 */
import type { RecordingChunkFinalizedEvent } from '../../shared/types/plugin-sdk.types';
import { PLUGIN_ERROR_IPC_KEY } from '../../shared/plugin-error-ipc';
import { barsToSeconds } from '../../shared/utils/time-signature';

const PREFIX = 'sas-recording:';

interface Note {
  projectId: string;
  sceneId: string;
  pluginId: string;
  takes: { filePath: string; offset: number }[];
}
/** The open project, its scene now, and what places a take there. `latency` is how late the microphone hears the loop, in frames. */
export type RecordingPlace = { projectId: string; sceneId: string | null; bars: number; bpm: number; timeSignature: string; latency: number };

export interface LostTakesHost {
  place(): RecordingPlace;
  hasScene(sceneId: string): boolean;
  invoke(pluginId: string, method: string, args: unknown[], sceneId: string): Promise<unknown>;
  tell(count: number): void;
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

export class BrowserLostTakes {
  /** The notes of this page's recordings, by their key. */
  private readonly notes = new Map<string, Note>();
  /** The recording that runs. Its takes belong to the scene it began in, wherever the musician looks meanwhile. */
  private running: { key: string; place: RecordingPlace; last: RecordingChunkFinalizedEvent | null } | null = null;
  private restoring: { key: string; note: Note } | null = null;
  private recovering: Promise<void> = Promise.resolve();

  constructor(private readonly host: LostTakesHost) {}

  begin(): void {
    this.running = { key: PREFIX + crypto.randomUUID(), place: this.host.place(), last: null };
  }

  /** A take of the running recording is finished. */
  keep(pluginId: string, take: RecordingChunkFinalizedEvent): void {
    if (!this.running) return;
    const { key, last, place: { projectId, sceneId, bars, bpm, timeSignature, latency } } = this.running;
    if (!sceneId) return;
    const note = this.notes.get(key) ?? { projectId, sceneId, pluginId, takes: [] };
    if (!this.notes.has(key)) this.hold(key);
    this.notes.set(key, note);
    note.takes.push({ filePath: take.filePath, offset: takeOffset(take, last, barsToSeconds(bars, bpm, timeSignature), latency) });
    this.running.last = take;
    this.write(key, note);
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
        await locks.request(key, { ifAvailable: true }, async (lock) => { if (lock) await this.restore(key); });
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
    const { length } = note.takes;
    for (let i = 0; i < length; i += 1) {
      const [{ filePath, offset }] = note.takes;
      const track = await call('createTrack', { name: `Recovered take ${i + 1}` }) as { id: string };
      await call('writeAudioClip', track.id, filePath);
      await call('setTrackMute', track.id, true);
      if (offset !== 0) await call('setAudioOffsetSamples', track.id, offset);
      // One at a time, so that a take is never placed twice.
      note.takes.shift();
      if (note.takes.length > 0) localStorage.setItem(key, JSON.stringify(note));
      else localStorage.removeItem(key);
    }
    if (length > 0) this.host.tell(length);
  }

  /** Held until the page goes, however it goes. */
  private hold(key: string): void {
    void navigator.locks?.request(key, () => new Promise<void>(() => undefined)).catch(() => undefined);
  }

  private write(key: string, note: Note): void {
    try {
      if (note.takes.length > 0) localStorage.setItem(key, JSON.stringify(note));
      else localStorage.removeItem(key);
    } catch { /* A full storage must not stop the recording; the takes are then only as safe as the page. */ }
  }
}
