/**
 * Trial 1 round 3 (mgmt's isolated trial e2e, 2026-11-12): on a project of the engine core the Play button
 * (`deck:play`), Stop, the deck_play / deck_stop / deck_stop_all tools and `deck:setActiveScene` were refused
 * (`unsupported_in_core_project`), so nothing could be played. Their legacy bodies read the music DB (scene rows,
 * deck clip assignments, alt-track rotation) and drive the C++ engine's scene folders, so they never run there.
 *
 * On a core project they run these, on the core's deck wire (sas-engine-core `control.rs` `deck_verb` and
 * `session.rs`, C++'s shapes):
 *   - loop-a Play: the scene to play is the request's (else the deck's active scene, else the first loop-a scene);
 *     `scene.activate {sceneId}` when it is not the active one (a session change, no undo step), `deck.play {deckId}` (the core stops the other deck: one output, as C++), then
 *     `transport.play`, as the legacy path does after deckPlay.
 *   - loop-a Stop: `deck.stop`, then `transport.stop`.
 *   - Stop all: `deck.stopAll`, deck B's `stopAndReset` + queue clear, and `transport.stop`.
 *   - loop-b (the performance deck plays baked scene renders): S-642, core-perf-deck.ts: the scene named is bounced
 *     and loaded by the core when deck B does not hold it, then `performanceDeck.play` (the core stops deck A itself:
 *     one output, C++'s `playPerformanceDeck`). Stop is `performanceDeck.stopAndReset` + the queue cleared (never
 *     `deck.stop loop-b`, which keeps the position: KI-41), then `transport.stop` as the legacy engine does.
 *   - setActiveScene (loop-a): `scene.activate` (the core sizes the loop from the scene's length); loop-b is the transition target (the renderer's
 *     selection), nothing is sent.
 * A legacy-engine project never reaches this module (D-418): the callers fork on `isCoreProjectOpen()`.
 */

import { playbackOwnerId } from './core-project-state';
import { activeCoreDocument } from './core-document-runtime';
import { coreScenes, findCoreScene, type CoreDocument } from './core-document';
import { shortId, traceSceneSwitchDecision } from '../../audio-engine/scene-switch-trace';
import { ENGINE_BUSY_HANDOFF, HANDOFF_BUSY_REFUSED_MESSAGE, isHandoffBusy } from '../../audio-engine/engine-busy';

/** The core deck wire the module sends (the shared engine's mixin methods; a fake in the tests). */
export interface CoreDeckEngine {
  activateScene(sceneId: string): Promise<{ ok: boolean; error?: string; data?: unknown }>;
  deckSetLoopBars(deckId: string, bars: number): Promise<{ ok: boolean; error?: string }>;
  deckPlay(deckId: string): Promise<{ ok: boolean; error?: string; errorCode?: string; details?: unknown }>;
  deckStop(deckId: string): Promise<{ ok: boolean; error?: string }>;
  deckStopAll(): Promise<{ ok: boolean; error?: string }>;
  transportPlay(): Promise<{ ok: boolean; error?: string; errorCode?: string; details?: unknown }>;
  transportStop(): Promise<{ ok: boolean; error?: string }>;
}

/** Deck B's play and stop (core-perf-deck.ts; a fake in the tests). */
export interface CoreDeckBPlayback {
  play(contentId?: string): Promise<{ success: true; sceneId: string | null } | { success: false; error: string; code: string; engineCode?: string }>;
  stop(): Promise<{ success: true } | { success: false; error: string }>;
}

export interface CoreDeckDeps {
  engine(): Promise<CoreDeckEngine>;
  document(): CoreDocument | null;
  session?: () => object | null;
  warn(message: string): void;
  deckB: CoreDeckBPlayback;
}

export interface CoreDeckReply {
  success: boolean;
  error?: string;
  code?: string;
  /** The scene loop-a plays (play / setActiveScene). */
  sceneId?: string;
  warning?: string;
  /** Play: how many of the scene's tracks need the synth to be heard; a frozen one does not. Absent for none. */
  synthTracks?: number;
}

async function defaultEngine(): Promise<CoreDeckEngine> {
  const { getSharedEngine } = await import('../../audio-engine/engine-client');
  return (await getSharedEngine()) as unknown as CoreDeckEngine;
}

const defaultDeckB: CoreDeckBPlayback = {
  async play(contentId) {
    const { coreDeckBPlay } = await import('./core-perf-deck');
    return coreDeckBPlay(contentId);
  },
  async stop() {
    const { coreDeckBStop } = await import('./core-perf-deck');
    return coreDeckBStop();
  },
};

