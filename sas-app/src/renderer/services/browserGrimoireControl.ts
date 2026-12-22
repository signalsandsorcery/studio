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

export function grimoireModule() {
  return modulePromise ??= WebAssembly.compileStreaming(
    fetch('/studio/sampler/grimoire_web_sampler.wasm?v=4')
  ).catch(error => { modulePromise = undefined; throw error; });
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
  const module = await grimoireModule();
  const api = new WebAssembly.Instance(module).exports as unknown as Control;
  if (!api.rpc_dispatch || !api.rpc_input || !api.rpc_length || !api.transport_position) throw Error('Incompatible Grimoire module');
  control = api;
}

export interface RenderAnchor {
  frame: number;
  beat: number;
  bpm: number;
}

export function beatAt(anchor: RenderAnchor, rate: number, frame: number) {
  if (!control) throw Error('Transport unavailable');
  return control.transport_position(rate, anchor.bpm, anchor.beat, Math.max(0, frame - anchor.frame));
}

export interface SceneSnapshot {
  projectId: string;
  activeSceneId: string | null;
  scenes: Record<string, { timeSignature?: string; bars?: number }>;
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
  if (!address) throw Error('Scene snapshot exceeds engine limit');
  new Uint8Array(control.memory.buffer, address, input.length).set(input);
  const ptr = control.rpc_dispatch();
  const reply = JSON.parse(new TextDecoder().decode(
    new Uint8Array(control.memory.buffer, ptr, control.rpc_length())
  ));
  if (reply.id !== id || !reply.result?.launched || reply.result.sceneId !== params.sceneId ||
      !Array.isArray(reply.result.activeTracks)) throw Error('Grimoire scene launch rejected');
  const byId = new Map(tracks.map(t => [t.id, t]));
  return (reply.result.activeTracks as string[]).map(key => byId.get(key)!);
}
