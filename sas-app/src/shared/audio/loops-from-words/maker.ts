/**
 * Makes loops from words for a scene, and keeps what came until it is deleted: each was paid for. One request at a time, and
 * never a second one by itself. The account, the measuring (it takes seconds of work) and the place to keep sound are the host's.
 */
import { parseWavHeader, tileWav } from '../loop-wav';
import type { TransitionStore } from '../../sasplay/transition-book';
import { toErrorMessage } from '../../utils/error-message';
import type { LoopHarvest, MadeLoop } from './cut';
import { NOT_CONNECTED } from './no-service';
import { planLoops, type LoopPlan, type LoopWish } from './wish';

export interface LoopMakerHost {
  signedIn(): Promise<boolean>;
  /** A signed request to the account's service. */
  request(path: string, init: RequestInit): Promise<Response>;
  /** `harvestLoops` for a recording in base64, away from the page. */
  harvest(audio: string, plan: LoopPlan, signal: AbortSignal): Promise<LoopHarvest>;
  store: TransitionStore;
}

export interface KeptLoop extends Omit<MadeLoop, 'wav'> { id: string; place: string }
/** What one request brought. */
export interface LoopBatch {
  id: string;
  sceneId: string;
  at: string;
  words: string;
  /** What was sent, and what the service made of it. */
  sent: string;
  prompt: string;
  bars: number;
  bpm: number;
  quartersPerBar: number;
  /** The music it was made for, see `musicOf`. */
  music: string;
  loops: KeptLoop[];
  missed: KeptLoop[];
}

/** What is left of the day, as far as the service says it. */
export interface LoopUsage { left: number; songsLeft: number | null }
export interface LoopsUnderWay { projectId: string; sceneId: string; since: number; stage: 'service' | 'measuring' }
export type LoopReply<T> = { ok: true; data: T } | { ok: false; error: string };