export function defaultCoreDeckDeps(): CoreDeckDeps {
  return {
    engine: defaultEngine,
    document: () => activeCoreDocument()?.doc ?? null,
    session: () => activeCoreDocument()?.store.getPlaybackSession() ?? null,
    warn: (m: string): void => console.warn(m),
    deckB: defaultDeckB,
  };
}

/** The core answers `{success: false}` (not an error) for a scene it does not hold (session.rs). */
function refusedByCore(data: unknown): boolean {
  return typeof data === 'object' && data !== null && (data as { success?: unknown }).success === false;
}

/** The scene named is not in the song any more: the page that named it has not read the song again yet. */
export const SCENE_GONE = 'SCENE_GONE';

/** loop-a's scene to play: the request's, else the deck's active one, else the first loop-a scene. */
function sceneToPlay(doc: CoreDocument, requested: string | undefined): { id: string; lengthBars: number } | { error: string; code?: string } {
  if (requested) {
    const place = findCoreScene(doc.project, requested);
    if (!place) return { error: `Scene not found in the open project: ${requested}`, code: SCENE_GONE };
    if (place.deckId !== 'loop-a') return { error: `The scene is on ${place.deckId}, not on deck A` };
    return { id: place.scene.id, lengthBars: place.scene.lengthBars };
  }
  const loopA = coreScenes(doc.project).filter((p) => p.deckId === 'loop-a');
  const active = doc.session.decks['loop-a'].activeSceneId;
  const chosen = loopA.find((p) => p.scene.id === active) ?? loopA[0];
  return chosen ? { id: chosen.scene.id, lengthBars: chosen.scene.lengthBars } : { error: 'Select a scene first' };
}

/**
 * Make `sceneId` loop-a's active scene. S-578 (mgmt review): the deck's loop is NOT sized here: the core derives it
 * from the scene's length, and its `deck.setLoopBars` runs a `scene.setLength` intent (an undo step on every Play, and
 * a length change past scene_set_bars' checks that clears the scene's chords).
 */
async function activateOnLoopA(engine: CoreDeckEngine, doc: CoreDocument, scene: { id: string; lengthBars: number }, via: string): Promise<CoreDeckReply | null> {
  const current = doc.session.decks['loop-a'].activeSceneId;
  if (current !== scene.id) {
    // S-918: the only state this sends on a switch is the core's scene.activate (nothing routed, loaded or torn down here).
    traceSceneSwitchDecision(`${via}: loop-a active ${shortId(current)} -> target ${shortId(scene.id)} (${scene.lengthBars} bars): send scene.activate only`);
    const a = await engine.activateScene(scene.id);
    if (!a.ok || refusedByCore(a.data)) {
      traceSceneSwitchDecision(`${via}: scene.activate ${shortId(scene.id)} refused: ${a.error ?? 'success:false'}`);
      return { success: false, error: a.error ?? 'The new engine did not activate the scene', sceneId: scene.id };
    }
  } else {
    traceSceneSwitchDecision(`${via}: ${shortId(scene.id)} is already loop-a's active scene: nothing sent`);
  }
  return null;
}

/**
 * S-675 (core S-672 / S-673, KI-75): a start the core refused during a playback handoff (`ENGINE_BUSY`,
 * `details.why: "handoff"`) is told as such, with a code the UI and the deck tools treat calmly (retry in a moment).
 * Any other refusal keeps the core's words and code.
 */
function startRefusal(r: { error?: string; errorCode?: string; details?: unknown }, fallback: string, sceneId: string): CoreDeckReply {
  if (isHandoffBusy({ ...r, ok: false })) return { success: false, error: HANDOFF_BUSY_REFUSED_MESSAGE, code: ENGINE_BUSY_HANDOFF, sceneId };
  return { success: false, error: r.error ?? fallback, ...(r.errorCode ? { code: r.errorCode } : {}), sceneId };
}

// Acquire in request order even if the engine promises settle in reverse.
// Retain the watermark weakly so late acquisitions cannot revive a retired start.
let deckSequence = 0;
const deckAOwner = new WeakMap<CoreDeckEngine, number>();
async function acquireTransport(deps: CoreDeckDeps, operation: 'play' | 'stop') {
  const ticket = ++deckSequence;
  const session = deps.session?.();
  const engine = await deps.engine();
  // Stop remains available while loading, but a delayed stop must not cross the next open.
  const sameSession = () => (operation === 'stop' || session !== null) && deps.session?.() === session;
  if (sameSession() && (deckAOwner.get(engine) ?? 0) < ticket) deckAOwner.set(engine, ticket);
  return { engine, current: () => deckAOwner.get(engine) === ticket && sameSession(), sameSession };
}
const superseded = (): CoreDeckReply => ({ success: false, code: 'DECK_REQUEST_SUPERSEDED', error: 'Deck request superseded' });

