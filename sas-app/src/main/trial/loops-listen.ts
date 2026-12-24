/**
 * Listening to a loop on Desktop: by itself once, or in step with the playing scene. The app's preview player begins at the
 * start of its file and has no clock of the scene, so the file is turned to begin with the bar the scene will be in, and the
 * start is timed to that bar. The timer is good to some milliseconds; the loop that is placed on a track is exact.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildWav, parseWavHeader, tileWav } from '../../shared/audio/loop-wav';
import type { DeckState } from '../../shared/types/deck.types';
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import { cancelPendingPreviewStart, deferPreviewStart } from '../services/preview-quantize';

export interface ListenEngine {
  previewStopAndReset(): Promise<BridgeResult<{ success: boolean }>>;
  previewLoadFile(file: string): Promise<BridgeResult<{ success: boolean }>>;
  previewPlay(): Promise<BridgeResult<{ success: boolean }>>;
  previewGetState(): Promise<BridgeResult<{ isPlaying?: boolean; loadedFilePath?: string }>>;
  deckGetState(deck: string): Promise<BridgeResult<{ state: DeckState }>>;
}

/** Time for writing and loading the file, in seconds. */
const HEAD_START = 0.35;
/** With the scene it goes on for about this long. */
const LONG = 60;
const LOOK_EVERY = 400;
const CANNOT = 'This loop cannot be played just now.';

type Clock = Pick<DeckState, 'isPlaying' | 'phase' | 'loopLengthSeconds' | 'loopBars'>;
/** The next bar line there is time for: how many seconds away, and which bar of a loop of `bars` bars it begins. Null while the scene stands still. */
export function nextLine(deck: Clock | null, bars: number): { wait: number; bar: number; barSeconds: number } | null {
  if (!deck?.isPlaying || !deck.loopBars || !(deck.loopBars > 0) || !(deck.loopLengthSeconds > 0)) return null;
  const barSeconds = deck.loopLengthSeconds / deck.loopBars;
  const at = Math.min(1, Math.max(0, deck.phase)) * deck.loopLengthSeconds;
  const line = Math.ceil((at + HEAD_START) / barSeconds);
  return { wait: line * barSeconds - at, bar: (line % deck.loopBars) % bars, barSeconds };
}

/** The loop beginning with `bar`, round and round for about a minute. */
export function turned(wav: Uint8Array, bar: number, bars: number): Uint8Array {
  const fmt = parseWavHeader(wav);
  const frames = Math.floor(fmt.dataSize / fmt.blockAlign);
  const cut = Math.round((frames * bar) / bars) * fmt.blockAlign;
  const sound = wav.subarray(fmt.dataStart, fmt.dataStart + frames * fmt.blockAlign);
  const out = new Uint8Array(sound.length);
  out.set(sound.subarray(cut));
  out.set(sound.subarray(0, cut), sound.length - cut);
  const once = buildWav({ ...fmt, dataSize: out.length }, out);
  const seconds = frames / fmt.sampleRate;
  return tileWav(once, parseWavHeader(once), Math.max(1, Math.round(LONG / seconds)) * seconds);
}

export class LoopListening {
  private now: { id: string; file: string } | null = null;
  private turn = 0;
  private look: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly engineOf: () => Promise<ListenEngine>, private readonly ended: (id: string) => void) {}

  async start(id: string, wav: Uint8Array, bars: number): Promise<void> {
    await this.stop();
    const turn = this.turn;
    const engine = await this.engineOf();
    cancelPendingPreviewStart();
    await engine.previewStopAndReset();
    const deck = await engine.deckGetState('loop-a').catch(() => null);
    const asked = performance.now();
    const line = nextLine(deck?.ok ? deck.data?.state ?? null : null, bars);
    const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sas-loop-listen-'));
    const file = path.join(folder, `${path.basename(id)}.wav`);
    try {
      await fs.promises.writeFile(file, line ? turned(wav, line.bar, bars) : wav);
      const loaded = await engine.previewLoadFile(file);
      if (!loaded.ok || !loaded.data?.success) throw Error(CANNOT);
    } catch (error) {
      await drop(file);
      throw error;
    }
    if (turn !== this.turn) return drop(file);
    this.now = { id, file };
    const play = async (): Promise<void> => {
      const played = await engine.previewPlay();
      if (!played.ok) throw Error(CANNOT);
    };
    let wait = 0;
    if (line) {
      const round = bars * line.barSeconds;
      wait = line.wait - (performance.now() - asked) / 1000;
      // The line has gone by: the same bar comes again one round later.
      while (wait < 0) wait += round;
      deferPreviewStart(wait, play, (error) => {
        console.warn('[loops] the preview did not start', error);
        void this.finish(turn, engine);
      });
    } else {
      try {
        await play();
      } catch (error) {
        await this.stop();
        throw error;
      }
    }
    this.look = setTimeout(() => void this.watch(turn, engine, line !== null), wait * 1000 + LOOK_EVERY);
  }

  /** Stopped by the person: nobody has to be told. */
  async stop(): Promise<void> {
    this.turn += 1;
    clearTimeout(this.look);
    const { now } = this;
    this.now = null;
    if (!now) return;
    cancelPendingPreviewStart();
    await this.engineOf().then((engine) => engine.previewStopAndReset()).catch((error: unknown) => console.warn('[loops] the preview did not stop', error));
    await drop(now.file);
  }

  /** Until the file is over, another sound is in the player, or the scene starts or stops. */
  private async watch(turn: number, engine: ListenEngine, withScene: boolean): Promise<void> {
    const [player, deck] = await Promise.all([engine.previewGetState().catch(() => null), engine.deckGetState('loop-a').catch(() => null)]);
    if (turn !== this.turn || !this.now) return;
    const sound = player?.ok ? player.data : null;
    const other = Boolean(sound?.loadedFilePath) && path.basename(sound!.loadedFilePath!) !== path.basename(this.now.file);
    const turnedAround = Boolean(deck?.ok && deck.data) && deck!.data!.state.isPlaying !== withScene;
    if (sound?.isPlaying && !other && !turnedAround) this.look = setTimeout(() => void this.watch(turn, engine, withScene), LOOK_EVERY);
    else await this.finish(turn, engine, other);
  }

  private async finish(turn: number, engine: ListenEngine, other = false): Promise<void> {
    if (turn !== this.turn || !this.now) return;
    const { id, file } = this.now;
    this.turn += 1;
    clearTimeout(this.look);
    this.now = null;
    // Another panel's sound goes on.
    if (!other) await engine.previewStopAndReset().catch(() => null);
    await drop(file);
    this.ended(id);
  }
}

const drop = (file: string): Promise<void> => fs.promises.rm(path.dirname(file), { recursive: true, force: true }).catch(() => undefined);
