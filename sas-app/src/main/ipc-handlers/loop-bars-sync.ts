import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import { barsToSeconds, tryParseTimeSignature } from '../../shared/utils/time-signature';
import { getSceneLoopRangeService } from '../services/scene-loop-range-service';
import {
  normalizeLoopRange,
  type SceneLoopRange,
} from '../../shared/utils/scene-loop-range';

/**
 * Minimal engine surface the loop-bars sync needs. Declared structurally so this
 * module's only STATIC runtime imports are pure shared utils + the (pure,
 * in-memory) scene-loop-range-service — no electron / native engine — which
 * keeps it free of import side effects and trivially unit-testable. The real
 * shared legacy engine is structurally compatible.
 * (resyncSceneTimeSignatureToEngine / setSceneLoopRangeAndSync below reach the
 * real services via DYNAMIC imports, preserving the side-effect-free module
 * load.) The transport position methods are optional so lean test fakes (and
 * callers that don't need the position discipline) can omit them.
 */
export interface LoopBarsSyncEngine {
  deckGetState(deckId: string): Promise<{
    ok: boolean;
    data?: { state: { loopBars: number; bpm: number } };
  }>;
  deckSetLoopBars(deckId: string, bars: number): Promise<{ ok: boolean; error?: string }>;
  transportSetLoopRange(startSeconds: number, endSeconds: number): Promise<unknown>;
  transportGetPosition?(): Promise<{ ok: boolean; data?: number }>;
  transportSetPosition?(seconds: number): Promise<unknown>;
}

/**
 * What applyTransportLoopWindow needs to know about the content on a deck.
 * `sceneId` (DB UUID) keys the ephemeral loop-range lookup; null = content
 * with no sub-loop concept (e.g. a transition on the deck). `sceneBars` /
 * `bpm` fall back to the deck's engine state when omitted; omitted
 * `timeSignature` reproduces the legacy 4/4 math exactly.
 */
export interface TransportLoopWindowInfo {
  sceneId: string | null;
  sceneBars?: number;
  timeSignature?: string;
  bpm?: number;
}

/**
 * Pure math for the transport loop window: the sub-loop window in seconds
 * when a range is active, the full scene otherwise. Meter-aware — a 6/8
 * scene's bar is 3 quarter notes, not 4.
 */
export function computeLoopWindowSeconds(args: {
  sceneBars: number;
  bpm: number;
  timeSignature?: string;
  range: SceneLoopRange | null;
}): { startSeconds: number; endSeconds: number } {
  const startBar = args.range?.startBar ?? 0;
  const endBar = args.range?.endBar ?? args.sceneBars;
  return {
    startSeconds: barsToSeconds(startBar, args.bpm, args.timeSignature),
    endSeconds: barsToSeconds(endBar, args.bpm, args.timeSignature),
  };
}

/**
 * THE transport loop-range chokepoint. Every writer of the (Edit-global)
 * transport loop range MUST route through here so an active sub-loop window
 * (loop markers) survives BPM changes, bar-count syncs, and scene switches —
 * scattered `transportSetLoopRange(0, …)` calls were the #1 clobber hazard.
 *
 * Consults the ephemeral scene-loop-range service for `info.sceneId`; a
 * stored range is re-validated against the scene's current bar count
 * defensively (invalid/full → full-scene window). With
 * `opts.ensurePositionInside` (and an engine that exposes the position
 * methods), the transport playhead is snapped to the window start when it
 * sits outside [start, end) — otherwise the legacy engine would play the out-of-window
 * material until the next wrap.
 *
 * Best-effort like the rest of this module: logs and returns null on any
 * engine error; never throws.
 */