/** Play named a scene of a project that was closed, or was still opening, meanwhile: nothing newer was asked for, so it is said. */
export const PROJECT_OPENING = 'PROJECT_OPENING';
const stillOpening = (): CoreDeckReply => ({ success: false, code: PROJECT_OPENING, error: 'The project was still opening. Press Play again.' });

/** Play a deck on a core project (see the header). */
/**
 * The scene a tool chose last. The page hears of it a moment later, and a Play pressed in between still names the scene
 * the page showed: it plays the tool's. A choice made on the page ends this, and so does the page's own limit for
 * following a tool (EXTERNAL_FOLLOW_GUARD_MS). (Either way: the computer's clock may be set back meanwhile.)
 */
let chosenByTool: { owner: object; sceneId: string; at: number } | null = null;
const PAGE_FOLLOWS_WITHIN_MS = 8_000;

function pagesScene(contentId: string | undefined, deps: CoreDeckDeps): string | undefined {
  const chosen = chosenByTool;
  if (!chosen || chosen.sceneId === contentId || Math.abs(Date.now() - chosen.at) > PAGE_FOLLOWS_WITHIN_MS) return contentId;
  const doc = deps.document();
  if (!doc || chosen.owner !== (deps.session ? deps.session() : doc) || !findCoreScene(doc.project, chosen.sceneId)) return contentId;
  return chosen.sceneId;
}

/** `fromPage`: the button's Play, whose scene is the one the page shows. */
export async function coreDeckPlay(req: { deckId: string; contentId?: string; fromPage?: boolean }, deps: CoreDeckDeps = defaultCoreDeckDeps()): Promise<CoreDeckReply> {
  if (req.deckId === 'loop-b') {
    const b = await deps.deckB.play(req.contentId);
    return b.success ? { success: true, ...(b.sceneId ? { sceneId: b.sceneId } : {}) } : { success: false, error: b.error, code: b.engineCode ?? b.code };
  }
  if (req.deckId !== 'loop-a') return { success: false, error: `Deck not found: ${req.deckId}` };
  const doc = deps.document();
  if (!doc) return { success: false, error: 'The project document is not loaded yet.', code: 'PROJECT_NOT_LOADED' };
  const scene = sceneToPlay(doc, req.fromPage ? pagesScene(req.contentId, deps) : req.contentId);
  if ('error' in scene) return { success: false, error: scene.error, ...(scene.code ? { code: scene.code } : {}) };
  const { engine, current: ownsTransport, sameSession } = await acquireTransport(deps, 'play');
  const current = () => ownsTransport() && !!deps.document();
  const overtaken = () => (sameSession() && deps.document() ? superseded() : stillOpening());
  if (!current()) return overtaken();
  const activated = await activateOnLoopA(engine, doc, scene, 'deck:play');
  if (activated) return activated;
  if (!current()) return overtaken();
  const p = await engine.deckPlay('loop-a');
  if (!current()) return overtaken();
  if (!p.ok) return startRefusal(p, 'The new engine did not start deck A', scene.id);
  const rollback = async () => {
    if (!current()) return;
    try {
      const result = await engine.deckStop('loop-a');
      if (!result.ok) deps.warn('[CoreDeck] start rollback refused: ' + (result.error ?? 'unknown'));
    } catch (error) {
      deps.warn('[CoreDeck] start rollback failed: ' + String(error));
    }
  };
  let t: Awaited<ReturnType<CoreDeckEngine['transportPlay']>>;
  try {
    t = await engine.transportPlay();
  } catch (error) {
    await rollback();
    throw error;
  }
  if (!t.ok) {
    await rollback();
    return startRefusal(t, 'The new engine did not start the transport', scene.id);
  }
  if (!current()) return overtaken();
  const session = deps.session ? deps.session() : doc;
  if (session && !req.fromPage) chosenByTool = { owner: session, sceneId: scene.id, at: Date.now() };
  const synthTracks = await countSynthTracks(doc, scene.id);
  return { success: true, sceneId: scene.id, ...(synthTracks > 0 ? { synthTracks } : {}) };
}

