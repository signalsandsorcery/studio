/** The door between the panel for loops from words and the main process. A preload script of its own: it is alone in its file, as the sandbox needs it. */
import { contextBridge, ipcRenderer } from 'electron';
import type { KeptLoop, LoopBatch, LoopReply } from '../../shared/audio/loops-from-words/maker';
import type { LoopsState } from '../../shared/audio/loops-from-words/studio';
import type { LoopWish } from '../../shared/audio/loops-from-words/wish';

export interface LoopsBridge {
  state(): Promise<LoopsState>;
  onChanged(callback: (state: LoopsState) => void): void;
  /** The loop with this id is over, or something else is played. */
  onEnded(callback: (id: string) => void): void;
  askUsage(): Promise<void>;
  batches(sceneId: string): Promise<LoopBatch[]>;
  make(sceneId: string, wish: LoopWish): Promise<LoopReply<LoopBatch>>;
  stop(): Promise<void>;
  remove(batchId: string): Promise<void>;
  listen(batch: LoopBatch, loop: KeptLoop): Promise<void>;
  silence(): Promise<void>;
  place(sceneId: string, bars: number, name: string, batch: LoopBatch, loop: KeptLoop): Promise<void>;
}

const call = (name: string) => (...args: unknown[]): Promise<never> => ipcRenderer.invoke(`trial:word-loops:${name}`, ...args) as Promise<never>;
const bridge: LoopsBridge = {
  onChanged: (callback) => { ipcRenderer.on('trial:word-loops:changed', (_event, state: LoopsState) => callback(state)); },
  onEnded: (callback) => { ipcRenderer.on('trial:word-loops:ended', (_event, id: string) => callback(id)); },
  state: call('state'), askUsage: call('askUsage'), batches: call('batches'), make: call('make'), stop: call('stop'), remove: call('remove'),
  listen: call('listen'), silence: call('silence'), place: call('place'),
};
contextBridge.exposeInMainWorld('sasTrialLoops', bridge);
