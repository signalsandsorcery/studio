import { PAGE_HOME } from './browserWorklets';
import type { NormalizedMidiNote, PluginTrackSnapshot } from './browserAudioEngine';

interface Control {
  memory: WebAssembly.Memory;
  rpc_input(size: number): number;
  rpc_dispatch(): number;
  rpc_length(): number;
  transport_position(rate: number, bpm: number, beat: number, elapsed: number): number;
  transport_clip_beats?(startSeconds: number, endSeconds: number, recordedBpm: number, lastOnset: number): number;
}

let control: Control | undefined;
let enabled = false;
let modulePromise: Promise<WebAssembly.Module> | undefined;
let serial = 0;

/** How long the engine module may take to download and compile before the load fails with words. */
export const GRIMOIRE_LOAD_TIMEOUT_MS = 15_000;

let lastLoadError: string | undefined;

/** Why the last engine load failed, or undefined when it loaded (or has not been tried). */
export function grimoireLoadError() { return lastLoadError; }

/** The page says what happened; the log keeps why. */
function notDownloaded(why: string): Error {
  console.warn('Grimoire WASM was not downloaded:', why);
  return Error('the audio engine could not be downloaded');
}

export function grimoireModule() {
  if (modulePromise) return modulePromise;
  // A response that hangs must fail like one that errors: abort it and say so, never wait forever.
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(Error(`the audio engine took longer than ${GRIMOIRE_LOAD_TIMEOUT_MS / 1000} s to load`));
    }, GRIMOIRE_LOAD_TIMEOUT_MS);
  });
  const response = fetch(`${PAGE_HOME}sampler/grimoire_web_sampler.wasm?v=6`, { signal: abort.signal }).then(reply => {
    if (!reply.ok) throw notDownloaded(`HTTP ${reply.status}`);
    // The gateway answers a missing file under the page's address with the app's page and status 200, never 404. Say that in
    // the same words, before the compiler refuses the page for its type.
    const type = reply.headers?.get?.('content-type');
    if (type && !type.toLowerCase().startsWith('application/wasm')) {
      throw notDownloaded(`the server sent ${type.split(';')[0].trim()}`);
    }
    return reply;
  });
  return modulePromise = Promise.race([WebAssembly.compileStreaming(response), timedOut])
    .finally(() => clearTimeout(timer))
    .catch(error => {
      modulePromise = undefined;
      const ours = error instanceof Error && error.message.startsWith('the audio engine ');
      if (ours) throw error;
      // A fetch that finds no server is a TypeError; anything else came from the compiler.
      if (error instanceof TypeError) throw notDownloaded(String(error));
      console.warn('Grimoire WASM did not compile:', error);
      throw Error('the audio engine could not be started in this browser');
    });
}

export function usesGrimoire() { return enabled; }
export function grimoireReady() { return !!control; }

// Live playback and stem rendering must submit the same loop to Grimoire.
// Clip bounds are recorded in seconds, while note starts are clip-relative beats.
export function clipLoopBeats(raw: unknown, notes: readonly NormalizedMidiNote[]): number {
  const clip = raw as { startTime?: number; endTime?: number; tempo?: number } | null;
  if (typeof clip?.endTime !== 'number' || typeof clip.tempo !== 'number') return 0;
  const start = typeof clip.startTime === 'number' ? clip.startTime : 0;
  const last = notes.reduce((beat, note) => Math.max(beat, note.startBeat), 0);
  if (control?.transport_clip_beats) {
    return control.transport_clip_beats(start, clip.endTime, clip.tempo, last);
  }
  // Keep the existing preview and cached v3 WASM behavior during rollout.
  const span = (clip.endTime - start) * clip.tempo / 60;
  return Number.isFinite(span) && last < span ? span : 0;
}

export async function initGrimoire() {
  enabled = true;
  if (control) return;
  try {
    const module = await grimoireModule();
    // Not `new WebAssembly.Instance`: in the page itself, older versions of Chrome (113 on Android 14) refuse that for a module of this size.
    const api = (await WebAssembly.instantiate(module)).exports as unknown as Control;
    if (!api.rpc_dispatch || !api.rpc_input || !api.rpc_length || !api.transport_position) throw Error('the audio engine that was downloaded does not fit this page');
    control = api;
    lastLoadError = undefined;
  } catch (error) {
    lastLoadError = error instanceof Error && error.message ? error.message : String(error);
    throw error;
  }
}

export interface RenderAnchor {
  frame: number;
  beat: number;
  bpm: number;
}

export function beatAt(anchor: RenderAnchor, rate: number, frame: number) {
  if (!control) throw Error('Playback is not ready yet. Try again in a moment.');
  return control.transport_position(rate, anchor.bpm, anchor.beat, Math.max(0, frame - anchor.frame));
}

export interface SceneSnapshot {
  projectId: string;
  activeSceneId: string | null;
  scenes: Record<string, { timeSignature?: string; bars?: number; panelBuses?: Record<string, unknown>; levelDb?: number; animations?: unknown }>;
}

// Only send opaque IDs. No audio, project content or filesystem paths cross the RPC boundary.
export function launchGrimoireScene(snapshot: SceneSnapshot, tracks: PluginTrackSnapshot[]) {
  if (!control || !snapshot.activeSceneId) return [];
  const id = ++serial;
  const params = {
    sceneId: snapshot.activeSceneId, scenes: Object.keys(snapshot.scenes),
    tracks: tracks.map(t => [t.id, t.sceneId ?? '']),
  };
  const input = new TextEncoder().encode(JSON.stringify({jsonrpc:'2.0', id, method:'studio.scene.launch', params}));
  const address = control.rpc_input(input.length);
  if (!address) throw Error('This scene is too large for the audio engine. Remove some tracks or scenes, then try again.');
  new Uint8Array(control.memory.buffer, address, input.length).set(input);
  const ptr = control.rpc_dispatch();
  const reply = JSON.parse(new TextDecoder().decode(
    new Uint8Array(control.memory.buffer, ptr, control.rpc_length())
  ));
  if (reply.id !== id || !reply.result?.launched || reply.result.sceneId !== params.sceneId ||
      !Array.isArray(reply.result.activeTracks)) throw Error('The audio engine did not take this scene. Reload the page, then press Play again.');
  const byId = new Map(tracks.map(t => [t.id, t]));
  return (reply.result.activeTracks as string[]).map(key => byId.get(key)!);
}
