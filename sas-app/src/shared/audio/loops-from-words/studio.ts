/** What the panel for loops from words asks of the host it is drawn in. Web answers in the page, Desktop in its main process. */
import type { KeptLoop, LoopBatch, LoopReply, LoopsUnderWay, LoopUsage } from './maker';
import type { LoopWish } from './wish';

export interface LoopsState { underWay: LoopsUnderWay | null; left: LoopUsage | null }

export interface LoopsStudio {
  state(): LoopsState;
  /** Called when the state or a list has changed. */
  watch(changed: () => void): () => void;
  askUsage(): Promise<void>;
  /** What was made for a scene of the open project, the newest first. */
  batches(sceneId: string): Promise<LoopBatch[]>;
  make(sceneId: string, wish: LoopWish): Promise<LoopReply<LoopBatch>>;
  stop(): void;
  remove(batchId: string): Promise<void>;
  /** Plays a loop by itself, or round and round with the playing scene. `ended` is called when it is over. */
  listen(batch: LoopBatch, loop: KeptLoop, ended: () => void): Promise<void>;
  silence(): Promise<void>;
  /** A new track of the panel that plays the loop for all `bars` of the scene: one step for Undo. */
  place(sceneId: string, bars: number, name: string, batch: LoopBatch, loop: KeptLoop): Promise<void>;
}
