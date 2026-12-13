/**
 * S-642 (D-499, Steve: "Signals & Sorcery must be able to operate 100% headless for 100% of functionality"): deck B,
 * the performance deck, on a project of the engine core.
 *
 * On the legacy engine, loop-b plays a BOUNCED scene in the engine's SimpleLoopPlayer (the retired deck-load-service.ts loop-b load,
 * deck.ts `runDeckPlay`'s loop-b branch, performance-queue-service.ts): render the scene, load the WAV, set the player's
 * BPM / bar count / meter (its loop is the scene's musical length), give it the scene level times the deck trim, play;
 * a queued scene is rendered, then `performanceDeck.queueLoop` swaps it in at the player's next wrap (a transition the
 * engine reports once through `checkTransitionEvent`); stop is `stopAndReset` plus `clearQueue`.
 *
 * The core serves the same player (sas-engine-core `perf_deck.rs`, ADR 0003 amendment 2026-11-05 P1-P10) on the same
 * wire, and renders scenes itself (`scene.renderOnly`, its own render cache). This module runs that recipe there, from
 * the core document (never the music DB): the scene, its length, meter and level come from the document, the tempo is
 * the project's.
 *
 * D-674: Deck B is retired. Its load (`coreDeckBLoadScene`, the Load button's loop-b IPC) is gone: loadSceneToDeck
 * refuses loop-b with DECK_B_RETIRED, and runDeckPlay / stopDeck refuse loop-b before this module. What is left is
 * reached by stop all (`coreDeckBStop`) and, until the rest of Deck B is deleted, by nothing else.
 *
 * Declared differences from the legacy path (CORE_DECK_B_DECLARED_DIFFERENCES, pinned by name in the tests).
 *
 * Not done here, listed as core follow-ups in the S-642 report: KI-41 (a deck B resumed within ~50 ms + 2 blocks of
 * its loop end swaps one loop late) is AVOIDED, not fixed: every deck B stop here is `stopAndReset` (position 0), so a
 * play never resumes near the loop end; `performanceDeck.stop` (keep the position) is never sent.
 *
 * A legacy-engine project never reaches this module (D-418): every caller forks on `isCoreProjectOpen()`.
 */

import type { BridgeResult } from '../../audio-engine/bridge-interface';
import type {
  PerformanceDeckRenderOptions,
  PerformanceDeckRenderResult,
  PerformanceDeckState,
  QueuedLoopInfo,
  TransitionEvent,
} from '../../audio-engine/engine-client';
import { activeCoreDocument } from './core-document-runtime';
import { findCoreScene, type CoreDocument, type CoreScene } from './core-document';

// ---------------------------------------------------------------------------------------------------------------
// Declared differences (pinned: core-perf-deck.s642.test.ts)
// ---------------------------------------------------------------------------------------------------------------

export const CORE_DECK_B_DECLARED_DIFFERENCES: Readonly<Record<string, string>> = {
  'deck-b-meter-always-sent': "the scene's meter rides every queued render (the legacy engine sent it only for a scene that is not 4/4)",
  'deck-b-tempo-from-document': "the tempo is the document's (project.tempo)",
  'deck-b-loop-a-load-selects':
    "deck_load_scene on loop-a selects the scene as deck A's active scene (a session change) instead of cloning it into the deck",
  'deck-b-stop-resets': 'every deck B stop resets the player to 0 (stopAndReset), so no play resumes near the loop end (KI-41)',
  'deck-b-no-meter':
    "no deck B or master output level on projects made with the new engine until S-650 lands: masterMonitor.getLevels answers a fixed -120 dB and C++'s per-deck audio.getChannelLevels is not served, so deck B's meters read silence while it plays",
};

// ---------------------------------------------------------------------------------------------------------------
// The seams
// ---------------------------------------------------------------------------------------------------------------

type Ok<T> = BridgeResult<T>;

