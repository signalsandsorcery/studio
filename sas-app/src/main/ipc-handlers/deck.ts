import { dispatchCoreTempo } from '../services/core-tempo-command';
import { ipcMain } from 'electron';
import { isCoreProjectOpen } from '../services/core-project-state';
import { getEngineForTransport } from './engine-access';
import { resolveLiveEngineId } from '../services/engine-id-migration-service';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import { DomainEventBus } from '../services/domain-event-bus';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { getPlaybackRuleEngine } from '../services/playback-rule-engine';
import { stopDeck, stopAllDecks, type DeckStopResult } from '../services/deck-stop-service';
import { confirmDeckPlaying } from '../services/deck-play-confirm';
import { scheduleProjectSave } from '../services/debounced-project-save';
import type { DeckId } from '../../shared/types/deck.types';
import { applyTransportLoopWindow } from './loop-bars-sync';
import { ENGINE_BUSY_PLUGIN_LOADING, type BridgeResult } from '../../audio-engine/bridge-interface';
import { isEngineBusy, isRenderRefusal, NOT_READY, startWait } from '../../audio-engine/engine-busy';
import { isSceneRenderInFlight } from '../../audio-engine/scene-render-activity';
import { runUserIntent, userEventOptions, userExecuteOptions, userIntentHandler, userProvenance } from '../services/user-intent';
import { DECK_B_RETIRED_CODE, DECK_B_RETIRED_MESSAGE } from '../tools/lib/deck-b-retired';

/** A deck:play request — the Play buttons' and (S-111) the deck_play tool's. */
export interface DeckPlayRequest {
  deckId: string;
  contentId?: string;
  contentType?: 'scene';
  /** The page's own Play button: `contentId` is the scene the page shows, not one that was asked for. */
  fromPage?: boolean;
}

/** What a play answers: `code` names a refusal the UI treats calmly (DECK_BUSY, TRANSITION_RENDER_IN_PROGRESS, FREEZE_IN_PROGRESS, …). */
export interface DeckPlayReply {
  success: boolean;
  error?: string;
  code?: string;
  /** How many of the scene's tracks need the synth to be heard; absent for none. */
  synthTracks?: number;
}

/** S-333: what a refused start tells the user — nothing started, the same Play works in a moment. */
export const RENDER_REFUSED_MESSAGE = 'Audio is rendering right now — press Play when it finishes';
export const PLUGIN_BUSY_REFUSED_MESSAGE = 'A plugin is still loading — press Play again in a moment';

/**
 * S-333 (the app half of S-241): an engine start refused because a scene render runs (RENDER_IN_PROGRESS) or a
 * plugin holds the message thread (ENGINE_BUSY_*) is a calm, typed refusal — never a raw red "Playback Failed".
 * The render case reuses TRANSITION_RENDER_IN_PROGRESS, which DeckContext already shows as an info notice.
 * Anything else: null (the caller keeps its own error).
 */
export function calmStartRefusal(result: BridgeResult<unknown>): DeckPlayReply | null {
  if (isRenderRefusal(result)) return { success: false, error: RENDER_REFUSED_MESSAGE, code: 'TRANSITION_RENDER_IN_PROGRESS' };
  // The engine core says what a start waits for. A plugin is named only where the engine names one.
  const wait = startWait(result);
  if (wait) return { success: false, error: wait.words, code: wait.code };
  if (result.errorCode === ENGINE_BUSY_PLUGIN_LOADING) return { success: false, error: PLUGIN_BUSY_REFUSED_MESSAGE, code: ENGINE_BUSY_PLUGIN_LOADING };
  if (isEngineBusy(result)) return { success: false, error: NOT_READY.words, code: NOT_READY.code };
  return null;
}

/**
 * THE deck play path (S-111): the Play buttons (deck:play) and the agents'
 * deck_play tool both come here, so an agent's play gets everything a
 * click does — the operation gate, the engine-readiness and track-loading
 * waits, PlaybackRuleEngine.prepareForPlayback() (deck exclusivity + bus
 * mutes, the S-106 bus-FX handoff, background renders stepping aside), the
 * scene unmute and the alt-track rotation. Never call engine.deckPlay /
 * performanceDeckPlay from a tool (guard: no-direct-deck-play.test.ts).
 */