export async function applyTransportLoopWindow(
  engine: LoopBarsSyncEngine,
  deckId: string,
  info: TransportLoopWindowInfo,
  opts?: { ensurePositionInside?: boolean }
): Promise<{ startSeconds: number; endSeconds: number } | null> {
  let sceneBars = info.sceneBars;
  let bpm = info.bpm;
  if (sceneBars === undefined || bpm === undefined) {
    const state = await engine.deckGetState(deckId);
    if (!state.ok || !state.data) {
      console.warn(`[loopBarsSync] applyTransportLoopWindow: deckGetState(${deckId}) failed`);
      return null;
    }
    sceneBars = sceneBars ?? state.data.state.loopBars;
    bpm = bpm ?? state.data.state.bpm;
  }

  let range: SceneLoopRange | null = null;
  if (info.sceneId) {
    const stored = getSceneLoopRangeService().get(info.sceneId);
    if (stored) {
      const normalized = normalizeLoopRange(stored.startBar, stored.endBar, sceneBars);
      range = normalized.kind === 'range' ? normalized.range : null;
    }
  }

  const window = computeLoopWindowSeconds({
    sceneBars,
    bpm,
    timeSignature: info.timeSignature,
    range,
  });
  console.log(
    `[loopBarsSync] transport loop window: ${window.startSeconds.toFixed(3)}-${window.endSeconds.toFixed(3)}s` +
      (range
        ? ` (sub-loop bars ${range.startBar}-${range.endBar} of ${sceneBars} @ ${bpm} BPM)`
        : ` (${sceneBars} bars @ ${bpm} BPM)`)
  );
  await engine.transportSetLoopRange(window.startSeconds, window.endSeconds);

  if (opts?.ensurePositionInside && engine.transportGetPosition && engine.transportSetPosition) {
    const pos = await engine.transportGetPosition();
    if (pos.ok && typeof pos.data === 'number') {
      if (pos.data < window.startSeconds || pos.data >= window.endSeconds) {
        console.log(
          `[loopBarsSync] transport position ${pos.data.toFixed(3)}s outside window — snapping to ${window.startSeconds.toFixed(3)}s`
        );
        await engine.transportSetPosition(window.startSeconds);
      }
    }
  }

  return window;
}

/**
 * Mirror a scene's bar length onto a deck's loop: set deck.loopBars when it
 * differs and (when the deck is live) resize the transport loop range so
 * playback loops over the FULL scene. Shared by deck:setActiveScene and
 * scene:setBars so the deck/scene bar length can't silently drift — that drift
 * was the root cause of "a 16-bar scene only loops 4 bars": the bar-count change
 * updated the DB + chords but never the engine deck, so a later BPM change sized
 * the transport loop from a stale deck.loopBars. Best-effort: logs and returns
 * on any engine error; never throws.
 */
export async function syncDeckLoopBarsToScene(
  engine: LoopBarsSyncEngine,
  deckId: string,
  sceneBars: number,
  opts: {
    resizeTransport: boolean;
    /** DB scene UUID — lets the resize respect an active sub-loop window. */
    sceneId?: string;
    /** Scene meter "N/D"; omitted = 4/4 (legacy math). */
    timeSignature?: string;
  }
): Promise<void> {
  const stateBefore = await engine.deckGetState(deckId);
  const currentLoopBars =
    stateBefore.ok && stateBefore.data ? stateBefore.data.state.loopBars : undefined;

  if (currentLoopBars !== sceneBars) {
    const setResult = await engine.deckSetLoopBars(deckId, sceneBars);
    if (!setResult.ok) {
      console.warn(
        `[loopBarsSync] deckSetLoopBars(${deckId}, ${sceneBars}) failed: ${setResult.error}`
      );
      return;
    }
    console.log(`[loopBarsSync] synced deck ${deckId} loopBars=${currentLoopBars} → ${sceneBars}`);
  }

  if (!opts.resizeTransport) return;

  // The transport loop range is sized for the previous bar count and the C++
  // engine never wraps it; recompute from the current bpm + (post-update)
  // loopBars so audio loops at the right point. Routed through the loop-window
  // chokepoint so an active sub-loop (loop markers) survives the resync.
  await applyTransportLoopWindow(engine, deckId, {
    sceneId: opts.sceneId ?? null,
    timeSignature: opts.timeSignature,
  });
}

