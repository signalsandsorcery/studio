/**
 * S-921 (D-726): loop-a's two scene facts while it plays: the scene the audio PLAYS and the scene a switch is QUEUED to.
 *
 * Steve: "I suggest we highlight the target scene that is "queued" but always show the progress bar on the scene that
 * is actually playing". The core takes `scene.activate` at once (the session's active scene moves, `sceneActivated`
 * is pushed at the request, as C++ did) but, on a playing deck, the audio switches at the deck's next loop boundary
 * (B7, S-918). So the active scene is the SELECTION, and the playing scene is tracked here.
 *
 * Signals (the core's events, nothing timed):
 * - `sceneActivated {sceneId}`: the active scene. Stopped deck: the switch is immediate (nothing queued). Playing deck:
 *   the playing scene again cancels the queue (the core queues the way back for the same boundary, so the audio never
 *   leaves it, S-918 `a_queued_switch_taken_back_before_the_boundary_never_parks_the_playing_scene`); another scene is
 *   queued.
 * - `deckBoundary {deckId: 'loop-a', loopCount}` (loopCount = the 0-based loop just completed): the boundary that ends
 *   the loop playing at the request adopts the queued scene. That loop's index is checked against the deck's state at
 *   the request (`deck.getPhase`'s loopCount, [`SceneQueueTracker.notePhaseAtRequest`]) so a boundary that happened
 *   just before the click, pushed just after it, is not taken for the hand-over.
 * - `deckStateChanged {deckId: 'loop-a', property: 'playing'}` / `allDecksStopped`: play starts on the active scene;
 *   a stop clears the queue.
 *
 * Scene lengths (Steve, S-921: "each scene can be a differnt bar length, this needs to always be factored in"): the
 * hand-over is the end of the PLAYING scene's loop (its length, never the target's); the snapshot carries both
 * scenes' lengths, and the first boundary after a hand-over is checked against the adopted scene's length
 * (`loopBarsCheck`: the deck's `loopBars` there must be the new scene's; a mismatch is the core's, logged with the
 * event's values, never corrected here).
 *
 * S-925 (Steve on 6.0.0: "I clicked another scene and I didn't see the queuing UI happen, then after if finshed the
 * first the first loop playthrough all the queuing and plaback started working perfectly"): the tracker knew the
 * playing scene only from a `sceneActivated` since its last reset, and the core pushes none at an open (the saved scene
 * is the session's, `decks['loop-a'].activeSceneId`) nor for a Play on the active scene (core-deck-play.ts sends no
 * `scene.activate` then). Play then named no playing scene, and the next click was taken as "now": no Queued badge,
 * the progress bar on the target, while the core queued it. Now the open document is the fallback: `projectLoaded`
 * seeds the active scene from it, Play with none known plays the document's, and a click while the deck plays is
 * never adopted as the playing scene at once (the core holds it to the boundary, so it is queued).
 *
 * Known limit (the core job filed in S-921's report): the core does not name the scene a boundary adopted. A switch
 * whose schedule misses the boundary it was queued for (published too late) lands one loop later, and this tracker
 * would move one loop early. A generic deck event or a playing-scene field in deck state closes it.
 */

import type { EngineEvent } from '../../audio-engine/engine-client';
import { activeCoreDocument } from './core-document-runtime';
import { findCoreScene } from './core-document';

export const SCENE_QUEUE_DECK = 'loop-a';

/** What loop-a plays and what it is queued to (both null when stopped). */
export interface SceneQueueSnapshot {
  deckId: typeof SCENE_QUEUE_DECK;
  /** The deck runs. */
  playing: boolean;
  /** The selected (session-active) scene: what a click or scene_activate chose last. */
  activeSceneId: string | null;
  /** The scene the audio plays now (null when the deck is stopped). */
  playingSceneId: string | null;
  /** The scene the deck switches to at its next loop boundary (null when nothing is queued). */
  queuedSceneId: string | null;
  /** The playing scene's length in bars (the loop the hand-over waits for); null when unknown or stopped. */
  playingSceneBars: number | null;
  /** The queued scene's length in bars (the loop after the hand-over); null when nothing is queued. */
  queuedSceneBars: number | null;
  /** The last loop-a boundary seen while playing (the deck's own loop length and times). */
  lastBoundary: SceneQueueBoundary | null;
  /**
   * The first boundary after the last hand-over, checked: the deck's loopBars there against the adopted scene's
   * length. `match: false` is a core finding (its loop length did not follow the adopted scene).
   */
  loopBarsCheck: LoopBarsCheck | null;
}

