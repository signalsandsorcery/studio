/**
 * The arrangement editor's state + actions (S-061), over
 * `window.electronAPI.arrangement`. Event-driven — no status polling: the
 * view loads once per project, then doc / mode / stems / build / transport
 * changes arrive as push events, and the engine's level stream moves the
 * playhead (a store, never a React render per frame) and the gutter meters
 * (throttled; a store too since S-331, so a tick renders nothing).
 *
 * S-372 (D-164): the load survives the BIND WINDOW. After a restart or a switch the window knows the
 * project about a second before main has bound it; a view asked for then failed ("No project is
 * bound") and, loaded once per project, the pane stayed "unavailable". Now the view is asked for the
 * project the window shows (main refuses another one), a failed load is retried with a bounded
 * backoff (still "Loading…"), the engine's project-loaded event reloads it, and only after the
 * retries does the pane say it is unavailable — with a Retry. A view of another project is never
 * shown, and nothing is written while there is no view.
 */
import type { Op } from '@signalsandsorcery/arranger-contract';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type {
  ArrangementDocChangedEvent,
  ArrangementEditResult,
  ArrangementEngineStateEvent,
  ArrangementIpcReply,
  ArrangementLevelsEvent,
  ArrangementModeChangedEvent,
  ArrangementPlaybackEventPayload,
  ArrangementPrepProgressEvent,
  ArrangementStemsStatusEvent,
  ArrangementViewState,
  ViewStemStatus,
} from '../../../shared/types/arrangement-editor.types';
import { busyIndicator, foldPrepEvent, type BusyIndicator, type PrepProgress } from './arrangement-busy';
import { createPlayheadStore, type ArrangementPlayheadStore } from './playhead-store';
import { createLevelsStore, type ArrangementLevelsStore } from './levels-store';
import { setArrangementPlaying } from '../../services/compose-activity';
import { plainError } from '../../../shared/plain-error';

/** Meter floor (dBFS) mapped to 0 on the gutter bars. */
const METER_FLOOR_DB = -60;
/** The gutter meters refresh at most this often. */
const LEVELS_THROTTLE_MS = 90;
/** S-372: a failed view is asked for again after these delays (≈ 7.75 s in all), then the pane says so. */
export const VIEW_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000, 4000];

export interface ArrangementEditor {
  view: ArrangementViewState | null;
  loading: boolean;
  /** S-372: the view could not be loaded after its retries (the pane offers `retry`). */
  unavailable: boolean;
  /** S-372: load the view again from scratch (the "unavailable" state's Retry). */
  retry(): void;
  error: string | null;
  clearError(): void;
  /** An edit has been on its way for a while (a busy disk): the page says that it is being saved. */
  saving: boolean;
  /** A plain-language notice (e.g. a loop cleared by a rebuild). */
  notice: string | null;
  /** S-210: the undo label the notice's Undo reverts (the switch-over's batch), shown while it's on top. */
  noticeUndoLabel: string | null;
  clearNotice(): void;
  /** S-192: a Play waits for the arrangement's audio prep (starts by itself; stop() cancels it). */
  playPending: boolean;
  /** The song ended by itself a moment ago: a press on Stop that comes just late still means Stop, not Play. */
  justEnded(): boolean;
  playhead: ArrangementPlayheadStore;
  /** S-331: the gutter meters, per layer (track id) 0..1 — a store the timeline reads in a frame (no render per tick). */
  levelsStore: ArrangementLevelsStore;
  /** S-115: what the arranger is busy with ("Preparing 3/12…"), or null — a calm indicator, never an error. */
  busy: BusyIndicator | null;
  applyOps(ops: Op[], label: string): Promise<void>;
  undo(): Promise<void>;
  /** "Undo these N": revert the batch another device made (the latest, or `seq`). For sync to use later: until then no batch comes from another device, and no control offers it. */
  undoRemote(seq?: number): Promise<void>;
  redo(): Promise<void>;
  enterMode(): Promise<void>;
  leaveMode(): Promise<void>;
  play(): Promise<void>;
  stop(returnToStart?: boolean): Promise<void>;
  seekBeat(beat: number): Promise<void>;
  setLoop(instanceId: string | null): Promise<void>;
  /** S-178: the ruler loop (beats) — stored per arrangement, applied live. */
  setLoopRange(loop: { startBeat: number; endBeat: number; enabled: boolean }): Promise<void>;
  acknowledgeNewLayer(trackId: string): Promise<void>;
  renderStale(): Promise<void>;
  reload(): Promise<void>;
}