const LONGEST_WAIT = 345_000;
export const IN_PAGE = 'page';
const WORDS = {
  signIn: 'Sign in to make loops.',
  busy: 'Loops are being made already. Wait for them, or stop them.',
  words: 'The service did not take these words. Say it in another way. This try may count for today.',
  used: 'You have used what one day allows. Try again tomorrow.',
  notConnected: 'This test build is not connected to the service that makes the sound. Nothing was asked for.',
  noService: 'The loops could not be made just now, and this does not count for today. Try again in a minute.',
  lost: 'The connection broke before the loops arrived. This try may count for today.',
  stopped: 'You stopped waiting. This try may still count for today.',
  odd: 'The service gave an answer that Studio does not know. This try may count for today.',
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

/** Why there are no loops. The service has a sentence of its own for a limit that is reached. */
export function loopRefusal(status: number, body: unknown): string {
  const detail = isObject(body) && isObject(body.detail) ? body.detail : {};
  if (status === 401 || status === 403) return WORDS.signIn;
  if (status === 429) return typeof detail.message === 'string' && detail.message.length < 200 ? detail.message : WORDS.used;
  if (status === 422) return WORDS.words;
  if (status === NOT_CONNECTED) return WORDS.notConnected;
  return WORDS.noService;
}

/** `audio` of /v1/me/usage, or what came with the loops. */
export function usageOf(audio: unknown): LoopUsage | null {
  if (!isObject(audio)) return null;
  const { daily_remaining: day, monthly_remaining: month, daily_songs_used: used, daily_song_limit: limit } = audio;
  if (typeof day !== 'number') return null;
  return {
    left: typeof month === 'number' ? Math.min(day, month) : day,
    songsLeft: typeof used === 'number' && typeof limit === 'number' ? Math.max(0, limit - used) : null,
  };
}

/** Loops fit as long as this is the same: tempo, meter, bars and chords. */
export const musicOf = ({ bpm, bars, quartersPerBar, harmony }: LoopPlan): string =>
  JSON.stringify([bpm, bars, quartersPerBar, harmony.map(({ fromQn, toQn, name }) => [fromQn, toQn, name])]);

/** The loop as often in a row as fills a scene of `bars` bars. */
export const sceneLong = (wav: Uint8Array, { bpm, quartersPerBar }: Pick<LoopBatch, 'bpm' | 'quartersPerBar'>, bars: number): Uint8Array =>
  tileWav(wav, parseWavHeader(wav), (bars * quartersPerBar * 60) / bpm);

function readBatches(text: string | null): LoopBatch[] {
  try {
    const { version, batches } = JSON.parse(text ?? '{}') as { version?: unknown; batches?: unknown };
    return version === 1 && Array.isArray(batches)
      ? batches.filter((one): one is LoopBatch => isObject(one) && typeof one.id === 'string' && typeof one.sceneId === 'string' && Array.isArray(one.loops) && Array.isArray(one.missed))
      : [];
  } catch {
    return [];
  }
}

export class LoopMaker {
  private running: { abort: AbortController; now: LoopsUnderWay } | null = null;
  private usage: LoopUsage | null = null;
  /** Sounds that found no room in the browser: they were paid for, so they are here until the page goes. */
  private readonly inPage = new Map<string, Uint8Array<ArrayBuffer>>();
  private count = 0;
  private readonly watchers = new Set<() => void>();
  /** One change of a list after the other. */
  private turn: Promise<unknown> = Promise.resolve();

  constructor(private readonly host: LoopMakerHost) {}

  /** Called when the list, the work under way or what is left of the day has changed. */
  watch = (changed: () => void): (() => void) => {
    this.watchers.add(changed);
    return () => { this.watchers.delete(changed); };
  };
  private tell(): void { for (const watch of this.watchers) watch(); }

  get underWay(): LoopsUnderWay | null { return this.running?.now ?? null; }
  get left(): LoopUsage | null { return this.usage; }

  /** Asks the account what is left of the day. Costs nothing; without an answer nothing is claimed. */
  async askUsage(): Promise<void> {
    if (!(await this.host.signedIn())) return;
    const body: unknown = await this.host.request('/v1/me/usage', { method: 'GET' }).then((reply) => (reply.ok ? reply.json() : null)).catch(() => null);
    this.usage = (isObject(body) ? usageOf(body.audio) : null) ?? this.usage;
    this.tell();
  }

  /** What was made for a scene, the newest first. */
  batches = async (projectId: string, sceneId: string): Promise<LoopBatch[]> =>
    readBatches(await this.host.store.index(projectId)).filter((batch) => batch.sceneId === sceneId).reverse();

  stop = (): void => { this.running?.abort.abort(); };

  async make(projectId: string, sceneId: string, wish: LoopWish): Promise<LoopReply<LoopBatch>> {
    if (this.running) return fail(WORDS.busy);
    const planned = planLoops(wish);
    if (!planned.ok) return planned;
    const abort = new AbortController();
    this.running = { abort, now: { projectId, sceneId, since: Date.now(), stage: 'service' } };
    this.tell();
    try {
      return await this.makeOne(projectId, sceneId, wish, planned.plan, abort);
    } catch (error) {
      return fail(abort.signal.aborted ? WORDS.stopped : toErrorMessage(error));
    } finally {
      this.running = null;
      this.tell();
    }
  }

  private async makeOne(projectId: string, sceneId: string, wish: LoopWish, plan: LoopPlan, abort: AbortController): Promise<LoopReply<LoopBatch>> {
    const { signal } = abort;
    if (!(await this.host.signedIn())) return fail(WORDS.signIn);
    if (signal.aborted) throw signal.reason;
    let response: Response;
    let answer: unknown;
    let late = false;
    const timer = setTimeout(() => { late = true; abort.abort(); }, LONGEST_WAIT);
    try {
      response = await this.host.request('/v1/lyria/generate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(plan.request), signal,
      });
      answer = await response.json().catch((error: unknown) => { if (response.ok) throw error; return null; });
    } catch (error) {
      if (signal.aborted && !late) throw error;
      console.warn('[loops] no answer', error);
      return fail(WORDS.lost);
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) return fail(loopRefusal(response.status, answer));
    if (!isObject(answer) || typeof answer.audio_content !== 'string') return fail(WORDS.odd);
    this.usage = usageOf(answer.audio_usage_info) ?? this.usage;
    if (this.running) this.running.now = { ...this.running.now, stage: 'measuring' };
    this.tell();
    const audio = answer.audio_content;
    const { loops, missed } = await this.host.harvest(audio, plan, signal).catch((error: unknown): LoopHarvest => {
      if (signal.aborted) throw error;
      const wav = Uint8Array.from(atob(audio), (one) => one.charCodeAt(0));
      if (String.fromCharCode(...wav.subarray(0, 4)) !== 'RIFF') throw error;
      // It was paid for: what cannot be cut can still be listened to.
      return { loops: [], missed: [{
        passes: [], wav, misses: [`This is the whole recording. ${toErrorMessage(error)}`], unknown: [],
        measured: { bpm: null, offBeatMs: null, chordFit: null, wrongBars: [], movedSemitones: 0 },
      }] };
    });
    this.count += 1;
    const id = `loops-${Date.now().toString(36)}-${this.count}`;
    const keep = async (all: readonly MadeLoop[], kind: string): Promise<KeptLoop[]> => {
      const kept: KeptLoop[] = [];
      for (const [i, { wav, ...rest }] of all.entries()) {
        const name = `${id}-${kind}${i + 1}`;
        const bytes = new Uint8Array(wav);
        const place = await this.host.store.write(name, bytes).catch((error: unknown) => {
          console.warn('[loops] a sound could not be kept', error);
          this.inPage.set(name, bytes);
          return IN_PAGE;
        });
        kept.push({ ...rest, id: name, place });
      }
      return kept;
    };
    const batch: LoopBatch = {
      id, sceneId, at: new Date().toISOString(), words: wish.words.trim(), sent: String(plan.request.description),
      prompt: typeof answer.prompt_used === 'string' ? answer.prompt_used.slice(0, 8000) : '', bars: plan.bars, bpm: plan.bpm, quartersPerBar: plan.quartersPerBar, music: musicOf(plan),
      loops: await keep(loops, ''), missed: await keep(missed, 'miss'),
    };
    await this.change(projectId, (all) => [...all, batch]);
    return { ok: true, data: batch };
  }

  private change(projectId: string, edit: (all: LoopBatch[]) => LoopBatch[]): Promise<void> {
    const { store } = this.host;
    const run = async (): Promise<void> => {
      await store.keepIndex(projectId, JSON.stringify({ version: 1, batches: edit(readBatches(await store.index(projectId))) }));
      this.tell();
    };
    const next = this.turn.then(run, run);
    this.turn = next.catch(() => undefined);
    return next;
  }

  sound = async ({ id, place }: KeptLoop): Promise<Uint8Array<ArrayBuffer>> => this.inPage.get(id) ?? this.host.store.read(id, place);

  /** Deletes what one request brought. Loops that are in the scene have their own copy and stay. */
  async remove(projectId: string, batchId: string): Promise<void> {
    let gone: LoopBatch | undefined;
    await this.change(projectId, (all) => {
      gone = all.find(({ id }) => id === batchId);
      return all.filter(({ id }) => id !== batchId);
    });
    for (const { id, place } of [...gone?.loops ?? [], ...gone?.missed ?? []]) {
      if (!this.inPage.delete(id)) await this.host.store.remove(id, place).catch(() => undefined);
    }
  }
}