/** One loop-a `deckBoundary` push (loopCount = the 0-based loop just completed). */
export interface SceneQueueBoundary {
  loopCount: number;
  loopBars: number | null;
  boundaryTime: number | null;
  nextBoundaryTime: number | null;
}

export interface LoopBarsCheck {
  sceneId: string;
  /** The adopted scene's length (bars). */
  sceneBars: number;
  /** The deck's loopBars at the first boundary after the hand-over. */
  deckLoopBars: number;
  loopCount: number;
  match: boolean;
}

/** A scene's length and meter, from the open document. */
export interface SceneLength {
  lengthBars: number;
  meterNum: number;
  meterDen: number;
}

export type SceneLengthLookup = (sceneId: string) => SceneLength | null;

/** S-925: loop-a's active scene in the open document (`session.decks['loop-a'].activeSceneId`); null when none. */
export type DocumentActiveSceneLookup = () => string | null;

/** How an activation landed: `now` (stopped deck, or the playing scene), `queued` (at the next loop boundary). */
export type SceneSwitchTiming = 'now' | 'queued';

export class SceneQueueTracker {
  private playing = false;
  private active: string | null = null;
  private playingScene: string | null = null;
  private queued: string | null = null;
  /** loopCount of the last loop-a boundary since the deck started (-1: none yet). */
  private lastBoundaryLoop = -1;
  /** The boundary loopCount that adopts the queued scene (the index of the loop playing at the request). */
  private adoptAtLoop: number | null = null;
  /** Bumped on every queue request, so a late phase read for an older request is dropped. */
  private requestSeq = 0;
  /** The phase read of the last queue request has not answered yet. */
  private phasePending = false;
  private lastBoundary: SceneQueueBoundary | null = null;
  /** The hand-over to check at the next boundary: the adopted scene and the loopCount of the hand-over boundary. */
  private checkAfter: { sceneId: string; loopCount: number } | null = null;
  private loopBarsCheck: LoopBarsCheck | null = null;
  private readonly listeners = new Set<(s: SceneQueueSnapshot) => void>();

  constructor(
    private readonly sceneLength: SceneLengthLookup = (): null => null,
    private readonly documentActiveScene: DocumentActiveSceneLookup = (): null => null
  ) {}

  snapshot(): SceneQueueSnapshot {
    const playingId = this.playing ? this.playingScene : null;
    const queuedId = this.playing ? this.queued : null;
    return {
      deckId: SCENE_QUEUE_DECK,
      playing: this.playing,
      activeSceneId: this.active,
      playingSceneId: playingId,
      queuedSceneId: queuedId,
      playingSceneBars: playingId ? (this.sceneLength(playingId)?.lengthBars ?? null) : null,
      queuedSceneBars: queuedId ? (this.sceneLength(queuedId)?.lengthBars ?? null) : null,
      lastBoundary: this.playing ? this.lastBoundary : null,
      loopBarsCheck: this.loopBarsCheck,
    };
  }

  /** A scene's length and meter (the lookup the tracker was made with). */
  lengthOf(sceneId: string): SceneLength | null {
    return this.sceneLength(sceneId);
  }

  /** Subscribe to changes; returns an unsubscribe. */
  onChange(listener: (s: SceneQueueSnapshot) => void): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  /** The session's active scene moved. Returns the timing and, for a queued switch, the request's sequence number. */
  sceneActivated(sceneId: string): { timing: SceneSwitchTiming; requestSeq: number | null } {
    this.active = sceneId;
    if (!this.playing) {
      this.setQueue(null);
      this.emit();
      return { timing: 'now', requestSeq: null };
    }
    if (this.playingScene === null && this.queued === null) {
      // S-925: the deck plays but no scene was named at its start. The core holds a switch to the boundary, so the
      // target is never the playing scene: the document's active scene (not re-read for this push yet) is, when it
      // names another one; else nothing is known to play and the target is queued.
      const fromDocument = this.documentActiveScene();
      if (fromDocument !== null && fromDocument !== sceneId) this.playingScene = fromDocument;
    }
    if (sceneId === this.playingScene) {
      // The playing scene again: the queue is taken back, the audio never leaves it.
      this.setQueue(null);
      this.emit();
      return { timing: 'now', requestSeq: null };
    }
    const keep = this.queued !== null ? this.adoptAtLoop : null;
    this.setQueue(sceneId);
    this.adoptAtLoop = keep ?? this.lastBoundaryLoop + 1;
    this.requestSeq += 1;
    this.phasePending = true;
    this.emit();
    return { timing: 'queued', requestSeq: this.requestSeq };
  }

