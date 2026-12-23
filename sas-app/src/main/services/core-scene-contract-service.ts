import { randomUUID } from 'crypto';
import { nameCoreStep } from './core-step-labels';
import { activeCoreDocument, peekCoreDocumentStore } from './core-document-runtime';
import { coreScenes, findCoreScene, type CoreScene } from './core-document';
import { getCurrentCoreProject, isCoreProjectOpening, isCoreProjectClosing, onCoreProjectStateChanged } from './core-project-state';
import { captureCoreOperationGuard, composeCoreOperationGuards, coreOperationBindingKey, coreOperationSessionKey, currentCoreOperationGuard, runInCoreOperationGuard } from './core-operation-guard';
import { inheritCoreMutationObserver } from './core-mutation-evidence';
import { coreAppDataClient, DATA_REF } from './core-app-data';
import { coreIntentClient } from './core-intents';
import { awaitCoreSeq, coreWriteOptions, noteCoreWrite } from './core-write-context';
import { inCoreWriteLane } from './core-intent-inflight';
import { CoreSceneContractCache } from './core-scene-contract-cache';
import { CORE_SCENE_CONTRACT_KEY, coreSceneContractValue } from './core-scene-contract-data';
import type { CoreSceneContractView } from '../../shared/types/core-scene-contract';
const cache = new CoreSceneContractCache();
let refresh: ((sceneId: string) => void) | undefined;
let watching = false;
let activeReads = 0;
const waitingReads: Array<() => void> = [];
async function boundedRead<T>(work: () => Promise<T>): Promise<T> {
  if (activeReads >= 4) {
    if (waitingReads.length >= 128) throw new Error('Contract hydration queue is full.');
    await new Promise<void>(resolve => waitingReads.push(resolve));
  } else activeReads++;
  try { return await work(); }
  finally { const next = waitingReads.shift(); if (next) next(); else activeReads--; }
}
function refOf(scene: CoreScene): string | null | undefined {
  if (!(CORE_SCENE_CONTRACT_KEY in scene.data)) return null;
  const data = scene.data[CORE_SCENE_CONTRACT_KEY];
  const ref = data && typeof data === 'object' ? (data as { ref?: unknown }).ref : undefined;
  return typeof ref === 'string' && DATA_REF.test(ref) ? ref : undefined;
}
/** #585: whether the scene names a stored contract prompt (its text may still be loading). */
export function coreSceneHasContractPrompt(scene: CoreScene): boolean {
  return typeof refOf(scene) === 'string';
}
export function watchCoreSceneContracts(onRefresh: (sceneId: string) => void): void {
  refresh = onRefresh;
  if (!watching) { watching = true; onCoreProjectStateChanged(reconcileCoreSceneContracts); }
  reconcileCoreSceneContracts();
}
export function clearCoreSceneContracts(): void { cache.reset(null); }
export function reconcileCoreSceneContracts(): void {
  const a = activeCoreDocument();
  if (!a || isCoreProjectOpening() || isCoreProjectClosing()) { cache.reset(null); return; }
  const session = coreOperationSessionKey(a.state)!;
  if (cache.session !== session) cache.reset(session);
  const scenes = coreScenes(a.doc.project).map(p => p.scene);
  const ids = new Set(scenes.map(s => s.id));
  for (const id of cache.entries.keys()) if (!ids.has(id)) cache.entries.delete(id);
  for (const scene of scenes) {
    const held = cache.entries.get(scene.id);
    if (held && held.view.ref !== (refOf(scene) ?? undefined)) cache.entries.delete(scene.id);
  }
  // Only the active scene is eager. Background rows stay explicitly unrequested until a consumer needs them.
  // Pin the visible value so background reads cannot strand its input as perpetually loading under the byte cap.
  cache.pinned = a.doc.session.decks?.['loop-a']?.activeSceneId ?? null;
  if (cache.pinned && ids.has(cache.pinned)) void hydrateCoreSceneContract(cache.pinned);
}
export function coreSceneContractSnapshot(scene: CoreScene): CoreSceneContractView {
  const session = coreOperationSessionKey(getCurrentCoreProject()) ?? '';
  const ref = refOf(scene);
  if (ref === null) return { authority: 'core', session, status: 'absent', prompt: null };
  if (ref === undefined) return { authority: 'core', session, status: 'invalid', prompt: null };
  const held = cache.session === session ? cache.entries.get(scene.id) : undefined;
  return held?.view.ref === ref ? { ...held.view } : { authority: 'core', session, status: 'unrequested', ref, prompt: null };
}
export async function hydrateCoreSceneContract(sceneId: string): Promise<void> {
  const a = activeCoreDocument(); const scene = a && findCoreScene(a.doc.project, sceneId)?.scene;
  if (!a || !scene || isCoreProjectOpening() || isCoreProjectClosing()) return;
  const session = coreOperationSessionKey(a.state)!; const ref = refOf(scene);
  if (cache.session !== session) cache.reset(session);
  if (!ref) return;
  const held = cache.entries.get(sceneId);
  if (held?.view.ref === ref) return held.pending;
  const entry = { view: { authority: 'core', session, status: 'loading', ref, prompt: null } as CoreSceneContractView, bytes: 0, pending: undefined as Promise<void> | undefined };
  cache.set(sceneId, entry);
  // Shared read belongs only to this session/ref, never the first requesting job's cancellation lifetime.
  const sessionCheck = captureCoreOperationGuard('Contract prompt read belongs to an old project session.');
  const check = (): void => {
    sessionCheck();
    const now = activeCoreDocument();
    const s = now && findCoreScene(now.doc.project, sceneId)?.scene;
    if (cache.entries.get(sceneId) !== entry || !s || refOf(s) !== ref) throw new Error('Contract prompt ref changed.');
  };
  entry.pending = runInCoreOperationGuard(check, async () => {
    try {
      const reply = await boundedRead(async () => { check(); return coreAppDataClient().dataGet([ref]); }); check();
      const value = reply.ok ? coreSceneContractValue(reply.data.values[ref]) : null;
      entry.view = { ...entry.view, status: !reply.ok ? 'error' : reply.data.missing.includes(ref) || !(ref in reply.data.values) ? 'missing' : value ? 'ready' : 'invalid', prompt: value?.prompt ?? null };
      entry.bytes = value ? Buffer.byteLength(value.prompt, 'utf8') : 0;
      cache.trim(); check(); refresh?.(sceneId);
    } catch {
      try { check(); entry.view = { ...entry.view, status: 'error', prompt: null }; refresh?.(sceneId); } catch { /* old session/ref: discard */ }
    } finally { entry.pending = undefined; }
  });
  return entry.pending;
}
export async function requireCoreSceneContract(sceneId: string): Promise<void> {
  const inherited = currentCoreOperationGuard(); inherited?.();
  const check = composeCoreOperationGuards(inherited, captureCoreOperationGuard('Project changed while reading its contract prompt.'));
  await hydrateCoreSceneContract(sceneId); check();
  const scene = activeCoreDocument()?.doc.project;
  const found = scene && findCoreScene(scene, sceneId)?.scene;
  if (!found) throw new Error('Contract scene is unavailable.');
  const view = coreSceneContractSnapshot(found);
  if (view.status !== 'ready' && view.status !== 'absent') throw new Error(`CONTRACT_PROMPT_UNAVAILABLE: ${view.status}`);
}
// Contract writes bypass panel storage. Track the entire upload and conditional
// attachment so a copy prepared before a completed edit is also invalidated.
let editBinding: string | undefined;
const edits = new Map<string, { pending: number; version: number }>();
function bindingEdits(): typeof edits {
  const binding = coreOperationBindingKey();
  if (binding !== editBinding) {
    edits.clear();
    editBinding = binding;
  }
  return edits;
}