export function dbToLevel(db: number | undefined): number {
  if (typeof db !== 'number' || !Number.isFinite(db)) return 0;
  return Math.max(0, Math.min(1, (db - METER_FLOOR_DB) / -METER_FLOOR_DB));
}

/** Engine levels (by trackKey `${sceneId}|${trackId}`) → per track id 0..1. */
export function levelsByTrack(event: ArrangementLevelsEvent): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [trackKey, meter] of Object.entries(event.tracks ?? {})) {
    const trackId = trackKey.slice(trackKey.indexOf('|') + 1);
    out[trackId] = dbToLevel(Math.max(meter.leftDb ?? meter.peakDb, meter.rightDb ?? meter.peakDb));
  }
  return out;
}

function stemMap(event: ArrangementStemsStatusEvent): Record<string, ViewStemStatus> {
  const out: Record<string, ViewStemStatus> = {};
  for (const layer of event.layers) out[layer.trackId] = layer.state === 'failed' ? 'stale' : layer.state;
  return out;
}

/**
 * A partial change to the view, applied to the view as it stands when React applies it. Two pushes (or a push and a
 * reply) landing before the next render each keep the other's change; spreading the last RENDERED view dropped the
 * earlier one (a stems-status push followed by the playing event left the old stems, and the lanes never re-asked
 * their waveforms).
 */
function patchView(f: (cur: ArrangementViewState) => ArrangementViewState): (cur: ArrangementViewState | null) => ArrangementViewState | null {
  return (cur: ArrangementViewState | null): ArrangementViewState | null => (cur ? f(cur) : cur);
}

/** How long after the song's own end a press still counts as the Stop it was meant to be. */
const LATE_STOP_MS = 250;
/** How long an edit may be on its way before the page says that it is being saved. */
export const SAVING_AFTER_MS = 2_000;