  /**
   * The deck's state read at a queue request: `loopCount` loops completed, so the loop playing is index `loopCount`
   * and its end boundary (loopCount = that index) is the hand-over. Never moves the hand-over earlier. `null`: the
   * read failed (the boundary count alone decides). A boundary that arrived while the read was out is judged now.
   */
  notePhaseAtRequest(requestSeq: number, loopCount: number | null): void {
    if (requestSeq !== this.requestSeq) return;
    this.phasePending = false;
    if (this.queued === null || this.adoptAtLoop === null) return;
    if (loopCount !== null && Number.isInteger(loopCount) && loopCount > this.adoptAtLoop) this.adoptAtLoop = loopCount;
    if (this.playing && this.lastBoundaryLoop >= this.adoptAtLoop) this.adopt();
  }

  /** loop-a crossed a loop boundary (`loopCount` = the 0-based loop just completed). */
  deckBoundary(b: SceneQueueBoundary): void {
    const loopCount = b.loopCount;
    if (!Number.isFinite(loopCount)) return;
    this.lastBoundaryLoop = loopCount;
    this.lastBoundary = b;
    this.checkLoopBars(b);
    // While the request's phase read is out, a boundary waits for it (it may be one from before the click).
    if (this.phasePending) return;
    if (this.playing && this.queued !== null && this.adoptAtLoop !== null && loopCount >= this.adoptAtLoop) this.adopt();
  }

  /** loop-a started or stopped. */
  deckPlaying(playing: boolean): void {
    if (playing === this.playing) return;
    this.playing = playing;
    this.lastBoundaryLoop = -1;
    this.lastBoundary = null;
    this.checkAfter = null;
    this.setQueue(null);
    // S-925: with no activation seen since the open, the deck plays the document's active scene.
    this.playingScene = playing ? (this.active ?? this.documentActiveScene()) : null;
    this.emit();
  }

  /**
   * S-925: a project was loaded: nothing known of the deck, and its active scene is the document's (the core pushes no
   * `sceneActivated` for the saved scene). The app's synthetic `projectLoaded` comes after the document is adopted, so
   * it corrects a seed read from the previous document at the core's own earlier event.
   */
  projectLoaded(): void {
    this.reset();
    const seeded = this.documentActiveScene();
    if (seeded === null) return;
    this.active = seeded;
    this.emit();
  }

  /** A new project or engine: nothing known. */
  reset(): void {
    this.playing = false;
    this.active = null;
    this.playingScene = null;
    this.lastBoundaryLoop = -1;
    this.lastBoundary = null;
    this.checkAfter = null;
    this.loopBarsCheck = null;
    this.setQueue(null);
    this.emit();
  }

  private adopt(): void {
    this.playingScene = this.queued;
    if (this.queued !== null) this.checkAfter = { sceneId: this.queued, loopCount: this.lastBoundaryLoop };
    this.setQueue(null);
    this.emit();
  }

  /** The first boundary after a hand-over: the deck's loop must be the adopted scene's length. */
  private checkLoopBars(b: SceneQueueBoundary): void {
    const c = this.checkAfter;
    if (!c || b.loopCount <= c.loopCount) return;
    this.checkAfter = null;
    const len = this.sceneLength(c.sceneId);
    if (!len || b.loopBars === null) return;
    const match = b.loopBars === len.lengthBars;
    this.loopBarsCheck = { sceneId: c.sceneId, sceneBars: len.lengthBars, deckLoopBars: b.loopBars, loopCount: b.loopCount, match };
    if (!match) {
      console.warn(
        `[SceneQueue] S-921: after the hand-over to ${c.sceneId} (${len.lengthBars} bars) the deck's loop is ${b.loopBars} bars ` +
          `(deckBoundary loopCount ${b.loopCount}, boundaryTime ${String(b.boundaryTime)}, nextBoundaryTime ${String(b.nextBoundaryTime)}): ` +
          'the core did not follow the adopted scene\'s length (a scene loop range also shortens it)'
      );
    }
  }

  private setQueue(sceneId: string | null): void {
    this.queued = sceneId;
    if (sceneId === null) {
      this.adoptAtLoop = null;
      this.phasePending = false;
    }
  }