/**
 * Set (or clear) a scene's EPHEMERAL sub-loop window and mirror it onto the
 * live transport when the scene is playing on a deck. Shared by the
 * scene:setLoopRange IPC handler and the scene_set_loop_range tool so both
 * surfaces behave identically (the same split as scene-service +
 * resyncSceneTimeSignatureToEngine).
 *
 * The state write is authoritative (validated against the scene's current
 * length_bars); the engine mirror is best-effort — warn-and-continue, so a
 * dead engine can't fail the marker drag. Only decks whose ACTIVE content is
 * this scene get the transport window applied (the transport loop range is
 * Edit-global — touching it for a merely-assigned scene would disturb
 * whatever is actually playing); the deck:play path re-derives the window on
 * every play, so non-live scenes pick their range up naturally.
 *
 * All service/engine access is via dynamic import to keep this module's load
 * side-effect free.
 */
export interface SetSceneLoopRangeSyncResult {
  success: boolean;
  range?: SceneLoopRange | null;
  sceneBars?: number;
  error?: string;
  reason?: 'no_project' | 'not_found' | 'invalid_range';
}

export async function setSceneLoopRangeAndSync(
  dbSceneId: string,
  range: { startBar: number; endBar: number } | null
): Promise<SetSceneLoopRangeSyncResult> {
  const { projectBindingService } = await import(
    '../../music-engine/services/project-binding-service'
  );
  const project = projectBindingService.getCurrentProject();
  if (!project?.id) {
    return { success: false, error: 'No active project', reason: 'no_project' };
  }

  // The scene's length and meter were the retired music DB's (D-672). Both callers (scene:setLoopRange,
  // scene_set_loop_range) answer from the core on a core project (core-scene-loops.ts) before they reach this.
  throw new LegacyDatabaseRetiredError(`setSceneLoopRangeAndSync: ${dbSceneId} (${range ? `${range.startBar}-${range.endBar}` : 'clear'})`);
}

/**
 * Mirror a scene's (just-changed) time signature onto the engine: the Edit
 * transport meter when the scene is the ACTIVE scene, and each deck whose
 * clip assignment or active content is this scene (the same deck-targeting
 * scene:setBars uses for syncDeckLoopBarsToScene). Shared by the
 * scene:setTimeSignature IPC handler and the scene_set_time_signature tool
 * so both surfaces resync identically.
 *
 * Best-effort by design: setSceneTimeSignature only succeeds on TRACK-FREE
 * scenes, so there is no audible content to desync — every failure (engine
 * unreachable, METER_DEN_CHANGE_WHILE_PLAYING) is warn-and-continue. Never
 * throws. All service/engine access is via dynamic import to keep this
 * module's load side-effect free.
 */
export async function resyncSceneTimeSignatureToEngine(
  dbSceneId: string,
  timeSignature: string
): Promise<void> {
  try {
    const parsed = tryParseTimeSignature(timeSignature);
    if (!parsed) return;

    const { projectBindingService } = await import(
      '../../music-engine/services/project-binding-service'
    );
    const project = projectBindingService.getCurrentProject();
    if (!project) return;

    const { getSharedEngine } = await import('../../audio-engine/engine-client');
    const engine = await getSharedEngine();

    // ACTIVE scene → stamp the Edit's transport meter.
    if (project.activeSceneId === dbSceneId) {
      const r = await engine.transportSetTimeSignature(parsed.num, parsed.den);
      if (!r.ok) {
        console.warn(
          `[timeSigSync] transportSetTimeSignature(${parsed.num}/${parsed.den}) failed: ${r.error ?? 'unknown'}`
        );
      }
    }

    // The decks with a clip assignment for the scene were the retired music DB's (D-672): thrown here, as that read did,
    // into the warning below (the transport meter above is already stamped).
    throw new LegacyDatabaseRetiredError(`timeSigSync: deck assignments of ${dbSceneId}`);
  } catch (err: unknown) {
    // Sync is best-effort — never fail the meter change because of it.
    console.warn('[timeSigSync] resync threw (continuing):', err);
  }
}