export function captureSceneContractForCopy(sceneId: string): () => boolean {
  const edit = bindingEdits().get(sceneId);
  const version = edit?.version;
  const binding = editBinding;
  if (edit?.pending) return () => false;
  return () => coreOperationBindingKey() === binding && edits.get(sceneId)?.version === version;
}

/** `stepName`: what the Undo step holding this write is called when it is the musician describing the scene. */
export interface SceneContractWriteOptions {
  stepName?: string;
}

export async function writeCoreSceneContract(sceneId: string, prompt: string | null, options: SceneContractWriteOptions = {}): Promise<{ success: boolean; stored?: boolean; applied?: boolean; durable: false; error?: string; errorCode?: string }> {
  const state = bindingEdits().get(sceneId) ?? { pending: 0, version: 0 };
  edits.set(sceneId, state);
  state.version++;
  state.pending++;
  try { return await attachCoreSceneContract(sceneId, prompt, options); }
  finally { state.pending--; }
}

/** Conditional D27 attachment. Application acknowledgment is not a durable-save claim. */
async function attachCoreSceneContract(sceneId: string, prompt: string | null, options: SceneContractWriteOptions): ReturnType<typeof writeCoreSceneContract> {
  const inherited = currentCoreOperationGuard();
  const check = composeCoreOperationGuards(inherited, captureCoreOperationGuard('Project changed while storing its contract prompt.'));
  inheritCoreMutationObserver(inherited, check);
  return runInCoreOperationGuard(check, async () => {
    check();
    const value = prompt === null ? null : coreSceneContractValue({ version: 1, prompt });
    const failure = (errorCode: string, error: string) => ({ success: false, durable: false as const, errorCode, error });
    if (prompt !== null && !value) return failure('INVALID_PARAMS', 'Contract prompt must be nonblank and at most 1 MiB.');
    const a = activeCoreDocument(); const scene = a && findCoreScene(a.doc.project, sceneId)?.scene;
    const base = peekCoreDocumentStore()?.basePoint();
    if (!scene || !base) return failure('CONTRACT_PROMPT_UNAVAILABLE', 'Scene or retry epoch unavailable.');
    const priorRef = refOf(scene);
    if (priorRef === undefined) return failure('CONTRACT_PROMPT_UNAVAILABLE', 'The prior contract data ref is invalid; conditional overwrite refused.');
    let ref: string | null = null;
    if (value) { const put = await coreAppDataClient().dataPut(value); check(); if (!put.ok) return failure(put.errorCode, put.error); ref = put.data.ref; }
    const identity = { batchId: randomUUID(), firstBaseSeq: base.seq, firstBaseEpoch: base.openEpoch };
    const opts = coreWriteOptions();
    const params = { target: { kind: 'scene', id: sceneId }, key: CORE_SCENE_CONTRACT_KEY, ref, undo: true, ifRef: priorRef };
    const reply = await inCoreWriteLane(async () => { check(); return coreIntentClient().setData(params, opts, identity); });
    check();
    if (!reply.ok) return failure(reply.errorCode, reply.error);
    if (reply.data.openEpoch !== undefined && reply.data.openEpoch !== base.openEpoch) return failure('UNCERTAIN', 'Contract attachment replied from another open epoch.');
    peekCoreDocumentStore()?.noteReply(reply.data.seq, reply.data.openEpoch);
    if (options.stepName !== undefined) nameCoreStep(reply.data.seq, options.stepName);
    noteCoreWrite();
    await awaitCoreSeq(reply.data.seq); check();
    reconcileCoreSceneContracts();
    return { success: true, stored: prompt !== null, applied: true, durable: false };
  });
}