/** The performance-deck wire this module sends (the shared engine's mixin methods; a fake in the tests). */
export interface CoreDeckBEngine {
  sceneRenderOnly(sceneId: string, options?: PerformanceDeckRenderOptions): Promise<Ok<PerformanceDeckRenderResult>>;
  performanceDeckQueueLoop(filePath: string, bpm: number, barCount: number, sceneId?: string, timeSignature?: string): Promise<Ok<{ success: boolean }>>;
  performanceDeckClearQueue(): Promise<Ok<{ success: boolean; clearedSceneId: string }>>;
  performanceDeckPlay(): Promise<Ok<{ success: boolean }>>;
  performanceDeckStopAndReset(): Promise<Ok<{ success: boolean }>>;
  performanceDeckGetState(): Promise<Ok<PerformanceDeckState>>;
  performanceDeckGetQueuedLoopInfo(): Promise<Ok<QueuedLoopInfo>>;
  performanceDeckCheckTransitionEvent(): Promise<Ok<TransitionEvent>>;
  performanceDeckGetCurrentSceneId(): Promise<Ok<{ success: boolean; sceneId: string | null }>>;
  performanceDeckSetGain(gain: number): Promise<Ok<{ success: boolean; gain: number }>>;
}

/** A queue item as performance-queue-service.ts holds it (the retired deck_get_queue reply's `queueState`, D-674). */
export interface CoreDeckBItem {
  type: 'scene' | 'transition';
  id: string;
  renderPath?: string;
  renderStatus: 'pending' | 'rendering' | 'ready' | 'error';
  bpm: number;
  bars: number;
  timeSignature?: string;
  error?: string;
}

/** The queue service's state slice the replies carry (`queueState`). */
export interface CoreDeckBQueueState {
  currentlyPlaying: CoreDeckBItem | null;
  queuedItem: CoreDeckBItem | null;
}

/** The queue service's slice this module drives (performance-queue-service.ts; a fake in the tests). */
export interface CoreDeckBQueue {
  getState(): CoreDeckBQueueState;
  queueFile(id: string, type: 'scene' | 'transition', filePath: string, bpm: number, bars: number, timeSignature?: string): Promise<{ success: boolean; error?: string }>;
  clearQueue(): Promise<void>;
  setCurrentlyPlaying(item: CoreDeckBItem | null): void;
  noteTransition(event: TransitionEvent): void;
}

export interface CoreDeckBDeps {
  engine(): Promise<CoreDeckBEngine>;
  queue(): Promise<CoreDeckBQueue>;
  document(): CoreDocument | null;
  /** The open core project's ref (`core:<path>`): the deck's record belongs to the project that made it. */
  projectRef(): string | null;
  /** The device rate a bounce is asked for (`getEngineSampleRate`). */
  sampleRate(): Promise<number>;
  warn(message: string): void;
}

async function defaultEngine(): Promise<CoreDeckBEngine> {
  const { getSharedEngine } = await import('../../audio-engine/engine-client');
  return getSharedEngine();
}

async function defaultQueue(): Promise<CoreDeckBQueue> {
  const { getPerformanceQueueService } = await import('./performance-queue-service');
  return getPerformanceQueueService();
}

async function defaultSampleRate(): Promise<number> {
  const { getEngineSampleRate } = await import('./engine-sample-rate');
  return getEngineSampleRate();
}

const DEFAULT_DEPS: CoreDeckBDeps = {
  engine: defaultEngine,
  queue: defaultQueue,
  document: () => activeCoreDocument()?.doc ?? null,
  projectRef: () => activeCoreDocument()?.state.id ?? null,
  sampleRate: defaultSampleRate,
  warn: (m: string): void => console.warn(m),
};
let deps: CoreDeckBDeps = DEFAULT_DEPS;

/** Test seam: replace some dependencies (null: the defaults); also forgets the deck's session record. */
export function _setCoreDeckBDepsForTests(next: Partial<CoreDeckBDeps> | null): void {
  deps = next ? { ...DEFAULT_DEPS, ...next } : DEFAULT_DEPS;
  resetCoreDeckB();
}

// ---------------------------------------------------------------------------------------------------------------
// The deck's session record (app memory, as the legacy engine's deck assignment row is the app's; the core keeps the file)
// ---------------------------------------------------------------------------------------------------------------

export interface CoreDeckBLoaded {
  sceneId: string;
  sceneName: string;
  kind: 'scene' | 'transition';
  filePath: string;
  durationSeconds: number;
  bpm: number;
  bars: number;
  timeSignature: string;
}

let record: { projectRef: string | null; loaded: CoreDeckBLoaded | null; trim: number } = { projectRef: null, loaded: null, trim: 1 };

/** Forget the deck's record (the tests; another project forgets it on its own, see `rec`). */
export function resetCoreDeckB(): void {
  record = { projectRef: null, loaded: null, trim: 1 };
}