async function countSynthTracks(doc: CoreDocument, sceneId: string): Promise<number> {
  const { playsDefaultSurge } = await import('./core-plugin-hosting');
  const { isCoreTrackFrozen } = await import('./core-track-freeze');
  return (findCoreScene(doc.project, sceneId)?.scene.tracks ?? []).filter((track) => playsDefaultSurge(track) && !isCoreTrackFrozen(track)).length;
}

/** Stop a deck on a core project. A stop is never refused for a deck that is not playing. */
export async function coreDeckStop(deckId: string, deps: CoreDeckDeps = defaultCoreDeckDeps()): Promise<CoreDeckReply> {
  if (deckId !== 'loop-a' && deckId !== 'loop-b') return { success: false, error: `Deck not found: ${deckId}` };
  const { engine, current } = await acquireTransport(deps, 'stop');
  if (!current()) return superseded();
  if (deckId === 'loop-b') {
    const b = await deps.deckB.stop();
    if (!b.success) return { success: false, error: b.error };
  } else {
    const s = await engine.deckStop(deckId);
    if (!s.ok) return { success: false, error: s.error ?? `The new engine did not stop ${deckId}` };
  }
  return finishStop(engine, current);
}

async function finishStop(engine: CoreDeckEngine, current: () => boolean): Promise<CoreDeckReply> {
  if (!current()) return superseded();
  const t = await engine.transportStop();
  if (!current()) return superseded();
  return t.ok ? { success: true } : { success: true, warning: `The transport did not stop: ${t.error ?? 'unknown'}` };
}

/** Stop every deck on a core project. */
export async function coreDeckStopAll(deps: CoreDeckDeps = defaultCoreDeckDeps()): Promise<CoreDeckReply> {
  const { engine, current } = await acquireTransport(deps, 'stop');
  if (!current()) return superseded();
  const s = await engine.deckStopAll();
  if (!s.ok) return { success: false, error: s.error ?? 'The new engine did not stop the decks' };
  if (!current()) return superseded();
  // deck.stopAll stops deck B's clock but keeps its position (KI-41): reset it and drop its queue, as the legacy engine's stop all
  const b = await deps.deckB.stop();
  if (!b.success) deps.warn(`[CoreDeck] stop all: deck B did not reset: ${b.error}`);
  return finishStop(engine, current);
}

// A pending selection belongs to one open document, independently of Play and Stop.
const pendingSelections = new WeakMap<object, object>();

/** `deck:setActiveScene` on a core project: loop-a's active scene; loop-b sends nothing. */
export async function coreDeckSetActiveScene(
  req: { deckId: string; contentId: string; playbackOwner?: number; byTool?: boolean },
  deps: CoreDeckDeps = defaultCoreDeckDeps()
): Promise<CoreDeckReply & { deferTrackLoading?: boolean }> {
  if (req.deckId === 'loop-b') return { success: true, deferTrackLoading: false };
  if (req.deckId !== 'loop-a') return { success: false, error: `Deck not found: ${req.deckId}` };
  const doc = deps.document();
  if (!doc) return { success: false, error: 'The project document is not loaded yet.', code: 'PROJECT_NOT_LOADED' };
  const scene = sceneToPlay(doc, req.contentId);
  if ('error' in scene) return { success: false, error: scene.error };
  const owner = deps.session ? deps.session() : doc;
  if (!owner || (req.playbackOwner !== undefined && playbackOwnerId(owner) !== req.playbackOwner)) return superseded();
  chosenByTool = null;
  const token = {};
  pendingSelections.set(owner, token);
  const current = () => pendingSelections.get(owner) === token &&
    (deps.session ? deps.session() === owner : deps.document() === owner);
  try {
    const engine = await deps.engine();
    if (!current()) return superseded();
    const latest = deps.document();
    if (!latest) return superseded();
    const target = sceneToPlay(latest, scene.id);
    if ('error' in target) return { success: false, error: target.error };
    const activated = await activateOnLoopA(engine, latest, target, 'deck:setActiveScene');
    if (!current()) return superseded();
    if (!activated && req.byTool) chosenByTool = { owner, sceneId: target.id, at: Date.now() };
    return activated ?? { success: true, sceneId: target.id, deferTrackLoading: false };
  } catch (error) {
    if (!current()) return superseded();
    throw error;
  } finally {
    if (pendingSelections.get(owner) === token) pendingSelections.delete(owner);
  }
}

