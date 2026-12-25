/**
 * The main process's part of the panel for loops from words, in an app that is built for trying it. The rules are shared with
 * Web (shared/audio/loops-from-words). A loop that is used becomes audio in the project like any other; what was only made is
 * kept beside the app's other data, as the transitions are.
 */
import { BrowserWindow, ipcMain, session } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { Worker } from 'worker_threads';
import { harvestAway, type Away, type FromAway } from '../../shared/audio/loops-from-words/away';
import { LoopMaker, sceneLong, type KeptLoop, type LoopBatch } from '../../shared/audio/loops-from-words/maker';
import { PANEL_ID } from '../../shared/audio/loops-from-words/name';
import { LOOPS_MANIFEST, loopsPlugin } from '../../shared/audio/loops-from-words/plugin';
import type { LoopsState } from '../../shared/audio/loops-from-words/studio';
import type { LoopWish } from '../../shared/audio/loops-from-words/wish';
import { AudioToolInstallerService } from '../services/audio-tool-installer';
import { activeCoreDocument } from '../services/core-document-runtime';
import { accountService, madeSoundStore } from '../services/made-sounds';
import { serveSkill } from '../services/plugin-skill-handlers';
import { userIntentHandler } from '../services/user-intent';
import type { TrialBuiltin } from '../trial-panels';
import { LOOP_SKILLS, loopActions } from './loops-actions';
import { LoopListening } from './loops-listen';

const LONGEST_WAIT = 350_000;
const NO_PROJECT = 'Open a project first.';

async function inFolder<T>(work: (folder: string) => Promise<T>): Promise<T> {
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sas-word-loops-'));
  try {
    return await work(folder);
  } finally {
    await fs.promises.rm(folder, { recursive: true, force: true });
  }
}

/** The audio tool's stretch. It is told two tempos; only how they relate matters. */
const stretch = (wav: Uint8Array, speed: number): Promise<Uint8Array> => inFolder(async (folder) => {
  const { runTimeStretch } = await import('../services/time-stretch-service');
  const [from, to] = [path.join(folder, 'in.wav'), path.join(folder, 'out.wav')];
  await fs.promises.writeFile(from, wav);
  const made = await runTimeStretch(AudioToolInstallerService.getBinaryPath(), from, to, 100, 100 * speed, 60_000);
  if (!made.success) throw Error(made.error ?? 'The loop could not be brought to the tempo.');
  return new Uint8Array(await fs.promises.readFile(to));
});

function startThread(): Away {
  const thread = new Worker(path.join(__dirname, 'loops-thread.js'));
  return {
    post: (message) => thread.postMessage(message),
    hear: (message, broken) => {
      thread.on('message', (one: FromAway) => message(one));
      thread.once('error', broken);
      thread.once('exit', () => broken(Error('The loops were not finished.'))); // no news after an answer
    },
    end: () => void thread.terminate(),
  };
}

const tell = (what: string, value: unknown): void => {
  for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed()) window.webContents.send(`trial:word-loops:${what}`, value);
};
const projectId = (): string | null => activeCoreDocument()?.state.id ?? null;

/** One Undo step: the panel's own way of adding a loop, with a copy that goes once it is in the project. */
async function place(maker: LoopMaker, sceneId: string, bars: number, name: string, batch: LoopBatch, loop: KeptLoop): Promise<void> {
  const project = projectId();
  const wav = sceneLong(await maker.sound(loop), batch, bars);
  const { keepCoreScratchSample } = await import('../services/core-sample-tracks');
  const { keepInScratch } = await import('../services/sample-fit-scratch');
  const { invokePluginHostMethod } = await import('../ipc-plugin-host');
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sas-word-loops-'));
  try {
    const source = path.join(dir, 'loop.wav');
    await fs.promises.writeFile(source, wav);
    const sample = await keepInScratch({ dir, made: new Map() }, source, {
      filename: `${name}.wav`, filePath: source, bpm: batch.bpm, durationBars: bars, md5Hash: createHash('md5').update(wav).digest('hex'),
    });
    if (project === null || project !== projectId()) throw Error('The project changed; the loop was not placed.');
    await keepCoreScratchSample(sample, loop.id, dir);
    await invokePluginHostMethod(PANEL_ID, 'createSampleTrack', [sample.id, { name }], sceneId);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

export { normalProjectRefusal as projectRefusal } from './apart';

let started = false;
/** Called once, before the window is made: the window's page gets the panel's own door. */
export function startTrialPanels(): void {
  if (started) return;
  started = true;
  session.defaultSession.registerPreloadScript({ type: 'frame', filePath: path.join(__dirname, 'loops-preload.js') });
  const maker = new LoopMaker({
    ...accountService('gateway loops from words', LONGEST_WAIT),
    harvest: (audio, plan, signal) => harvestAway(startThread, audio, plan, stretch, signal),
    store: madeSoundStore('word-loops', 'This loop is not on this computer any more. Create it again.'),
  });
  const listening = new LoopListening(async () => (await import('../../audio-engine/engine-client')).getSharedEngine(), (id) => tell('ended', id));
  const state = (): LoopsState => ({ underWay: maker.underWay, left: maker.left });
  maker.watch(() => tell('changed', state()));
  const actions = loopActions({ maker, listening, projectId, place: (...what) => place(maker, ...what) });
  for (const [id, handler] of Object.entries(actions)) serveSkill(PANEL_ID, id, { handler });

  ipcMain.handle('trial:word-loops:state', async () => state());
  ipcMain.handle('trial:word-loops:askUsage', async () => maker.askUsage());
  ipcMain.handle('trial:word-loops:batches', async (_event, sceneId: string) => {
    const project = projectId();
    return project ? maker.batches(project, sceneId) : [];
  });
  ipcMain.handle('trial:word-loops:make', userIntentHandler('trial:word-loops:make', async (_event, sceneId: string, wish: LoopWish) => {
    const project = projectId();
    return project ? maker.make(project, sceneId, wish) : { ok: false, error: NO_PROJECT };
  }));
  ipcMain.handle('trial:word-loops:stop', async () => maker.stop());
  ipcMain.handle('trial:word-loops:remove', userIntentHandler('trial:word-loops:remove', async (_event, batchId: string) => {
    const project = projectId();
    if (project) await maker.remove(project, batchId);
  }));
  ipcMain.handle('trial:word-loops:listen', async (_event, batch: LoopBatch, loop: KeptLoop) => listening.start(loop.id, await maker.sound(loop), batch.bars));
  ipcMain.handle('trial:word-loops:silence', async () => listening.stop());
  ipcMain.handle('trial:word-loops:place', userIntentHandler('trial:word-loops:place',
    async (_event, sceneId: string, bars: number, name: string, batch: LoopBatch, loop: KeptLoop) => place(maker, sceneId, bars, name, batch, loop)));
}

export const TRIAL_BUILTINS: readonly TrialBuiltin[] = [{
  // The panel is drawn by the window (components/loops-from-words/trial-desktop.ts).
  plugin: loopsPlugin(() => null, LOOP_SKILLS) as TrialBuiltin['plugin'], manifest: LOOPS_MANIFEST, sortOrder: 15, defaultEnabled: true,
}];