/** The deck's record for the open project: a record another project made is forgotten (a close, a switch). */
function rec(): { projectRef: string | null; loaded: CoreDeckBLoaded | null; trim: number } {
  const ref = deps.projectRef();
  if (record.projectRef !== ref) record = { projectRef: ref, loaded: null, trim: 1 };
  return record;
}

/** What deck B holds now, as this app loaded it (null: nothing). */
export function coreDeckBLoaded(): CoreDeckBLoaded | null {
  return rec().loaded;
}

// ---------------------------------------------------------------------------------------------------------------
// The recipe
// ---------------------------------------------------------------------------------------------------------------

/** The performance deck's gain ceiling (the core and C++ clamp at 4). */
export const CORE_DECK_B_GAIN_MAX = 4;

export type CoreDeckBCode = 'no_project' | 'scene_not_found' | 'empty_scene' | 'render_failed' | 'load_failed' | 'queue_failed' | 'nothing_loaded' | 'engine_failed';

export interface CoreDeckBFailure {
  success: false;
  code: CoreDeckBCode;
  error: string;
  /** The engine's own code, when it named one (FILE_TOO_LONG_FOR_PREVIEW, RENDER_NOT_COMPILED, ...). */
  engineCode?: string;
}

function fail(code: CoreDeckBCode, error: string, engineCode?: string): CoreDeckBFailure {
  return { success: false, code, error, ...(engineCode ? { engineCode } : {}) };
}

function meterOf(scene: CoreScene): string {
  return `${scene.meter.num}/${scene.meter.den}`;
}

function kindOf(scene: CoreScene): 'scene' | 'transition' {
  return scene.kind.type === 'transition' ? 'transition' : 'scene';
}

function sceneOf(doc: CoreDocument, sceneId: string): { scene: CoreScene } | CoreDeckBFailure {
  const place = findCoreScene(doc.project, sceneId);
  if (!place) return fail('scene_not_found', `Scene not found in the open project: ${sceneId}`);
  if (place.scene.tracks.length === 0) return fail('empty_scene', `Scene '${place.scene.name}' has no tracks: deck B would play silence`);
  return { scene: place.scene };
}

/** The legacy-engine loop-b bounce's recipe (the retired deck-load-service.ts loop-b load), with the scene's meter always sent. */
function bounceOptions(scene: CoreScene, bpm: number, sampleRate: number): PerformanceDeckRenderOptions {
  return {
    bpm,
    loopBars: scene.lengthBars,
    sampleRate,
    restorePluginState: true,
    initDelayMs: 500,
    pumpMessageLoop: true,
    messageLoopMs: 300,
    endAllowanceSeconds: 1.0,
    timeSigNumerator: scene.meter.num,
    timeSigDenominator: scene.meter.den,
  };
}

function renderRefusal(r: Ok<PerformanceDeckRenderResult>): { error: string; engineCode?: string } | null {
  if (!r.ok) return { error: r.error ?? 'the new engine did not answer', ...(r.errorCode ? { engineCode: r.errorCode } : {}) };
  const d = r.data;
  if (!d || d.success === false || !d.outputPath) {
    return { error: d?.errorMessage || d?.error || 'the new engine reported a failure', ...(d?.errorCode ? { engineCode: d.errorCode } : {}) };
  }
  return null;
}

/** The deck's gain = trim × the scene level. */
async function pushGain(engine: CoreDeckBEngine, levelDb: number): Promise<number> {
  const gain = Math.min(CORE_DECK_B_GAIN_MAX, Math.max(0, rec().trim * (levelDb === 0 ? 1 : Math.pow(10, levelDb / 20))));
  const r = await engine.performanceDeckSetGain(gain);
  if (!r.ok) deps.warn(`[CoreDeckB] performanceDeck.setGain(${gain}) failed: ${r.error}`);
  return gain;
}

/**
 * Queue a scene (or a transition scene) on deck B: the core renders it (its own cache), then `performanceDeck.queueLoop`
 * holds it with its own BPM, bars and meter until the player's next wrap (C++'s one slot: a second queue replaces it).
 * Onto a deck with nothing loaded the core loads it at once (its declared `perf-queue-empty`).
 */
export async function coreDeckBQueueScene(sceneId: string): Promise<
  { success: true; sceneId: string; sceneName: string; kind: 'scene' | 'transition'; filePath: string; bpm: number; bars: number; timeSignature: string; queueState: CoreDeckBQueueState } | CoreDeckBFailure