/**
 * S-578 (mgmt review): `deck:setLoopBars` on a core project. The loop IS the active scene's length there, and the
 * core's `deck.setLoopBars` writes it (`scene.setLength`, an intent past scene_set_bars' checks). So: loop-b and the
 * scene's own length are a no-op (nothing sent, no undo step); another length goes through scene:setBars' path
 * (`coreSetSceneBars`: the allowed lengths) and is the user's scene-length change: the same rule at every control.
 */
export async function coreDeckSetLoopBars(
  req: { deckId: string; bars: number },
  deps: CoreDeckDeps = defaultCoreDeckDeps(),
  setSceneBars: (sceneId: string, bars: number) => Promise<{ success: boolean; chordProgressionCleared?: boolean; error?: string; reason?: string }> = defaultSetSceneBars
): Promise<CoreDeckReply & { reason?: string; chordProgressionCleared?: boolean }> {
  if (req.deckId === 'loop-b') return { success: true };
  if (req.deckId !== 'loop-a') return { success: false, error: `Deck not found: ${req.deckId}` };
  const doc = deps.document();
  if (!doc) return { success: false, error: 'The project document is not loaded yet.', code: 'PROJECT_NOT_LOADED' };
  const scene = sceneToPlay(doc, undefined);
  if ('error' in scene) return { success: false, error: scene.error };
  if (req.bars === scene.lengthBars) return { success: true, sceneId: scene.id };
  const r = await setSceneBars(scene.id, req.bars);
  if (r.success) return { success: true, sceneId: scene.id, chordProgressionCleared: r.chordProgressionCleared === true };
  return { success: false, error: r.error ?? `The scene's length could not change to ${req.bars} bars`, sceneId: scene.id, ...(r.reason ? { reason: r.reason } : {}) };
}

/**
 * S-600: `deck:setBPM` (and the deck_set_bpm tool) on a core project. There is one project tempo (the decks follow it,
 * ADR 0003 D2), so a deck's BPM IS the project tempo: the project's own tempo is a no-op (nothing sent, no undo step,
 * as the core's deck.setBPM answers it); another tempo is the tempo control's change (`deck:setGlobalBPM`'s path:
 * the legacy BPM lock, then one `project.setTempo` through dsl_set_tempo), refused in its words when locked.
 */
export async function coreDeckSetBPM(
  req: { deckId: string; bpm: number },
  deps: Pick<CoreDeckDeps, 'document'> = defaultCoreDeckDeps(),
  saveTempo: (bpm: number) => Promise<{ success: boolean; error?: string; bpmLocked?: true }> = defaultSaveTempo
): Promise<CoreDeckReply & { bpm?: number; unchanged?: true; bpmLocked?: true }> {
  if (req.deckId !== 'loop-a' && req.deckId !== 'loop-b') return { success: false, error: `Deck not found: ${req.deckId}` };
  if (!Number.isFinite(req.bpm)) return { success: false, error: `bpm must be a number, got ${String(req.bpm)}` };
  const doc = deps.document();
  if (!doc) return { success: false, error: 'The project document is not loaded yet.', code: 'PROJECT_NOT_LOADED' };
  if (sameTempo(req.bpm, doc.project.tempo)) return { success: true, bpm: req.bpm, unchanged: true };
  const r = await saveTempo(req.bpm);
  if (r.success) return { success: true, bpm: req.bpm };
  return { success: false, error: r.error ?? `The tempo could not change to ${req.bpm} BPM`, ...(r.bpmLocked ? { bpmLocked: true as const } : {}) };
}

/**
 * Red team NIT: the tempo the document would hold after the write. `project.setTempo` stores the f64 as given (no
 * rounding: sas-engine-core facade.rs / apply.rs; dsl_set_tempo's range check refuses, it never clamps an accepted
 * value), so the only difference to absorb is float noise from the renderer's arithmetic (117.99999999 for 118):
 * within a millionth of a BPM is the same tempo, and nothing is sent.
 */
export const TEMPO_SAME_EPSILON = 1e-6;
export function sameTempo(a: number, b: number): boolean {
  return Math.abs(a - b) <= TEMPO_SAME_EPSILON;
}

async function defaultSaveTempo(bpm: number): Promise<{ success: boolean; error?: string; bpmLocked?: true }> {
  const { coreSaveTempo } = await import('./core-scene-ipc');
  return coreSaveTempo(bpm);
}

async function defaultSetSceneBars(sceneId: string, bars: number): Promise<{ success: boolean; error?: string; reason?: string }> {
  const { coreSetSceneBars } = await import('./core-scene-ipc');
  return coreSetSceneBars(sceneId, bars);
}