export function useArrangementEditor(boundProjectId: string | null): ArrangementEditor {
  const api = typeof window !== 'undefined' ? window.electronAPI?.arrangement : undefined;
  const [view, setView] = useState<ArrangementViewState | null>(null);
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  /** S-372: the project the window shows (a load asks for it; a reply for another is dropped). */
  const projectRef = useRef<string | null>(boundProjectId);
  projectRef.current = boundProjectId;
  /** S-372: bumped by every new load sequence (a project change, a reload, unmount): older replies and timers drop. */
  const loadGen = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** S-168: the playback error currently shown (cleared when a later patch / build lands). */
  const playbackErrorRef = useRef<string | null>(null);
  const levelsStore = useMemo((): ArrangementLevelsStore => createLevelsStore(), []);
  const [notice, setNotice] = useState<string | null>(null);
  const [noticeUndoLabel, setNoticeUndoLabel] = useState<string | null>(null);
  /** S-176: the queued Play's notice while it waits (cleared when playback starts or is cancelled). */
  const pendingNoticeRef = useRef<string | null>(null);
  const [playPending, setPlayPending] = useState(false);
  /** When the song last ended by itself (never a Stop, whoever asked for it), in `performance.now()` time. */
  const endedAtRef = useRef(-Infinity);
  const [prep, setPrep] = useState<PrepProgress | null>(null);
  const [starting, setStarting] = useState(false);
  // S-217 (D-092): the playhead resyncs to the engine's real position (one read at a time).
  /** Where this page itself sent the engine: the line is there already, and the engine's word for it is dropped. */
  const ownMovesRef = useRef<number[]>([]);
  const playhead = useMemo(
    () =>
      createPlayheadStore(120, undefined, async () => {
        const reply = await api?.getPosition?.();
        return reply && reply.ok ? reply.data : null;
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the bridge never changes; one store per editor
    []
  );
  const viewRef = useRef<ArrangementViewState | null>(null);
  viewRef.current = view;
  const levelsAt = useRef(0);

  useEffect(() => () => playhead.dispose(), [playhead]);

  // S-222 (D-094): while the arrangement owns playback, Compose is gated silent — its panel meters rest.
  const arrangementOwnsPlayback = !!view?.playing && view?.owner === 'arrangement';
  useEffect(() => {
    setArrangementPlaying(arrangementOwnsPlayback);
  }, [arrangementOwnsPlayback]);
  useEffect(() => () => setArrangementPlaying(false), []);

  const unwrap = useCallback(<T,>(reply: ArrangementIpcReply<T> | undefined): T | null => {
    if (!reply) return null;
    if (!reply.ok) {
      setError(plainError(reply.userMessage ?? reply.error));
      return null;
    }
    return reply.data;
  }, []);

  const adopt = useCallback(
    (next: ArrangementViewState | null): void => {
      if (!next) return;
      setView(next);
      // S-210 (D-090): the one-time switch-over says what it muted, once, with an Undo.
      if (next.muteSplitNotice) {
        setNotice(next.muteSplitNotice.message);
        setNoticeUndoLabel(next.muteSplitNotice.undoLabel);
      }
      playhead.setBpm(next.bpm);
      playhead.setLoop(next.loop && next.loop.enabled ? { startBeat: next.loop.startBeat, endBeat: next.loop.endBeat } : null);
      if (next.latencySeconds !== undefined) playhead.setLatency(next.latencySeconds);
      playhead.setPlaying(next.playing);
      // S-217: a view read while playing is already old by the time it lands — advisory then.
      if (next.playing) playhead.observe(next.positionSeconds);
      else playhead.report(next.positionSeconds);
    },
    [playhead]
  );

  const clearRetry = useCallback((): void => {
    if (retryTimer.current !== null) {
      clearTimeout(retryTimer.current);
      retryTimer.current = null;
    }
  }, []);

  /**
   * S-372: one attempt of load sequence `gen` for the window's project. A reply for a superseded
   * sequence is dropped; a view of ANOTHER project (a switch in flight) is never adopted; a failure —
   * the bind window's NO_PROJECT, a switch's PROJECT_MISMATCH, an IPC that threw — is asked again
   * after VIEW_RETRY_DELAYS_MS[attempt], and only when those run out does it become `unavailable`.
   */
  const loadView = useCallback(
    async (gen: number, attempt: number): Promise<void> => {
      const projectId = projectRef.current;
      if (!api || !projectId || gen !== loadGen.current) return;
      setLoading(true);
      let reply: ArrangementIpcReply<ArrangementViewState> | undefined;
      try {
        reply = await api.getView(projectId);
      } catch (err) {
        reply = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (gen !== loadGen.current) return; // superseded: another project, a reload, unmount
      if (reply?.ok && reply.data && reply.data.projectId === projectId) {
        setLoading(false);
        setUnavailable(false);
        adopt(reply.data);
        return;
      }
      if (attempt < VIEW_RETRY_DELAYS_MS.length) {
        retryTimer.current = setTimeout((): void => {
          retryTimer.current = null;
          void loadView(gen, attempt + 1);
        }, VIEW_RETRY_DELAYS_MS[attempt]);
        return; // still loading
      }
      setLoading(false);
      setUnavailable(true);
      if (reply && !reply.ok) setError(plainError(reply.userMessage ?? reply.error));
    },
    [api, adopt]
  );

  /** A new load sequence: the pending one (and its retry timer) is dropped. */
  const reload = useCallback(async (): Promise<void> => {
    clearRetry();
    loadGen.current += 1;
    await loadView(loadGen.current, 0);
  }, [clearRetry, loadView]);

  // Load per bound project.
  useEffect(() => {
    setView(null);
    setNotice(null);
    setPrep(null);
    setPlayPending(false);
    setUnavailable(false);
    if (boundProjectId) void reload();
    return (): void => {
      clearRetry();
      loadGen.current += 1;
    };
  }, [boundProjectId, reload, clearRetry]);

  // S-372: the engine finished loading a project — the view main can now give (no view yet, or another project's).
  useEffect(() => {
    const engine = typeof window !== 'undefined' ? window.electronAPI?.engine : undefined;
    if (!engine?.onProjectLoaded) return undefined;
    return engine.onProjectLoaded((): void => {
      endedAtRef.current = -Infinity; // a project that opens has no Stop that could be late
      const v = viewRef.current;
      if (projectRef.current && (!v || v.projectId !== projectRef.current)) void reload();
    });
  }, [reload]);

  // Push events.
  useEffect(() => {
    if (!api) return;
    const offs: Array<() => void> = [];
    offs.push(
      api.on('arrangement:doc-changed', (e: ArrangementDocChangedEvent): void => {
        const v = viewRef.current;
        if (!v || e.projectId !== v.projectId) return;
        if (e.arrangementId === v.selectedId) {
          setView(patchView((cur) => ({ ...cur, doc: e.doc, undo: e.undo })));
          if (!e.doc) void reload(); // deleted (or its creation undone): pick the next one
        } else {
          void reload(); // the list (names, counts) changed
        }
      })
    );
    offs.push(
      api.on('arrangement:mode-changed', (e: ArrangementModeChangedEvent): void => {
        const v = viewRef.current;
        if (v) setView(patchView((cur) => ({ ...cur, arrangeMode: e.arrangeMode && e.projectId === cur.projectId })));
      })
    );
    offs.push(
      api.on('arrangement:prep-progress', (e: ArrangementPrepProgressEvent): void => {
        setPrep((prev: PrepProgress | null): PrepProgress | null => foldPrepEvent(prev, e));
        // S-278: a layer with notes that is silent for good — said ONCE (the prep keeps the stem and
        // never renders it again until its sound or notes change, so this never repeats on its own).
        if (e.type === 'track-failed' && e.reason === 'no-sound') setNotice(e.message);
      })
    );
    offs.push(
      api.on('arrangement:stems-status', (e: ArrangementStemsStatusEvent): void => {
        const v = viewRef.current;
        if (!v || e.projectId !== v.projectId) return;
        setView(patchView((cur) => (cur.projectId !== e.projectId ? cur : {
          ...cur,
          stems: stemMap(e),
          stemCounts: { total: e.layers.length, stale: e.staleCount, rendering: e.renderingCount, upToDate: e.upToDate, busy: e.rendering, renders: (e.edgesPending ?? 0) + (e.treatmentsPending ?? 0) },
        })));
      })
    );
    offs.push(
      api.on('arrangement:playback-event', (e: ArrangementPlaybackEventPayload): void => {
        const v = viewRef.current;
        if (!v) return;
        if (e.type === 'build-progress') setView(patchView((cur) => ({ ...cur, buildProgress: { planId: e.planId, done: e.done, total: e.total } })));
        else if (e.type === 'built') void reload();
        // The markers and the running line follow the loop; the rest of the view is as it was.
        else if (e.type === 'loop-changed') {
          const { loop } = e;
          playhead.setLoop(loop);
          setView(patchView((cur) => ({ ...cur, loop: loop ? { ...loop, enabled: true } : cur.loop && { ...cur.loop, enabled: false } })));
        }
        // S-176: Play waits for the arrangement's prep — say what's happening; it starts by itself.
        // S-245: the arrangement's audio started moving — the line starts here, drawn where it is heard.
        else if (e.type === 'advancing') {
          playhead.setLatency(e.latencySeconds);
          playhead.startAt(e.positionSeconds, e.startSeconds);
        } else if (e.type === 'moved') {
          const own = ownMovesRef.current.shift();
          if (own === undefined || Math.abs(own - e.positionSeconds) > 0.001) playhead.report(e.positionSeconds);
        } else if (e.type === 'latency') {
          playhead.setLatency(e.latencySeconds);
        } else if (e.type === 'play-pending') {
          pendingNoticeRef.current = e.message;
          setNotice(e.message);
          setPlayPending(true);
        } else if (e.type === 'play-cancelled') {
          const shown = pendingNoticeRef.current;
          pendingNoticeRef.current = null;
          setNotice((cur: string | null): string | null => e.message ?? (cur === shown ? null : cur));
          setPlayPending(false);
        }
        else if (e.type === 'new-layers') setView(patchView((cur) => ({ ...cur, newLayers: [...new Set([...cur.newLayers, ...e.trackIds])] })));
        else if (e.type === 'loop-cleared') {
          setView(patchView((cur) => ({ ...cur, loopInstanceId: cur.loopInstanceId === e.instanceId ? null : cur.loopInstanceId })));
          setNotice(
            e.reason === 'instance-removed'
              ? 'Looping stopped: the looped section is no longer in the arrangement.'
              : 'Looping stopped: the engine could not loop the rebuilt section.'
          );
        }
        // S-168: the calm sentence (naming silent layers) when the service has one; cleared once a
        // later patch / build lands (that plan holds every layer again).
        else if (e.type === 'error') {
          if (e.stage === 'play' && e.userMessage) {
            // S-192: a refused Play is ONE calm notice (the Play reply carries the same words) —
            // never the notice and a red banner together. Also when an agent pressed Play.
            setNotice(e.userMessage);
          } else {
            const text = e.userMessage ?? `${e.stage}: ${e.message}`;
            playbackErrorRef.current = text;
            setError(text);
          }
        }
        if ((e.type === 'patched' || e.type === 'built') && playbackErrorRef.current !== null) {
          const shown = playbackErrorRef.current;
          playbackErrorRef.current = null;
          setError((cur: string | null): string | null => (cur === shown ? null : cur));
        }
      })
    );
    offs.push(
      api.on('engine:arrangementLevels', (e: ArrangementLevelsEvent): void => {
        // S-217: advisory — under load these arrive late; a late one never drags the playhead back.
        if (typeof e.positionSeconds === 'number') playhead.observe(e.positionSeconds);
        const now = Date.now();
        if (now - levelsAt.current >= LEVELS_THROTTLE_MS) {
          levelsAt.current = now;
          levelsStore.set(levelsByTrack(e));
        }
      })
    );
    offs.push(
      api.on('engine:arrangementStateChanged', (e: ArrangementEngineStateEvent): void => {
        const v = viewRef.current;
        if (e.property === 'playing' && typeof e.value === 'boolean') {
          if (!e.value) playhead.setPlaying(false); // a start waits for `advancing`: the sound comes later than this
          if (e.value) setPlayPending(false);
          // S-176: the queued Play started — its "Preparing…" notice is done.
          if (e.value && pendingNoticeRef.current !== null) {
            const shown = pendingNoticeRef.current;
            pendingNoticeRef.current = null;
            setNotice((cur: string | null): string | null => (cur === shown ? null : cur));
          }
          const playing = e.value;
          if (v) setView(patchView((cur) => ({ ...cur, playing, owner: playing ? 'arrangement' : cur.owner })));
          if (!e.value) levelsStore.set({});
        } else if (e.property === 'cleared') {
          void reload();
        }
      })
    );
    offs.push(
      api.on('engine:playbackOwnerChanged', (e: Record<string, unknown>): void => {
        const v = viewRef.current;
        const owner = e.owner === 'arrangement' || e.owner === 'composition' ? e.owner : null;
        if (owner === 'composition') {
          playhead.setPlaying(false);
          levelsStore.set({});
        }
        if (v) setView(patchView((cur) => ({ ...cur, owner, playing: owner === 'arrangement' ? cur.playing : false })));
      })
    );
    offs.push(
      api.on('engine:arrangementEnded', (): void => {
        playhead.setPlaying(false);
        const v = viewRef.current;
        endedAtRef.current = performance.now();
        if (v) setView(patchView((cur) => ({ ...cur, playing: false })));
      })
    );
    return (): void => {
      for (const off of offs) off();
    };
  }, [api, playhead, levelsStore, reload]);

  // S-217: back from the background (focus / visible again): look at the engine's real position.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const resync = (): void => {
      if (document.visibilityState === 'visible') void playhead.resync();
    };
    window.addEventListener('focus', resync);
    document.addEventListener('visibilitychange', resync);
    return (): void => {
      window.removeEventListener('focus', resync);
      document.removeEventListener('visibilitychange', resync);
    };
  }, [playhead]);

  // Meters / playhead stream while in arrange mode.
  const streaming = !!view?.arrangeMode;
  useEffect(() => {
    if (!api || !streaming) return;
    void api.setLevelStreaming(true);
    return (): void => {
      void api.setLevelStreaming(false);
    };
  }, [api, streaming]);

  const selectedId = view?.selectedId ?? null;

  const [saving, setSaving] = useState(false);
  const waiting = useRef(0);
  /** An edit on its way: after {@link SAVING_AFTER_MS} the page says so, until none is left. */
  const sent = useCallback(async <T,>(answer: Promise<T>): Promise<T> => {
    waiting.current++;
    const timer = setTimeout(() => setSaving(true), SAVING_AFTER_MS);
    try {
      return await answer;
    } finally {
      clearTimeout(timer);
      if (--waiting.current === 0) setSaving(false);
    }
  }, []);

  const edit = useCallback(
    (result: ArrangementEditResult | null): void => {
      if (!result) return;
      const v = viewRef.current;
      if (v) setView(patchView((cur) => ({ ...cur, doc: result.doc ?? cur.doc, undo: result.undo })));
      if (!result.ok && result.dropped.length > 0 && !result.keptRemote) {
        setError(`Not applied: ${result.dropped.map((d) => `${d.op} (${d.reason})`).join(', ')}`);
      }
      // S-199 (D-081): own-only undo never takes back what another device changed later — say so.
      if (result.keptRemote) {
        const n = result.keptRemote;
        setNotice(`Undo kept ${n === 1 ? 'a change' : `${n} changes`} made later on another device.`);
      }
    },
    []
  );

  return {
    view,
    loading,
    unavailable,
    retry: (): void => {
      setError(null);
      setUnavailable(false);
      void reload();
    },
    error,
    clearError: (): void => setError(null),
    saving,
    notice,
    noticeUndoLabel,
    playPending,
    justEnded: useCallback((): boolean => performance.now() - endedAtRef.current < LATE_STOP_MS, []),
    clearNotice: (): void => {
      setNotice(null);
      setNoticeUndoLabel(null);
    },
    playhead,
    levelsStore,
    busy: busyIndicator({ prep, build: view?.buildProgress, rendering: !!view?.stemCounts?.busy, starting }),
    applyOps: useCallback(
      async (ops: Op[], label: string): Promise<void> => {
        endedAtRef.current = -Infinity; // an edit since the end: the next press is a Play
        if (api && selectedId) edit(unwrap(await sent(api.applyOps(selectedId, ops, label))));
      },
      [api, selectedId, edit, unwrap, sent]
    ),
    undo: useCallback(async (): Promise<void> => {
      if (api && selectedId) edit(unwrap(await sent(api.undo(selectedId))));
    }, [api, selectedId, edit, unwrap, sent]),
    undoRemote: useCallback(
      async (seq?: number): Promise<void> => {
        if (api?.undoRemote && selectedId) edit(unwrap(await sent(api.undoRemote(selectedId, seq))));
      },
      [api, selectedId, edit, unwrap, sent]
    ),
    redo: useCallback(async (): Promise<void> => {
      if (api && selectedId) edit(unwrap(await sent(api.redo(selectedId))));
    }, [api, selectedId, edit, unwrap, sent]),
    // S-372: arrange mode may seed the project's arrangement — only for the project this window shows.
    enterMode: useCallback(async (): Promise<void> => {
      const projectId = projectRef.current;
      if (!api || !projectId) return;
      const next = unwrap(await api.enterMode(projectId));
      if (next && next.projectId === projectRef.current) adopt(next);
    }, [api, adopt, unwrap]),
    leaveMode: useCallback(async (): Promise<void> => {
      if (api) adopt(unwrap(await api.leaveMode()));
    }, [api, adopt, unwrap]),
    play: useCallback(async (): Promise<void> => {
      if (!api) return;
      // S-115: Play waits for what it needs (missing stems, the build) with the indicator showing,
      // and background prep steps aside for it. A render the user started (a freeze, an export)
      // can't be interrupted: that's a calm notice, never an error.
      setStarting(true);
      try {
        const reply = await api.play();
        if (reply && !reply.ok && (reply.userMessage || reply.errorCode === 'TRANSITION_RENDER_IN_PROGRESS')) {
          // S-176: a render the user started holds the engine — plain words, a notice, never an error.
          setNotice(reply.userMessage ?? `${reply.error} — press Play again once it finishes.`);
        } else if (reply?.ok && reply.data === 'pending') {
          // S-176: queued behind the arrangement's prep — the play-pending event shows the words; it
          // starts by itself (the engine's playing event flips the transport). S-192: the button shows it.
          setPlayPending(true);
        } else if (unwrap(reply) !== null) {
          // S-525 (core projects): it plays, but some layers have no stem yet: say which, never a silent Play.
          if (reply?.ok && reply.userMessage) setNotice(reply.userMessage);
          const v = viewRef.current;
          if (v) setView(patchView((cur) => ({ ...cur, playing: true, owner: 'arrangement', arrangeMode: true })));
        }
      } finally {
        setStarting(false);
      }
    }, [api, unwrap, playhead]),
    stop: useCallback(
      async (returnToStart = false): Promise<void> => {
        if (!api) return;
        setPlayPending(false); // Stop cancels a queued Play
        if (returnToStart) ownMovesRef.current = [...ownMovesRef.current.slice(-3), 0];
        if (unwrap(await api.stop(returnToStart)) === null) ownMovesRef.current = [];
        playhead.setPlaying(false);
        if (returnToStart) playhead.report(0);
        const v = viewRef.current;
        if (v) setView(patchView((cur) => ({ ...cur, playing: false })));
      },
      [api, unwrap, playhead]
    ),
    seekBeat: useCallback(
      async (beat: number): Promise<void> => {
        const v = viewRef.current;
        if (!api || !v) return;
        endedAtRef.current = -Infinity;
        const seconds = Math.max(0, (beat * 60) / v.bpm);
        playhead.report(seconds);
        ownMovesRef.current = [...ownMovesRef.current.slice(-3), seconds];
        if (unwrap(await api.seek(seconds)) === null) ownMovesRef.current = [];
      },
      [api, unwrap, playhead]
    ),
    setLoop: useCallback(
      async (instanceId: string | null): Promise<void> => {
        if (!api) return;
        if (unwrap(await api.setLoop(instanceId)) !== null) {
          const v = viewRef.current;
          if (v) setView(patchView((cur) => ({ ...cur, loopInstanceId: instanceId })));
        }
      },
      [api, unwrap]
    ),
    setLoopRange: useCallback(
      async (loop: { startBeat: number; endBeat: number; enabled: boolean }): Promise<void> => {
        if (!api?.setLoopRange) return;
        // The view comes straight back (the ui holds its sent loop until the prop echoes it).
        const next = unwrap(await api.setLoopRange(loop));
        if (next) setView(next);
      },
      [api, unwrap]
    ),
    acknowledgeNewLayer: useCallback(
      async (trackId: string): Promise<void> => {
        if (!api) return;
        unwrap(await api.acknowledgeNewLayer(trackId));
        const v = viewRef.current;
        if (v) setView(patchView((cur) => ({ ...cur, newLayers: cur.newLayers.filter((id) => id !== trackId) })));
      },
      [api, unwrap]
    ),
    renderStale: useCallback(async (): Promise<void> => {
      if (api) unwrap(await api.renderStale());
    }, [api, unwrap]),
    reload,
  };
}
