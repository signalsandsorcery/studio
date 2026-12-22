import type { PluginTrackSnapshot } from './browserAudioEngine';

interface Control {
  memory: WebAssembly.Memory;
  rpc_input(size: number): number;
  rpc_dispatch(): number;
  rpc_length(): number;
}

let control: Control | undefined;
let enabled = false;
let modulePromise: Promise<WebAssembly.Module> | undefined;
let serial = 0;

export function grimoireModule() {
  return modulePromise ??= WebAssembly.compileStreaming(
    fetch('/studio/sampler/grimoire_web_sampler.wasm?v=2')
  ).catch(error => { modulePromise = undefined; throw error; });
}

export function usesGrimoire() { return enabled; }
export function grimoireReady() { return !!control; }

export async function initGrimoire() {
  enabled = true;
  if (control) return;
  const module = await grimoireModule();
  const api = new WebAssembly.Instance(module).exports as unknown as Control;
  if (!api.rpc_dispatch || !api.rpc_input || !api.rpc_length) throw Error('Incompatible Grimoire module');
  control = api;
}

export interface SceneSnapshot {
  projectId: string;
  activeSceneId: string | null;
  scenes: Record<string, unknown>;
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
