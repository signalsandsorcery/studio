/**
 * The Arranger's song as a WAV file on Web: Desktop's Mix (main/services/arranger/arrangement-export-plan.ts) - the song as it
 * is heard, 32-bit float, without the master's effects - with its tail rule and its report. It is made offline by the nodes Play
 * uses (browserSongMix.ts), then given to the browser's downloads. A master, stems and the Ableton hand-off need the desktop app.
 */
import type { SceneCatalog } from '@signalsandsorcery/arranger-contract';
import type { ArrangementExportSummary } from '../../shared/types/arrangement-editor.types';
import type { PluginAppToolResult } from '../../shared/types/plugin-sdk.types';
import { toErrorMessage } from '../../shared/utils/error-message';
import { sanitizeFileBaseName } from '../../shared/utils/sanitize-text';
import { stemWav } from './browserFreezeRender';
import type { BrowserProjectState } from './browserProjectPersistence';
import { mixSong, prepareSong } from './browserSongMix';
import { renderOffline } from './browserLoadWatch';

const RATE = 48000;
/** Desktop's tail: until the sound stays under this level, and never longer than this. */
const TAIL_SECONDS = 10;
const TAIL_FLOOR = 10 ** (-90 / 20);
/** The whole song is held in memory twice while the file is made: 20 minutes are 0.9 GB. */
const LONGEST_SECONDS = 20 * 60;

export type SongExportAnswer = PluginAppToolResult & { changes?: Record<string, unknown> };

interface Job {
  id: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  progress(): number;
  message: string;
  error?: string;
  summary?: ArrangementExportSummary;
  stop: AbortController;
}

export interface SongSound {
  audio: AudioBuffer;
  /** Where the song begins in `audio`, and how long it is with its tail. */
  from: number;
  frames: number;
}

/** What a file of this sound holds: its highest value, and whether both sides are the same. */
export function measureSong({ audio, from, frames }: SongSound): { peakDbfs: number | null; mono: boolean } {
  const [left, right] = [audio.getChannelData(0), audio.getChannelData(1)];
  let peak = 0;
  let mono = true;
  for (let i = from; i < from + frames; i += 1) {
    peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
    if (left[i] !== right[i]) mono = false;
  }
  return { peakDbfs: peak > 0 ? 20 * Math.log10(peak) : null, mono };
}

/** How many frames the song has with its own tail: up to the last value that can be heard, never less than the song. */
export function withTail(audio: AudioBuffer, from: number, song: number): number {
  let last = Math.min(audio.length, from + song + TAIL_SECONDS * RATE) - 1;
  const [left, right] = [audio.getChannelData(0), audio.getChannelData(1)];
  while (last >= from + song && Math.abs(left[last]) < TAIL_FLOOR && Math.abs(right[last]) < TAIL_FLOOR) last -= 1;
  return last + 1 - from;
}

/** The whole song in one buffer. `tail` in seconds, or null for as long as it sounds. */
export async function renderSong(
  project: BrowserProjectState, catalog: SceneCatalog, bpm: number, tail: number | null, signal: AbortSignal,
  progress: (percent: () => number, message: string) => void = () => undefined,
): Promise<SongSound> {
  const song = await prepareSong(project, catalog, bpm, RATE, signal, {
    done: (made, of) => progress(() => (made / of) * 50, `Made ${made} of ${of} layers`),
  });
  if (song.frames > LONGEST_SECONDS * RATE) throw Error(`A browser can write a song of up to ${LONGEST_SECONDS / 60} minutes. The desktop app writes longer ones.`);
  // The effects hold the sound back a little: that much more is made, and left out of the file.
  const wait = Math.ceil(RATE / 10);
  const length = song.frames + Math.round((tail ?? TAIL_SECONDS) * RATE) + wait;
  const ctx = new OfflineAudioContext(2, length, RATE);
  const mix = mixSong(ctx, ctx.destination, song, 0);
  try {
    if (!(await mix.ready())) throw Error('The ducking and curves could not be loaded. Try again.');
    signal.throwIfAborted();
    const from = Math.round(mix.latency * RATE);
    if (from > wait) throw Error('The effects hold the sound back too long.');
    mix.start(0, 0);
    progress(() => 50 + (ctx.currentTime / (length / RATE)) * 45, 'Mixing the song');
    const audio = await renderOffline(ctx);
    signal.throwIfAborted();
    return { audio, from, frames: tail === null ? withTail(audio, from, song.frames) : song.frames + Math.round(tail * RATE) };
  } finally {
    mix.close();
  }
}