> {
  const doc = deps.document();
  if (!doc) return fail('no_project', 'The project document is not loaded yet.');
  const s = sceneOf(doc, sceneId);
  if ('success' in s) return s;
  const { scene } = s;
  const bpm = doc.project.tempo;
  const engine = await deps.engine();
  const sampleRate = await deps.sampleRate();
  const r = await engine.sceneRenderOnly(scene.id, bounceOptions(scene, bpm, sampleRate));
  const refused = renderRefusal(r);
  if (refused) return fail('render_failed', `'${scene.name}' could not be rendered for deck B: ${refused.error}`, refused.engineCode);
  const filePath = r.ok && r.data ? r.data.outputPath : '';
  const queue = await deps.queue();
  const q = await queue.queueFile(scene.id, kindOf(scene), filePath, bpm, scene.lengthBars, meterOf(scene));
  if (!q.success) return fail('queue_failed', `'${scene.name}' could not be queued on deck B: ${q.error ?? 'the new engine refused it'}`);
  // Onto an empty deck the core loads the queued loop at once: it is what deck B holds now.
  if (!rec().loaded) {
    rec().loaded = { sceneId: scene.id, sceneName: scene.name, kind: kindOf(scene), filePath, durationSeconds: 0, bpm, bars: scene.lengthBars, timeSignature: meterOf(scene) };
    await pushGain(engine, scene.levelDb);
  }
  return { success: true, sceneId: scene.id, sceneName: scene.name, kind: kindOf(scene), filePath, bpm, bars: scene.lengthBars, timeSignature: meterOf(scene), queueState: queue.getState() };
}

/**
 * Read deck B's swap, if one happened: the core's `checkTransitionEvent` (cleared by the read), else the engine's own
 * scene ids (another reader may have taken the event). A swap makes the queued item the playing one and moves the deck
 * gain to its scene's level. Returns the swap seen, or null.
 */
export async function coreDeckBObserveTransition(): Promise<TransitionEvent | null> {
  const engine = await deps.engine();
  const queue = await deps.queue();
  const queued = queue.getState().queuedItem;
  let event: TransitionEvent | null = null;
  const t = await engine.performanceDeckCheckTransitionEvent();
  if (t.ok && t.data?.occurred) {
    event = t.data;
  } else if (queued) {
    const [info, cur] = await Promise.all([engine.performanceDeckGetQueuedLoopInfo(), engine.performanceDeckGetCurrentSceneId()]);
    if (info.ok && info.data && !info.data.hasQueuedLoop && cur.ok && cur.data?.sceneId === queued.id) {
      event = { occurred: true, previousSceneId: queue.getState().currentlyPlaying?.id ?? '', newSceneId: queued.id, loopCount: 1 };
    }
  }
  if (!event) return null;
  queue.noteTransition(event);
  const doc = deps.document();
  const place = doc ? findCoreScene(doc.project, event.newSceneId) : null;
  if (place) {
    rec().loaded = {
      sceneId: place.scene.id,
      sceneName: place.scene.name,
      kind: kindOf(place.scene),
      filePath: queued?.id === event.newSceneId ? (queued.renderPath ?? '') : '',
      durationSeconds: 0,
      bpm: queued?.bpm ?? doc?.project.tempo ?? 120,
      bars: queued?.bars ?? place.scene.lengthBars,
      timeSignature: queued?.timeSignature ?? meterOf(place.scene),
    };
    await pushGain(engine, place.scene.levelDb);
  }
  return event;
}

/** The retired `deck_clear_queue` (D-674) on a core project: the pending swap dropped (the playing loop plays on). */
export async function coreDeckBClearQueue(): Promise<{ success: true; clearedSceneId: string | null } | CoreDeckBFailure> {
  const engine = await deps.engine();
  const r = await engine.performanceDeckClearQueue();
  const queue = await deps.queue();
  // the service's own clear (its state, and the core's clearQueue again: idempotent)
  await queue.clearQueue();
  if (!r.ok) return fail('engine_failed', `The queue could not be cleared: ${r.error ?? 'the new engine did not answer'}`);
  return { success: true, clearedSceneId: r.data?.clearedSceneId ? r.data.clearedSceneId : null };
}