  private emit(): void {
    const s = this.snapshot();
    for (const l of this.listeners) {
      try {
        l(s);
      } catch (err: unknown) {
        console.warn(`[SceneQueue] listener failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

/** A phase read slower than this is treated as unknown (the boundary count alone decides). */
export const PHASE_READ_TIMEOUT_MS = 500;

/** The engine's push, fed to a tracker. `readPhase` reads loop-a's loopCount at a queue request (null when unknown). */
export function feedSceneQueueEvent(
  tracker: SceneQueueTracker,
  event: EngineEvent,
  readPhase: () => Promise<number | null>,
  phaseTimeoutMs: number = PHASE_READ_TIMEOUT_MS
): void {
  const p = event.params ?? {};
  switch (event.eventName) {
    case 'sceneActivated': {
      const id = typeof p.sceneId === 'string' ? p.sceneId : '';
      if (!id) return;
      const r = tracker.sceneActivated(id);
      if (r.requestSeq !== null) {
        const seq = r.requestSeq;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), phaseTimeoutMs);
        });
        void Promise.race([readPhase(), timeout])
          .then((loops) => tracker.notePhaseAtRequest(seq, loops))
          .catch(() => tracker.notePhaseAtRequest(seq, null))
          .finally(() => clearTimeout(timer));
      }
      return;
    }
    case 'deckBoundary':
      if (p.deckId === SCENE_QUEUE_DECK && typeof p.loopCount === 'number') {
        const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
        tracker.deckBoundary({ loopCount: p.loopCount, loopBars: n(p.loopBars), boundaryTime: n(p.boundaryTime), nextBoundaryTime: n(p.nextBoundaryTime) });
      }
      return;
    case 'deckStateChanged':
      if (p.deckId === SCENE_QUEUE_DECK && p.property === 'playing' && typeof p.value === 'boolean') tracker.deckPlaying(p.value);
      return;
    case 'allDecksStopped':
      tracker.deckPlaying(false);
      return;
    case 'projectLoaded':
      tracker.projectLoaded();
      return;
    default:
      return;
  }
}

let shared: SceneQueueTracker | null = null;
let unsubscribe: (() => void) | null = null;

/** The app's tracker (one; main process). */
export function getSceneQueueTracker(): SceneQueueTracker {
  if (!shared) shared = new SceneQueueTracker(documentSceneLength, documentActiveScene);
  return shared;
}

/** S-925: loop-a's active scene in the open core document (null on a legacy project or with none). */
function documentActiveScene(): string | null {
  return activeCoreDocument()?.doc.session.decks['loop-a']?.activeSceneId ?? null;
}

/** A scene's length from the open core document (null on a legacy project or an unknown scene). */
function documentSceneLength(sceneId: string): SceneLength | null {
  const active = activeCoreDocument();
  if (!active) return null;
  const place = findCoreScene(active.doc.project, sceneId);
  if (!place) return null;
  return { lengthBars: place.scene.lengthBars, meterNum: place.scene.meter.num, meterDen: place.scene.meter.den };
}

/** loop-a's playing and queued scenes now (the deck tools' and the renderer's read). */
export function getSceneQueueSnapshot(): SceneQueueSnapshot {
  return getSceneQueueTracker().snapshot();
}

/** Subscribe the tracker to the engine's push. Idempotent; survives reconnects (onSharedEngineEvent). */
export async function startSceneQueueTracking(): Promise<void> {
  if (unsubscribe) return;
  const { onSharedEngineEvent, getSharedEngine } = await import('../../audio-engine/engine-client');
  const tracker = getSceneQueueTracker();
  const readPhase = async (): Promise<number | null> => {
    const engine = await getSharedEngine();
    const r = await engine.deckGetPhase(SCENE_QUEUE_DECK);
    const loops: unknown = r.ok ? (r.data as { loopCount?: unknown } | undefined)?.loopCount : undefined;
    return typeof loops === 'number' ? loops : null;
  };
  unsubscribe = onSharedEngineEvent((event: EngineEvent): void => feedSceneQueueEvent(tracker, event, readPhase));
}

/** loop-a's position when a switch was asked for (`deck.getPhase`: phase 0-1 within the playing loop). */
export interface DeckPhaseRead {
  phase: number;
}

/** When a queued switch lands, from the PLAYING scene's length (never the target's). */
export interface SceneHandover {
  /** Bars of the playing scene's loop still to play (fractional). */
  barsRemaining: number;
  /** Seconds until the hand-over at the project tempo. */
  secondsRemaining: number;
  /** The playing scene's loop length the hand-over waits for. */
  playingSceneBars: number;
}

/**
 * The hand-over: the rest of the playing scene's loop. `phase` is within the deck's loop, which is the playing scene's
 * (its length, its meter); `bpm` is the project tempo (quarter notes per minute).
 */
export function computeHandover(playing: SceneLength, phase: number, bpm: number): SceneHandover | null {
  if (!Number.isFinite(phase) || !Number.isFinite(bpm) || bpm <= 0 || playing.lengthBars <= 0 || playing.meterDen <= 0) return null;
  const p = Math.min(Math.max(phase, 0), 1);
  const barsRemaining = playing.lengthBars * (1 - p);
  const quartersPerBar = (playing.meterNum * 4) / playing.meterDen;
  return { barsRemaining, secondsRemaining: (barsRemaining * quartersPerBar * 60) / bpm, playingSceneBars: playing.lengthBars };
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

/** The words (and fields) an agent gets for a switch: "now" or "queued until bar 1 of the next loop", with the time. */
export function describeSceneSwitch(
  s: SceneQueueSnapshot,
  sceneId: string,
  handover: SceneHandover | null
): { timing: SceneSwitchTiming; words: string; handover: SceneHandover | null } {
  if (s.playing && s.queuedSceneId === sceneId && s.playingSceneId !== sceneId) {
    const when = handover
      ? `, in ${round1(handover.barsRemaining)} bar${round1(handover.barsRemaining) === 1 ? '' : 's'} (${round1(handover.secondsRemaining)} s): the playing scene finishes its ${handover.playingSceneBars}-bar loop first`
      : ': the playing scene finishes its loop first';
    return { timing: 'queued', words: `queued until bar 1 of the next loop${when}`, handover };
  }
  return { timing: 'now', words: s.playing ? 'now (it is the scene playing)' : 'now (the deck is stopped)', handover: null };
}

/** What a scene switch reports to an agent (scene_activate / scene_queue). */
export interface SceneSwitchReport {
  timing: SceneSwitchTiming;
  words: string;
  playingSceneId: string | null;
  queuedSceneId: string | null;
  playingSceneBars: number | null;
  queuedSceneBars: number | null;
  handover: SceneHandover | null;
}

export interface SceneSwitchReportDeps {
  snapshot: () => SceneQueueSnapshot;
  lengthOf: (sceneId: string) => SceneLength | null;
  /** loop-a's phase now (null when it cannot be read). */
  readPhase: () => Promise<DeckPhaseRead | null>;
  /** The project tempo (null when unknown). */
  tempo: () => number | null;
}

function defaultReportDeps(): SceneSwitchReportDeps {
  const tracker = getSceneQueueTracker();
  return {
    snapshot: () => tracker.snapshot(),
    lengthOf: (id) => tracker.lengthOf(id),
    readPhase: async () => {
      const { getSharedEngine } = await import('../../audio-engine/engine-client');
      const engine = await getSharedEngine();
      const r = await engine.deckGetPhase(SCENE_QUEUE_DECK);
      const phase: unknown = r.ok ? (r.data as { phase?: unknown } | undefined)?.phase : undefined;
      return typeof phase === 'number' ? { phase } : null;
    },
    tempo: () => activeCoreDocument()?.doc.project.tempo ?? null,
  };
}

/**
 * After `scene.activate {sceneId}`: now or queued, and for a queued switch the hand-over from the PLAYING scene's
 * length. Judged from the playing scene, not only the tracker's queue: the core's `sceneActivated` push may still be on
 * its way when the reply is read.
 */
export async function reportSceneSwitch(sceneId: string, deps: SceneSwitchReportDeps = defaultReportDeps()): Promise<SceneSwitchReport> {
  const s = deps.snapshot();
  const queued = s.playing && s.playingSceneId !== null && s.playingSceneId !== sceneId;
  const view: SceneQueueSnapshot = queued ? { ...s, queuedSceneId: sceneId } : { ...s, queuedSceneId: s.playing ? null : s.queuedSceneId };
  let handover: SceneHandover | null = null;
  if (queued && s.playingSceneId) {
    const len = deps.lengthOf(s.playingSceneId);
    const bpm = deps.tempo();
    const phase = len && bpm ? await deps.readPhase().catch(() => null) : null;
    if (len && bpm && phase) handover = computeHandover(len, phase.phase, bpm);
  }
  const d = describeSceneSwitch(view, sceneId, handover);
  return {
    timing: d.timing,
    words: d.words,
    playingSceneId: view.playingSceneId,
    queuedSceneId: view.queuedSceneId,
    playingSceneBars: view.playingSceneId ? (deps.lengthOf(view.playingSceneId)?.lengthBars ?? null) : null,
    queuedSceneBars: view.queuedSceneId ? (deps.lengthOf(view.queuedSceneId)?.lengthBars ?? null) : null,
    handover: d.handover,
  };
}