function download(name: string, bytes: ArrayBuffer): void {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const answer = (action: string, message: string, changes: Record<string, unknown>): SongExportAnswer => ({ success: true, action, message, changes, data: changes });
const refused = (action: string, error: string): SongExportAnswer => ({ success: false, action, error, message: error });

/** One export at a time, followed by its job id. */
export class BrowserSongExport {
  private job: Job | null = null;

  constructor(private readonly render: typeof renderSong = renderSong, private readonly give: typeof download = download) {}

  runningId(): string | null {
    return this.job?.status === 'running' ? this.job.id : null;
  }

  begin(project: BrowserProjectState, catalog: SceneCatalog, bpm: number, params: Readonly<Record<string, unknown>>): SongExportAnswer {
    const action = 'arrangement_export';
    if (this.runningId()) return refused(action, 'An export is running already. Wait for it, or cancel it.');
    const outputs = params.outputs ?? ['mix'];
    if (!Array.isArray(outputs) || outputs.length !== 1 || outputs[0] !== 'mix') return refused(action, 'On Web the export is the Mix. A master, stems and the Ableton hand-off are in the desktop app.');
    const { tail = 'auto' } = params;
    if (tail !== 'auto' && !(typeof tail === 'number' && tail >= 0 && tail <= 30)) return refused(action, 'A fixed tail must be between 0 and 30 seconds.');
    const job: Job = { id: crypto.randomUUID(), status: 'running', progress: () => 0, message: 'Making the layers', stop: new AbortController() };
    this.job = job;
    const name = `${sanitizeFileBaseName(typeof params.name === 'string' ? params.name : undefined, 'song', '_')}.wav`;
    void this.make(job, name, () => this.render(project, catalog, bpm, tail === 'auto' ? null : tail as number, job.stop.signal, (percent, message) => {
      job.progress = percent;
      job.message = message;
    }));
    return answer(action, 'The export has started.', { jobId: job.id });
  }

  private async make(job: Job, name: string, render: () => Promise<SongSound>): Promise<void> {
    try {
      const sound = await render();
      if (job.status !== 'running') return;
      const { peakDbfs, mono } = measureSong(sound);
      this.give(name, stemWav(sound.audio, sound.from, sound.frames));
      job.summary = {
        folder: '', files: [{ kind: 'mix', label: name, path: name, bitDepth: 32, sampleRate: RATE, peakDbfs }],
        lengthSeconds: sound.frames / RATE, sampleRate: RATE, master: null, nullTest: null, monoContent: mono, abletonBundle: null,
        metadataPath: null, staleStemsRendered: 0, warnings: mono ? ['MONO_CONTENT: both sides are the same'] : [],
      };
      job.status = 'completed';
    } catch (error) {
      if (job.status !== 'running') return;
      job.status = 'failed';
      job.error = toErrorMessage(error);
    }
  }

  cancel(jobId?: string): SongExportAnswer {
    const { job } = this;
    if (!job || job.status !== 'running' || (jobId && jobId !== job.id)) return refused('arrangement_export_cancel', 'No export is running.');
    job.status = 'cancelled';
    job.stop.abort();
    return answer('arrangement_export_cancel', 'The export is cancelled. Nothing was written.', { jobId: job.id });
  }

  has(name: string): boolean {
    return name === 'get_job_status' || name === 'wait_for_job';
  }

  /** Desktop's two job tools, for the dialog. An export says how it stands at once, so waiting for it is asking again. */
  async run(name: string, params: unknown): Promise<SongExportAnswer> {
    const jobId = params !== null && typeof params === 'object' && 'jobId' in params ? params.jobId : undefined;
    const { job } = this;
    if (!job || job.id !== jobId) return refused(name, 'There is no such job.');
    const error = job.status === 'cancelled' ? 'CANCELLED: the export was cancelled' : job.error;
    return answer(name, job.message, {
      jobId, status: job.status, progress: job.status === 'completed' ? 100 : Math.min(99, job.progress()), progressMessage: job.message,
      ...(error ? { error } : {}), ...(job.summary ? { result: { success: true, changes: job.summary } } : {}),
    });
  }
}