export async function runDeckPlay({ deckId, contentId, contentType, fromPage }: DeckPlayRequest): Promise<DeckPlayReply> {
  // D-674: Deck B (loop-b, the performance deck) is retired: refused before any gate, engine call or event.
  if (deckId === 'loop-b') {
    console.log(`[IPC:PLAY] refused for "${deckId}": ${DECK_B_RETIRED_MESSAGE}`);
    return { success: false, error: DECK_B_RETIRED_MESSAGE, code: DECK_B_RETIRED_CODE };
  }
  // S-255 (Steve, D-104): a freeze operation blocks Play for its WHOLE run — between its tracks
  // too, where the render lock is free. Refused up front: the freeze never has to stop it again.
  {
    const { freezePlayRefusal } = await import('../services/freeze-operation-state');
    const refusal = freezePlayRefusal();
    if (refusal) {
      console.log(`[IPC:PLAY] refused for "${deckId}": ${refusal.message}`);
      return { success: false, error: refusal.message, code: refusal.code };
    }
  }
  // Phase 4 — stop-the-world guard. A transition render holds a global lock;
  // no deck may start while the lock is held (sas-app/CLAUDE.md).
  {
    const { isTransitionRenderInProgress, getActiveRenderKind, describeActiveRender, yieldBackgroundRender } = await import(
      '../services/transition-render-lock'
    );
    // S-115: background work (arrangement prep) steps aside — the user always wins.
    await yieldBackgroundRender();
    if (isTransitionRenderInProgress()) {
      return {
        success: false,
        error: `${describeActiveRender(getActiveRenderKind())} — playback starts once it finishes`,
        code: 'TRANSITION_RENDER_IN_PROGRESS',
      };
    }
  }
  // S-333: a scene render that holds no render lock (a scene WAV export, an audition preview, export_audio…) makes
  // the engine refuse the start — refuse HERE, before prepareForPlayback stops or mutes the other deck for a Play
  // that cannot start. Background renders already stepped aside above (their cancelled render has answered).
  if (isSceneRenderInFlight()) {
    console.log(`[IPC:PLAY] refused for "${deckId}": a scene render is in flight`);
    return { success: false, error: RENDER_REFUSED_MESSAGE, code: 'TRANSITION_RENDER_IN_PROGRESS' };
  }

  // Trial 1 r3: a core project plays on the core's deck wire (core-deck-play.ts); the body below reads the music DB
  // and drives the C++ engine's scene folders. The freeze and render refusals above apply to both.
  if (isCoreProjectOpen()) {
    const { coreDeckPlay } = await import('../services/core-deck-play');
    const r = await coreDeckPlay({ deckId, ...(fromPage ? { fromPage } : {}), ...(contentId ? { contentId } : {}) });
    if (r.success) {
      // The same user-provenance deck:play the legacy path emits on a confirmed start (SSE parity).
      const sceneId = r.sceneId ?? contentId;
      void runUserIntent('deck:play', { deckId, ...(sceneId ? { sceneId } : {}) }, () => {
        DomainEventBus.getInstance().emit(makeDomainEvent('deck:play', { deckId, ...(sceneId ? { sceneId } : {}), ...(fromPage ? { fromPage: true as const } : {}) }, userEventOptions()));
      });
    }
    return { success: r.success, ...(r.error !== undefined ? { error: r.error } : {}), ...(r.code !== undefined ? { code: r.code } : {}), ...(r.synthTracks ? { synthTracks: r.synthTracks } : {}) };
  }

  const playStartTime = Date.now();
  const elapsed = (): string => `T+${Date.now() - playStartTime}ms`;

  const ruleEngine = getPlaybackRuleEngine();
  // S-264: the arrangement taking the output while this Play confirms ends the wait at once.
  const takeoversAtStart = ruleEngine.arrangementTakeoverCount?.() ?? 0;
  const arrangementTookOver = (): boolean => (ruleEngine.arrangementTakeoverCount?.() ?? 0) !== takeoversAtStart;
  const { getDeckOperationManager } = await import('../services/deck-operation-manager');
  const opManager = getDeckOperationManager();

  // Helper to clean up the operation manager on early returns (error paths).
  // Success paths call transitionToPlaying() instead.
  const abandonOperation = (): void => {
    opManager.forceIdle(deckId as DeckId);
  };

  try {
    console.log(`[IPC:PLAY] ${elapsed()} - Play button pressed for deck "${deckId}" with content: ${contentType}/${contentId}`);

    // ========================================================================
    // OPERATION LIFECYCLE GATE — prevent concurrent play operations on the
    // same deck. If a play is already in progress (PREPARING or STARTING),
    // reject with a clear "busy" signal so the UI can show a spinner.
    // ========================================================================
    {
      const attempt = opManager.tryStartPlay(deckId as DeckId);
      if (!attempt.allowed) {
        console.log(`[IPC:PLAY] ${elapsed()} - Operation rejected: ${attempt.reason}`);
        return {
          success: false,
          error: attempt.reason,
          code: 'DECK_BUSY',
        };
      }
      console.log(`[IPC:PLAY] ${elapsed()} - Operation allowed, deck state: preparing`);
    }

    // ========================================================================
    // ENGINE READINESS GATE — prevent playback when CPU is overloaded or
    // xruns are occurring. Better to block with a clear message than to
    // start playing with crackles / broken audio.
    // ========================================================================
    {
      const { checkPlaybackReady, waitForPlaybackReady } = await import('../services/engine-load-guard');
      const immediateCheck = checkPlaybackReady();

      if (!immediateCheck.ready) {
        console.log(`[IPC:PLAY] ${elapsed()} - Engine not ready: ${immediateCheck.reason}. Waiting for settle...`);

        // Give the engine up to 5 seconds to settle
        const settleResult = await waitForPlaybackReady();

        if (!settleResult.ready) {
          console.error(`[IPC:PLAY] ${elapsed()} - Engine overloaded, blocking playback: ${settleResult.reason}`);
          abandonOperation();
          return {
            success: false,
            error: settleResult.reason,
            code: 'ENGINE_OVERLOADED',
          };
        }

        console.log(`[IPC:PLAY] ${elapsed()} - Engine settled, proceeding with playback`);
      }
    }

    // ========================================================================
    // TRACK LOADING GATE — wait for synth-track:load-to-engine to finish
    // before starting playback. Prevents buzzing from uninitialized plugins
    // (e.g. Surge XT mid-preset-restore) that output garbage audio.
    // ========================================================================
    {
      const { getTrackLoadingState, getActiveSceneLoadingState } = await import('../setup-handlers');
      const loadState = getTrackLoadingState();
      if (loadState.isLoading && loadState.promise) {
        // The active scene's tracks load FIRST; if this play targets that same
        // scene we only need ITS plugins ready, not the whole project's. Race
        // the active-scene "ready" signal against the full-load promise so we
        // start as soon as the active scene is up, but never wait longer than
        // the original full-load behaviour if the early signal is unavailable.
        const activeState = getActiveSceneLoadingState();
        const playingActiveScene =
          contentType === 'scene' && !!contentId && activeState.sceneId === contentId && !!activeState.promise;
        if (playingActiveScene && activeState.promise) {
          console.log(`[IPC:PLAY] ${elapsed()} - Waiting for ACTIVE scene tracks (project still loading in background)...`);
          await Promise.race([activeState.promise, loadState.promise]);
          console.log(`[IPC:PLAY] ${elapsed()} - Active scene ready, proceeding`);
        } else {
          console.log(`[IPC:PLAY] ${elapsed()} - Waiting for track loading to complete...`);
          await loadState.promise;
          console.log(`[IPC:PLAY] ${elapsed()} - Track loading complete, proceeding`);
        }
      }
    }

    // ========================================================================
    // loop-a: legacy transport-based playback (Deck B is retired, D-674)
    // ========================================================================
    const engine = await getEngineForTransport();
    console.log(`[IPC:PLAY] ${elapsed()} - Engine connection acquired`);

    // ========================================================================
    // DECK MUTUAL EXCLUSIVITY - Delegated to PlaybackRuleEngine
    // ========================================================================
    // Rule 1: Deck exclusivity — both decks share ONE stereo output, so
    //         starting one deck stops the other
    // Rule 2: Within a deck, only active scene/transition tracks are unmuted
    //
    // The PlaybackRuleEngine.prepareForPlayback():
    //   1. Enforces deck mutual exclusivity (stops + bus-mutes the other deck;
    //      loop-b via performanceDeckStopAndReset)
    //   2. Mutes tracks from stopped decks
    //   3. Unmutes only active content tracks on the target deck
    // ========================================================================

    console.log(`[IPC:PLAY] ${elapsed()} - Enforcing deck mutual exclusivity via PlaybackRuleEngine`);

    // ========================================================================
    // CROSS-DECK EFFECTS BELONG TO THE RULE ENGINE:
    //
    // Both decks play on the same stereo output, so starting either deck
    // stops the other. That cross-deck behavior lives in
    // PlaybackRuleEngine.prepareForPlayback(), nowhere else.
    //
    // DO NOT add code here that makes loop-b affect loop-a or vice versa —
    // delegate every cross-deck side effect to ruleEngine.prepareForPlayback();
    // the authoritative contract lives in
    // src/main/services/playback-rule-engine.ts and its tests.
    // ========================================================================

    // Update active content if provided - this tells the rule engine which scene/transition
    // should have its tracks unmuted while others are muted
    if (contentId && contentType) {
      console.log(`[IPC:PLAY] ${elapsed()} - Setting active content: ${contentType}/${contentId}`);
      await ruleEngine.setActiveContent(deckId as DeckId, contentType, contentId);
    } else {
      console.log(`[IPC:PLAY] ${elapsed()} - No contentId/contentType provided, not updating active content`);
    }

    const prepResult = await ruleEngine.prepareForPlayback(deckId as DeckId);

    if (!prepResult.success) {
      console.error(`[IPC:PLAY] ${elapsed()} - prepareForPlayback failed: ${prepResult.error}`);
      abandonOperation();
      return { success: false, error: prepResult.error };
    }

    console.log(`[IPC:PLAY] ${elapsed()} - Mutual exclusivity enforced: stopped=${prepResult.stoppedDecks?.length ?? 0}, muted=${prepResult.mutedTracks?.length ?? 0}, unmuted=${prepResult.unmutedTracks?.length ?? 0}`);

    // Check if audio graph is ready for playback
    const graphCheckResult = await engine.transportIsGraphReady();
    const graphReady = graphCheckResult.ok && graphCheckResult.data?.graphReady;
    console.log(`[IPC:PLAY] ${elapsed()} - Graph ready check: ${graphReady}`);

    if (!graphReady) {
      console.log(`[IPC:PLAY] ${elapsed()} - Graph not ready, calling transportPrepare()...`);

      // Try to prepare the graph
      const prepareResult = await engine.transportPrepare();
      const prepareSuccess = prepareResult.ok && prepareResult.data?.graphReady;
      console.log(`[IPC:PLAY] ${elapsed()} - transportPrepare() result: graphReady=${prepareSuccess}`);

      if (!prepareSuccess) {
        console.error(`[IPC:PLAY] ${elapsed()} - FAILED: Could not prepare audio graph`);
        abandonOperation();
        return {
          success: false,
          error: 'Audio engine not ready. Please wait a moment and try again.',
          code: 'GRAPH_NOT_READY'
        };
      }
    }

    // ========================================================================
    // UNMUTE SCENE: deck:stop mutes the scene, so we must unmute it before play
    // ========================================================================
    if (deckId === 'loop-a') {
      const activeContent = ruleEngine.getActiveContent(deckId as DeckId);
      if (activeContent?.contentId) {
        // Resolve DB UUID → live engine id with stale-cache fallback. The
        // cached engine_item_id can be invalid after a reload (the legacy engine
        // reassigns numeric ids), so resolveLiveEngineId verifies against
        // the live scene list and falls back to engine.name = DB UUID.
        const tableName = 'loop_sections' as const;
        const engineSceneId = await resolveLiveEngineId(
          activeContent.contentId,
          tableName,
          engine.getSceneList()
        );
        if (engineSceneId) {
          // S-374: scene folders are created lazily — make sure this one carries its level before it sounds.
          try {
            const { getSceneLevelService } = await import('../services/scene-level-service');
            await getSceneLevelService().ensureApplied(activeContent.contentId);
          } catch (levelErr) {
            console.warn(`[IPC:PLAY] scene level for ${activeContent.contentId} not applied (non-fatal):`, levelErr);
          }
          console.log(`[IPC:PLAY] ${elapsed()} - Unmuting scene ${engineSceneId} (db: ${activeContent.contentId}) for playback`);
          const unmuteResult = await engine.setSceneMute(engineSceneId, false);
          if (!unmuteResult.ok) {
            console.warn(`[IPC:PLAY] Failed to unmute scene ${engineSceneId}: ${unmuteResult.error}`);
          }
        } else {
          console.warn(`[IPC:PLAY] ${elapsed()} - Could not resolve live engine id for ${activeContent.contentId}`);
        }
      }

      // ALT-TRACK ROTATION: must run AFTER prepareForPlayback + the scene
      // unmute above — both unmute every active-scene track, which would
      // otherwise leave all members of an alternatives group audible at
      // once. Re-applies the current rotation without advancing it (pressing
      // play twice must not skip a member); each loop cycle's advance rides
      // the engine's deckBoundary push instead.
      if (activeContent?.contentId && contentType === 'scene') {
        try {
          const { projectBindingService } = await import('../../music-engine/services/project-binding-service');
          const projectId = projectBindingService.getCurrentProject()?.id;
          if (projectId) {
            const { getAltTrackPlaybackService } = await import('../services/alt-track-playback-service');
            await getAltTrackPlaybackService().enforceForScene(projectId, activeContent.contentId);
          }
        } catch (altError: unknown) {
          console.warn(`[IPC:PLAY] ${elapsed()} - alt-track enforce threw (continuing):`, altError);
        }
      }
    }

    // Start the deck's internal clock
    console.log(`[IPC:PLAY] ${elapsed()} - Calling deckPlay()...`);
    const result = await engine.deckPlay(deckId);
    if (!result.ok) {
      console.error(`[IPC:PLAY] ${elapsed()} - FAILED: deckPlay() error: ${result.error}`);
      abandonOperation();
      return calmStartRefusal(result) ?? { success: false, error: result.error };
    }
    console.log(`[IPC:PLAY] ${elapsed()} - deckPlay() success`);

    // Per-scene bar length: BEFORE syncing the transport loop range, make
    // sure the deck's loopBars matches the scene's length_bars. The
    // deck-assignment load path already syncs at clone time, but this
    // catches the case where (a) the scene was loaded to the deck via a
    // different path, or (b) the user changed scene.bars while the scene
    // was already on the deck. Without this, a 2-bar scene plays 2 bars +
    // 2 bars of silence + repeats because deck.loopBars stayed at 4.
    // The scene's length and meter were the retired music DB's (D-672), whose read threw into "continuing": no per-scene
    // loopBars sync. A core project plays on the core's deck wire above.
    const playSceneTimeSignature: string | undefined = undefined;

    // Sync transport loop range to match the deck's BPM and bar count.
    // The C++ engine initialises the transport loop to 0-8s (4 bars at 120 BPM)
    // but never updates it when BPM changes, causing clips to be outside the
    // loop region at non-120 BPM tempos. Routed through the loop-window
    // chokepoint so an active sub-loop (loop markers) is applied — and the
    // playhead snapped inside it — before transportPlay(); meter-aware via
    // the scene's time_signature (was a latent 4/4-only bug here).
    console.log(`[IPC:PLAY] ${elapsed()} - Syncing transport loop window`);
    await applyTransportLoopWindow(
      engine,
      deckId,
      {
        sceneId: contentType === 'scene' && contentId ? contentId : null,
        timeSignature: playSceneTimeSignature,
      },
      { ensurePositionInside: true }
    );

    // Also start the legacy Engine transport to actually produce audio
    console.log(`[IPC:PLAY] ${elapsed()} - Calling transportPlay()...`);
    const transportResult = await engine.transportPlay();
    const transportRefusal = transportResult.ok ? null : calmStartRefusal(transportResult);
    if (transportRefusal) {
      // S-333: deck.play already started THIS deck (the engine reported it playing), but the transport was refused:
      // undo it the way Stop does (stopDeck: its clock, its scene muted, the transport when nothing plays — stops
      // are never refused), mark it stopped, end the operation. The button never sticks on "playing" with no
      // sound, and there is no 15 s wait for audio that cannot start. Same deck only: no cross-deck effect.
      console.warn(`[IPC:PLAY] ${elapsed()} - transportPlay() refused (${transportResult.errorCode}) — stopping ${deckId}`);
      const undone = await stopDeck(deckId, 'system');
      if (!undone.success) console.warn(`[IPC:PLAY] ${elapsed()} - stopping ${deckId} after the refused transport failed: ${undone.error}`);
      ruleEngine.syncPlayingState(deckId as DeckId, false);
      abandonOperation();
      return transportRefusal;
    }
    if (!transportResult.ok) {
      console.warn(`[IPC:PLAY] ${elapsed()} - transportPlay() warning: ${transportResult.error}`);
    } else {
      console.log(`[IPC:PLAY] ${elapsed()} - transportPlay() success`);
    }

    // R8.5 / Phase 3 #5 — engine handshake replacing the legacy 50ms sleep.
    //
    // The C++ engine may re-mute all scenes during transportPlay() as part
    // of its internal solo-state re-evaluation. Previously this code slept
    // for an unconditional 50ms before re-activating + unmuting, hoping
    // the engine had finished by then.
    //
    // The replacement: synchronize on an actual engine round-trip
    // (getSceneList) instead of wall-clock. JSON-RPC processes commands
    // sequentially, so the response only arrives once the engine has
    // drained whatever it queued from transportPlay. This is strictly
    // deterministic — the wait is tied to the engine's actual completion
    // rather than a guess. In practice the round-trip takes <5ms, so it
    // is also faster than the old sleep on the happy path.
    //
    // We also use the fetched scene list to verify the engine actually
    // re-muted (the precondition of the workaround). If the scene is
    // already unmuted, we skip the redundant activateScene/setSceneMute.
    if (deckId === 'loop-a') {
      const activeContent = ruleEngine.getActiveContent(deckId as DeckId);
      if (activeContent?.contentId) {
        const tableName = 'loop_sections' as const;
        // Same cache-first / name-fallback resolution as the pre-play
        // unmute. The scene-list round-trip also acts as our post-transport
        // sync barrier (engine processes commands sequentially).
        const sceneListResult = await engine.getSceneList();
        const list = sceneListResult.ok && Array.isArray(sceneListResult.data)
          ? (sceneListResult.data as Array<{ id: string; name: string; muted: boolean }>)
          : [];
        const reactivateEngineId = await resolveLiveEngineId(
          activeContent.contentId,
          tableName,
          Promise.resolve({ ok: true, data: list })
        );
        if (reactivateEngineId) {
          const observed = list.find((s) => s.id === reactivateEngineId);
          const wasReMuted = observed?.muted === true;
          console.log(
            `[IPC:PLAY] ${elapsed()} - Post-transport scene state for ${reactivateEngineId}: ` +
            `${observed ? `muted=${observed.muted}` : 'not in scene list'}`
          );

          if (wasReMuted) {
            console.log(`[IPC:PLAY] ${elapsed()} - Re-activating scene ${reactivateEngineId} (engine re-muted as expected)`);
            await engine.activateScene(reactivateEngineId);
            await engine.setSceneMute(reactivateEngineId, false);
            console.log(`[IPC:PLAY] ${elapsed()} - Scene ${reactivateEngineId} re-activated and unmuted`);
          } else if (observed) {
            // Engine did NOT re-mute — the workaround would have unmuted
            // an already-unmuted scene (no-op). Skipping saves one RPC.
            console.log(`[IPC:PLAY] ${elapsed()} - Scene ${reactivateEngineId} already unmuted; skipping re-activate workaround`);
          } else {
            // Defensive: if the scene isn't in the list (rare race), fall
            // back to the original re-activate-and-unmute behavior.
            console.log(`[IPC:PLAY] ${elapsed()} - Scene ${reactivateEngineId} not in list; defensively re-activating`);
            await engine.activateScene(reactivateEngineId);
            await engine.setSceneMute(reactivateEngineId, false);
          }
        }
      }
    }

    // Poll for actual playback: both isPlaying AND position advancing
    const maxWaitMs = 15000; // 15 second timeout
    const pollIntervalMs = 100;
    let lastPosition = -1;
    let positionAdvancedAt = 0;
    let isPlayingTrueAt = 0;

    console.log(`[IPC:PLAY] ${elapsed()} - Polling for playback confirmation...`);

    while (Date.now() - playStartTime < maxWaitMs) {
      // S-264 (S-256 §4a): the arrangement took the output (D-039) — this deck won't play; say so now
      // instead of polling isPlaying=false for 15 s.
      if (arrangementTookOver()) {
        console.warn(`[IPC:PLAY] ${elapsed()} - the arrangement took the output while ${deckId} was starting`);
        ruleEngine.syncPlayingState(deckId as DeckId, false);
        abandonOperation();
        return { success: false, error: 'The arrangement started playing, so this deck did not start.', code: 'ARRANGEMENT_TOOK_OUTPUT' };
      }
      const stateResult = await engine.transportGetState();

      if (stateResult.ok && stateResult.data) {
        const { isPlaying, position } = stateResult.data;

        // Track when isPlaying first becomes true
        if (isPlaying && isPlayingTrueAt === 0) {
          isPlayingTrueAt = Date.now() - playStartTime;
          console.log(`[IPC:PLAY] ${elapsed()} - isPlaying became TRUE`);
        }

        // Check if position is advancing (indicates actual audio output)
        if (lastPosition >= 0 && position > lastPosition && positionAdvancedAt === 0) {
          positionAdvancedAt = Date.now() - playStartTime;
          console.log(`[IPC:PLAY] ${elapsed()} - Position ADVANCING: ${lastPosition.toFixed(3)}s -> ${position.toFixed(3)}s`);
        }
        lastPosition = position;

        // Log state periodically (every ~500ms)
        const elapsedMs = Date.now() - playStartTime;
        if (elapsedMs % 500 < pollIntervalMs + 10) {
          console.log(`[IPC:PLAY] ${elapsed()} - Poll: isPlaying=${isPlaying}, pos=${position.toFixed(3)}s`);
        }

        // Helper: emit user-provenance deck:play after the success
        // confirmation paths below — keeps the body of each branch tight.
        const emitDeckPlay = (): void => {
          void runUserIntent('deck:play', { deckId, ...(contentType === 'scene' ? { sceneId: contentId } : {}), }, () => {
            DomainEventBus.getInstance().emit(
              makeDomainEvent(
                'deck:play',
                {
                  deckId,
                  ...(contentType === 'scene' ? { sceneId: contentId } : {}),
                },
                userEventOptions()
              )
            );
          });
        };

        // Success: playing AND position has advanced (audio is really flowing)
        if (isPlaying && positionAdvancedAt > 0) {
          console.log(`[IPC:PLAY] ${elapsed()} - SUCCESS! Audio confirmed playing`);
          console.log(`[IPC:PLAY] Summary: isPlaying at T+${isPlayingTrueAt}ms, position advancing at T+${positionAdvancedAt}ms, total ${Date.now() - playStartTime}ms`);
          // S-165: playing only while this Play is still the deck's live operation — a Stop that
          // landed while it confirmed (an agent's Play + the UI's Stop) left the deck idle.
          if (!confirmDeckPlaying(deckId as DeckId, { opManager, ruleEngine })) {
            console.warn(`[IPC:PLAY] ${elapsed()} - stopped while confirming — ${deckId} not marked playing`);
            return { success: false, error: 'Playback was stopped while it was starting', code: 'STOPPED_WHILE_STARTING' };
          }
          try {
            const { logMetricsEvent } = await import('../services/metrics-logger');
            logMetricsEvent('deck:play', { deckId, contentId, contentType, durationMs: Date.now() - playStartTime });
          } catch { /* metrics logging is best-effort */ }
          emitDeckPlay();
          return { success: true };
        }

        // Fallback: accept if isPlaying is true for >2s even without position advancing
        // (handles case where position updates are slow/infrequent)
        if (isPlaying && isPlayingTrueAt > 0 && (elapsedMs - isPlayingTrueAt) > 2000) {
          console.log(`[IPC:PLAY] ${elapsed()} - SUCCESS (fallback): isPlaying=true for >2s`);
          console.log(`[IPC:PLAY] Summary: isPlaying at T+${isPlayingTrueAt}ms, position not advancing, total ${elapsedMs}ms`);
          // S-165: playing only while this Play is still the deck's live operation — a Stop that
          // landed while it confirmed (an agent's Play + the UI's Stop) left the deck idle.
          if (!confirmDeckPlaying(deckId as DeckId, { opManager, ruleEngine })) {
            console.warn(`[IPC:PLAY] ${elapsed()} - stopped while confirming — ${deckId} not marked playing`);
            return { success: false, error: 'Playback was stopped while it was starting', code: 'STOPPED_WHILE_STARTING' };
          }
          try {
            const { logMetricsEvent } = await import('../services/metrics-logger');
            logMetricsEvent('deck:play', { deckId, contentId, contentType, durationMs: Date.now() - playStartTime, fallback: true });
          } catch { /* metrics logging is best-effort */ }
          emitDeckPlay();
          return { success: true };
        }
      }

      await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
    }

    // Timeout - reset DeckOperationManager state
    console.error(`[IPC:PLAY] ${elapsed()} - TIMEOUT after ${maxWaitMs}ms`);
    console.error(`[IPC:PLAY] Final state: isPlayingAt=${isPlayingTrueAt}ms, positionAdvancedAt=${positionAdvancedAt}ms`);
    ruleEngine.syncPlayingState(deckId as DeckId, false);
    abandonOperation();
    return {
      success: false,
      error: 'Playback timed out. The audio engine may need more time to initialize.',
      code: 'PLAYBACK_TIMEOUT'
    };
  } catch (error) {
    // Reset DeckOperationManager state on error
    console.error(`[IPC:PLAY] ${elapsed()} - ERROR: ${error instanceof Error ? error.message : String(error)}`);
    ruleEngine.syncPlayingState(deckId as DeckId, false);
    abandonOperation();
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * Deck control IPC handlers (deck:*): list/getState, play (the big cross-deck-
 * aware handler), setActiveScene, stop/stopAll, loop-bars/phase/BPM/globalBPM,
 * bpm-lock status, addTrack, output-device, mute/unmute. Routes
 * through PlaybackRuleEngine and the shared engine accessor. Extracted verbatim
 * from ipc.ts (god-file split W8); relative import paths bumped one level.
 */
export function registerDeckHandlers(): void {
  // ==========================================
  // Deck Operations (Multi-Deck Support)
  // ==========================================

  /**
   * List all decks with their current state
   */
  ipcMain.handle('deck:list', async () => {
    try {
      console.log('[IPC] deck:list called');
      const engine = await getEngineForTransport();
      const result = await engine.deckList();

      if (!result.ok) {
        console.error('[IPC] deck:list error:', result.error);
        return { success: false, error: result.error };
      }

      console.log('[IPC] deck:list result:', JSON.stringify(result.data));
      return { success: true, data: result.data };
    } catch (error) {
      console.error('[IPC] deck:list error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });

  /**
   * Get state of a specific deck
   */
  ipcMain.handle('deck:getState', async (_, { deckId }: { deckId: string }) => {
    try {
      console.log('[IPC] deck:getState called - deckId:', deckId);
      const engine = await getEngineForTransport();
      const result = await engine.deckGetState(deckId);

      if (!result.ok) {
        console.error('[IPC] deck:getState error:', result.error);
        return { success: false, error: result.error };
      }

      return { success: true, data: result.data };
    } catch (error) {
      console.error('[IPC] deck:getState error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });

  /**
   * Start playback on a deck
   * Waits for actual audio playback to start before returning success
   *
   * TIMING LOG FORMAT: [IPC:PLAY] T+XXXms - event description
   * Use these logs to diagnose playback delay issues
   */
  ipcMain.handle('deck:play', userIntentHandler('deck:play', (_, req: DeckPlayRequest): Promise<DeckPlayReply> => runDeckPlay(req)));

  /**
   * Set the active scene/transition for a deck
   * This updates the PlaybackRuleEngine's active content and applies track muting
   * if the deck is currently playing.
   *
   * IMPORTANT: Call this when switching scenes in the UI to ensure only the
   * active scene's tracks play.
   */
  ipcMain.handle('deck:setActiveScene', userIntentHandler('deck:setActiveScene', async (_, { deckId, contentId, contentType, playbackOwner }: { deckId: string; contentId: string; contentType: 'scene'; playbackOwner?: number }) => {
    try {
      console.log(`[IPC] deck:setActiveScene called - deckId: ${deckId}, contentType: ${contentType}, contentId: ${contentId}`);
      // Trial 1 r3: a core project's deck scene is the core's session (core-deck-play.ts), never the music DB.
      if (isCoreProjectOpen()) {
        const { coreDeckSetActiveScene } = await import('../services/core-deck-play');
        return await coreDeckSetActiveScene({ deckId, contentId, playbackOwner });
      }
      if (playbackOwner !== undefined) return { success: false, code: 'DECK_REQUEST_SUPERSEDED', error: 'Project changed' };

      const ruleEngine = getPlaybackRuleEngine();
      const wasDeckPlaying = ruleEngine.isDeckCurrentlyPlaying(deckId as DeckId);

      await ruleEngine.setActiveContent(deckId as DeckId, contentType, contentId);

      if (wasDeckPlaying) {
        console.log(`[IPC] deck:setActiveScene - scene activated during playback, track loading should be deferred`);
      }

      // Per-scene bar length: a live scene-switch bypasses both deck:play and
      // the deck-assignment load path, which are the other code paths that
      // sync deck.loopBars from scene.length_bars. Without this, switching
      // from a 4-bar to a 2-bar scene mid-playback leaves the deck looping
      // at 4 bars (2 bars of audio + 2 bars of silence), and switching from
      // 2-bar to 4-bar cuts the new scene off at 2 bars. Transitions are
      // fixed at 4 bars per the v1 transition rules — only sync for scenes.
      // The scene's length was the retired music DB's (D-672), whose read threw into "continuing": no per-scene loopBars
      // sync. A core project's deck scene is the core's session above.

      console.log(`[IPC] deck:setActiveScene complete - active content updated for ${deckId}`);
      return { success: true, deferTrackLoading: wasDeckPlaying };
    } catch (error) {
      console.error('[IPC] deck:setActiveScene error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }));

  /**
   * Stop playback on a deck
   */
  ipcMain.handle('deck:stop', userIntentHandler('deck:stop', (_, { deckId }: { deckId: string }): Promise<DeckStopResult> => {
    console.log('[IPC] deck:stop called - deckId:', deckId);
    // S-192: the one stop, shared with the deck_stop tool (tool = button).
    return stopDeck(deckId, userProvenance());
  }));

  /**
   * Stop all decks
   */
  ipcMain.handle('deck:stopAll', userIntentHandler('deck:stopAll', (): Promise<DeckStopResult> => {
    console.log('[IPC] deck:stopAll called');
    // S-192: the one stop-all, shared with the deck_stop_all tool (tool = button).
    return stopAllDecks(userProvenance());
  }));

  /**
   * Set loop length in bars for a deck
   */
  ipcMain.handle('deck:setLoopBars', userIntentHandler('deck:setLoopBars', async (_, { deckId, bars }: { deckId: string; bars: number }) => {
    try {
      console.log('[IPC] deck:setLoopBars called - deckId:', deckId, 'bars:', bars);
      // S-578 (mgmt review): on a core project the loop is the scene's length; the core's deck.setLoopBars would write
      // it past scene_set_bars' checks (an undo step per call, chords cleared). Its own length is a no-op; another goes
      // through the scene-length path with its refusals (core-deck-play.ts).
      if (isCoreProjectOpen()) {
        const { coreDeckSetLoopBars } = await import('../services/core-deck-play');
        const r = await coreDeckSetLoopBars({ deckId, bars });
        return r.success ? { success: true } : { success: false, error: r.error, ...(r.reason ? { reason: r.reason } : {}) };
      }
      const engine = await getEngineForTransport();
      const result = await engine.deckSetLoopBars(deckId, bars);

      if (!result.ok) {
        console.error('[IPC] deck:setLoopBars error:', result.error);
        return { success: false, error: result.error };
      }

      // Sync transport loop range to the new bar count — via the loop-window
      // chokepoint so an active sub-loop (loop markers) on the deck's active
      // scene survives the resize, with the scene's meter when known.
      try {
        let sceneId: string | null = null;
        const timeSignature: string | undefined = undefined;
        const ruleEngine = getPlaybackRuleEngine();
        const active = ruleEngine.getActiveContent(deckId as DeckId);
        if (active?.type === 'scene' && active.contentId) {
          sceneId = active.contentId;
          // The scene's meter was the retired music DB's (D-672): thrown here, as its read did, into the warning below.
          throw new LegacyDatabaseRetiredError(`deck:setLoopBars: meter of ${sceneId}`);
        }
        await applyTransportLoopWindow(engine, deckId, { sceneId, sceneBars: bars, timeSignature });
      } catch (loopRangeError) {
        console.warn('[IPC] Failed to sync transport loop range after bar change:', loopRangeError);
      }

      return { success: true };
    } catch (error) {
      console.error('[IPC] deck:setLoopBars error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }));

  /** S-921 (D-726): loop-a's playing scene and its queued scene (services/scene-queue-state.ts). */
  ipcMain.handle('deck:getSceneQueue', async () => {
    const { getSceneQueueSnapshot } = await import('../services/scene-queue-state');
    return getSceneQueueSnapshot();
  });

  /**
   * Get current phase within deck's loop
   */
  ipcMain.handle('deck:getPhase', async (_, { deckId }: { deckId: string }) => {
    try {
      const engine = await getEngineForTransport();
      const result = await engine.deckGetPhase(deckId);

      if (!result.ok) {
        return { success: false, error: result.error };
      }

      return { success: true, data: result.data };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });

  /**
   * Set BPM for a specific deck
   */
  ipcMain.handle('deck:setBPM', userIntentHandler('deck:setBPM', async (_, { deckId, bpm }: { deckId: string; bpm: number }) => {
    try {
      console.log('[IPC] deck:setBPM called - deckId:', deckId, 'bpm:', bpm);
      // S-600: on a core project a deck's BPM is the project tempo: its own tempo is a no-op, another one is the tempo
      // control's change (the BPM lock, then one project.setTempo; core-deck-play.ts).
      if (isCoreProjectOpen()) {
        const { coreDeckSetBPM } = await import('../services/core-deck-play');
        const r = await coreDeckSetBPM({ deckId, bpm: Number(bpm) });
        if (!r.success) return { success: false, error: r.error, ...(r.bpmLocked ? { bpmLocked: true } : {}) };
        if (!r.unchanged) DomainEventBus.getInstance().emit(makeDomainEvent('bpm:changed', { bpm: Number(bpm) }, userEventOptions()));
        return { success: true };
      }
      const engine = await getEngineForTransport();
      const result = await engine.deckSetBPM(deckId, bpm);

      if (!result.ok) {
        console.error('[IPC] deck:setBPM error:', result.error);
        return { success: false, error: result.error };
      }

      DomainEventBus.getInstance().emit(
        makeDomainEvent('bpm:changed', { bpm }, userEventOptions())
      );
      return { success: true };
    } catch (error) {
      console.error('[IPC] deck:setBPM error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }));

  /**
   * Set global BPM (all decks)
   * BPM is locked when scenes/transitions exist to maintain audio consistency
   */
  ipcMain.handle('deck:setGlobalBPM', userIntentHandler('deck:setGlobalBPM', async (_, { bpm, projectId, revision, undoStep }: { bpm: number; projectId?: string; revision?: string; undoStep?: string }) => {
    try {
      console.log('[IPC] deck:setGlobalBPM called - bpm:', bpm);
      // Trial 1 r4: on a core project the decks follow the project tempo: one `project.setTempo`.
      if (isCoreProjectOpen()) {
        const { runInPageUndoStep } = await import('../services/core-write-context');
        return await runInPageUndoStep(undoStep, () => dispatchCoreTempo(bpm, projectId, revision));
      }

      // The legacy BPM lock counted the bound project's rows in the retired music DB (D-672): with no project bound in
      // the binding service it never applied. A core project's lock is the core branch above.

      const engine = await getEngineForTransport();
      const result = await engine.deckSetGlobalBPM(bpm);

      if (!result.ok) {
        console.error('[IPC] deck:setGlobalBPM error:', result.error);
        return { success: false, error: result.error };
      }

      // Sync transport loop range to the new BPM so clips stay in the loop region.
      // The C++ engine does NOT update the transport loop range when BPM changes.
      // Size it from the ACTIVE SCENE's length_bars (authoritative) rather than
      // the deck's loopBars, which can be stale when a scene's bar count changed
      // without a deck re-activation — sizing a 16-bar scene to a 4-bar loop
      // after a BPM change was a real bug.
      try {
        const deckState = await engine.deckGetState('loop-a');
        if (deckState.ok && deckState.data) {
          const loopBars = deckState.data.state.loopBars;
          let activeSceneId: string | null = null;
          const activeSceneTimeSignature: string | undefined = undefined;

          try {
            const ruleEngine = getPlaybackRuleEngine();
            const active = ruleEngine.getActiveContent('loop-a' as DeckId);
            if (active?.type === 'scene' && active.contentId) {
              activeSceneId = active.contentId;
              // The scene's length and meter were the retired music DB's (D-672): thrown here, as its read did, into the
              // warning below (deck.loopBars stands).
              throw new LegacyDatabaseRetiredError(`deck:setGlobalBPM: bars of ${activeSceneId}`);
            }
          } catch (sceneBarsErr) {
            console.warn('[IPC] setGlobalBPM: could not read active scene bars; using deck.loopBars:', sceneBarsErr);
          }

          // Via the loop-window chokepoint: a BPM tweak mid-sub-loop must
          // resize the WINDOW, not silently reset to the full scene (that
          // clobber was the #1 hazard of the loop-marker design).
          console.log(`[IPC] Syncing transport loop window after BPM change (${loopBars} bars @ ${bpm} BPM)`);
          await applyTransportLoopWindow(engine, 'loop-a', {
            sceneId: activeSceneId,
            sceneBars: loopBars,
            timeSignature: activeSceneTimeSignature,
            bpm,
          });
        }
      } catch (loopRangeError) {
        console.warn('[IPC] Failed to sync transport loop range after BPM change:', loopRangeError);
      }

      // CRITICAL: Save the project after setting global BPM
      // This ensures the tempo change is persisted to the .sas file
      // Without this save, the tempo would only exist in engine memory and revert on reload
      // Debounced auto-save — BPM changes can fire rapidly when the user
      // drags a tempo slider, so coalesce them into one save like the
      // other auto-save callsites. (Save still happens, just after the
      // debounce window — the BPM is already applied to the engine.)
      console.log(`[IPC] Scheduling project save after global BPM change to ${bpm}`);
      scheduleProjectSave(engine);

      DomainEventBus.getInstance().emit(
        makeDomainEvent('bpm:changed', { bpm }, userEventOptions())
      );
      return { success: true };
    } catch (error) {
      console.error('[IPC] deck:setGlobalBPM error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }));

  /**
   * Get BPM lock status for the current project
   * Returns whether BPM is locked and related info
   */
  ipcMain.handle('deck:getBpmLockStatus', async () => {
    try {
      // Trial 1 r4: a core project's lock is counted on its document (the legacy rule), never "no project bound".
      if (isCoreProjectOpen()) {
        const { coreBpmLockStatus } = await import('../services/core-scene-ipc');
        const lockStatus = coreBpmLockStatus();
        return lockStatus ? { success: true, lockStatus } : { success: false, error: 'The project document is not loaded yet.', lockStatus: null };
      }
      // The legacy lock counted the bound project's rows in the retired music DB (D-672): the binding service binds no
      // project, so this answered "No project bound" (a core project's lock is the branch above).
      return {
        success: false,
        error: 'No project bound',
        lockStatus: null,
      };
    } catch (error) {
      console.error('[IPC] deck:getBpmLockStatus error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        lockStatus: null,
      };
    }
  });

  /**
   * Add a track to a deck
   */
  ipcMain.handle('deck:addTrack', async (_, { trackId, deckId }: { trackId: string; deckId: string }) => {
    try {
      console.log('[IPC] deck:addTrack called - trackId:', trackId, 'deckId:', deckId);
      const engine = await getEngineForTransport();
      const result = await engine.deckAddTrack(trackId, deckId);

      if (!result.ok) {
        console.error('[IPC] deck:addTrack error:', result.error);
        return { success: false, error: result.error };
      }

      return { success: true };
    } catch (error) {
      console.error('[IPC] deck:addTrack error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });

  /**
   * Set output device for a deck
   */
  ipcMain.handle('deck:setOutputDevice', userIntentHandler('deck:setOutputDevice', async (_, { deckId, deviceId }: { deckId: string; deviceId: string }) => {
    try {
      // J17 (S-871): on a core project loop-a's output is the one output pair (audio_set_output_device's core body)
      if (isCoreProjectOpen()) {
        const { coreIpcDeckOutput } = await import('../services/core-ipc-tool-fork');
        return await coreIpcDeckOutput(deckId, deviceId, userExecuteOptions());
      }
      console.log('[IPC] deck:setOutputDevice called - deckId:', deckId, 'deviceId:', deviceId);
      const engine = await getEngineForTransport();
      const result = await engine.deckSetOutputDevice(deckId, deviceId);

      if (!result.ok) {
        console.error('[IPC] deck:setOutputDevice error:', result.error);
        return { success: false, error: result.error };
      }

      return { success: true };
    } catch (error) {
      console.error('[IPC] deck:setOutputDevice error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }));

  /**
   * Mute a deck
   */
  ipcMain.handle('deck:mute', userIntentHandler('deck:mute', async (_, { deckId }: { deckId: string }) => {
    try {
      console.log('[IPC] deck:mute called - deckId:', deckId);
      const engine = await getEngineForTransport();
      const result = await engine.deckMute(deckId);

      if (!result.ok) {
        console.error('[IPC] deck:mute error:', result.error);
        return { success: false, error: result.error };
      }

      return { success: true };
    } catch (error) {
      console.error('[IPC] deck:mute error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }));

  /**
   * Unmute a deck
   */
  ipcMain.handle('deck:unmute', userIntentHandler('deck:unmute', async (_, { deckId }: { deckId: string }) => {
    try {
      console.log('[IPC] deck:unmute called - deckId:', deckId);
      const engine = await getEngineForTransport();
      const result = await engine.deckUnmute(deckId);

      if (!result.ok) {
        console.error('[IPC] deck:unmute error:', result.error);
        return { success: false, error: result.error };
      }

      return { success: true };
    } catch (error) {
      console.error('[IPC] deck:unmute error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }));
}