/** The retired `deck_get_queue` (D-674) on a core project: the swap observed first, then the service's state and the core's queued loop. */
export async function coreDeckBQueueRead(): Promise<{ queueState: CoreDeckBQueueState; queuedLoop: QueuedLoopInfo | null; transition: TransitionEvent | null }> {
  const transition = await coreDeckBObserveTransition();
  const engine = await deps.engine();
  const info = await engine.performanceDeckGetQueuedLoopInfo();
  const queue = await deps.queue();
  return { queueState: queue.getState(), queuedLoop: info.ok ? (info.data ?? null) : null, transition };
}

/**
 * Deck B's Play on a core project (runDeckPlay refuses loop-b first, D-674): a scene named that deck B does not hold is
 * refused (Deck B's load is retired); the same scene again starts from 0 (the legacy engine's stopAndReset); then
 * `performanceDeck.play` (the core stops deck A itself: one output). Nothing loaded and nothing named: refused in words.
 */
export async function coreDeckBPlay(contentId?: string): Promise<{ success: true; sceneId: string | null } | CoreDeckBFailure> {
  const engine = await deps.engine();
  if (contentId && rec().loaded?.sceneId !== contentId) {
    // D-674: Deck B is retired: its load (the bounce of a scene it does not hold) is gone.
    return fail('nothing_loaded', `Deck B does not hold scene ${contentId}, and Deck B is retired (D-674): it loads no new scene.`);
  } else if (contentId) {
    // the same scene again starts from its first beat (the legacy engine's "Same scene already loaded" reset)
    const reset = await engine.performanceDeckStopAndReset();
    if (!reset.ok || reset.data?.success === false) {
      return fail('engine_failed', `Deck B could not restart from its first beat: ${reset.ok ? 'the new engine refused it' : (reset.error ?? 'the new engine did not answer')}`);
    }
  } else if (!rec().loaded) {
    const st = await engine.performanceDeckGetState();
    if (!(st.ok && st.data?.hasAudioLoaded)) {
      return fail('nothing_loaded', 'Deck B has nothing loaded yet. Deck B is retired (D-674): use loop-a / the scene transport.');
    }
  }
  const p = await engine.performanceDeckPlay();
  if (!p.ok || p.data?.success === false) {
    return fail('engine_failed', `Deck B did not start: ${p.ok ? 'the new engine refused it' : (p.error ?? 'the new engine did not answer')}`, p.ok ? undefined : p.errorCode);
  }
  return { success: true, sceneId: rec().loaded?.sceneId ?? contentId ?? null };
}

/** Deck B's Stop on a core project: `stopAndReset` (position 0, KI-41) and the queue cleared (the legacy engine's R10.4). */
export async function coreDeckBStop(): Promise<{ success: true; warning?: string } | CoreDeckBFailure> {
  const engine = await deps.engine();
  const s = await engine.performanceDeckStopAndReset();
  if (!s.ok || s.data?.success === false) return fail('engine_failed', `Deck B did not stop: ${s.ok ? 'the new engine refused it' : (s.error ?? 'the new engine did not answer')}`);
  const queue = await deps.queue();
  await queue.clearQueue();
  return { success: true };
}

/**
 * `deck_unload` loop-b on a core project: what this app loaded is forgotten and the queue cleared. As on the legacy engine
 * (which deletes only its own clone and the assignment row), the player keeps its file until the next load.
 */
export async function coreDeckBUnload(): Promise<{ success: true; count: number }> {
  const count = rec().loaded ? 1 : 0;
  rec().loaded = null;
  const queue = await deps.queue();
  await queue.clearQueue();
  queue.setCurrentlyPlaying(null);
  return { success: true, count };
}

/** The retired `deck_set_volume` (D-674) on a core project: the deck trim, times the loaded scene's level (S-374's rule). */
export async function coreDeckBSetTrim(gain: number): Promise<{ success: true; gain: number; applied: number } | CoreDeckBFailure> {
  rec().trim = gain;
  const doc = deps.document();
  const held = rec().loaded;
  const levelDb = held && doc ? (findCoreScene(doc.project, held.sceneId)?.scene.levelDb ?? 0) : 0;
  const engine = await deps.engine();
  const applied = Math.min(CORE_DECK_B_GAIN_MAX, Math.max(0, rec().trim * (levelDb === 0 ? 1 : Math.pow(10, levelDb / 20))));
  const r = await engine.performanceDeckSetGain(applied);
  if (!r.ok) return fail('engine_failed', `The deck gain could not be set: ${r.error ?? 'the new engine did not answer'}`);
  return { success: true, gain, applied };
}
