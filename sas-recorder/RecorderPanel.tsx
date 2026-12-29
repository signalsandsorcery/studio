/**
 * RecorderPanel — top-level UI for the Recorder plugin.
 *
 * Phase 8 surface:
 *   - Input device + latency live on the platform (Audio Routing panel).
 *     This panel just shows a hint when no input is configured.
 *   - Per-chunk track creation moved to STOP — the panel buffers
 *     RecordingChunkFinalizedEvents during recording (via useRecorder)
 *     and batch-creates audio tracks once the user clicks Stop.
 *     Avoids audio-thread pressure during the live capture window.
 *   - 1:1 mapping preserved: each chunk → one audio track in the scene.
 *     Users delete takes manually via the ✕ on each row.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  PluginUIProps,
  AudioInputDevice,
  RecordingTargetInfo,
  RecordingChunkFinalizedEvent,
  PluginTrackHandle,
} from '@signalsandsorcery/plugin-sdk';
import { TrackRow } from '@signalsandsorcery/plugin-sdk';
import { useRecorder } from './useRecorder';
import { computeTakeOffsets, loopLengthEngineSamples } from './takePlacement';
import { holdTakes, onTakesHeld, takeWaiting, type RecordingPlace } from './waitingTakes';
// Waveform / audio-clip UI toolkit — promoted to the SDK (W9), reached through
// the host contract instead of a relative app path.
import {
  WaveformView,
  LevelMeter,
  ScrollingWaveform,
  analyzeWavPeak,
  type PeakAnalysis,
  OffsetScrubber,
  synthesizeCuePoints,
} from '@signalsandsorcery/plugin-sdk';
import { recordingStatusText, useElapsed } from './recordingStatus';
import { useShown } from './useShown';

interface Take {
  /** Engine track ID (PluginTrackHandle.id). */
  trackId: string;
  /** Database row id (PluginTrackHandle.dbId). */
  dbId: string;
  /** Take label rendered on the row. */
  label: string;
  /** Path to the finalized WAV. */
  filePath: string;
  /** Engine chunk index this take corresponds to. */
  chunkIndex: number;
  /** Peak analysis (Phase 8.10) — populated async after take lands. */
  peak?: PeakAnalysis;
  /** Engine-mirrored mute / solo / volume / pan, kept in sync via
   *  host.onTrackStateChange. Initial: muted=true so takes don't blast
   *  out of the cue mix immediately after recording. */
  runtimeState: { muted: boolean; solo: boolean; volume: number; pan: number };
  /** Whether the track drawer is open for this take's row (FX tab —
   *  third-party external FX via the SDK's TrackExternalFxSection). */
  drawerOpen: boolean;
  /** Current sample offset on the audio clip — what the OffsetScrubber
   *  edits. Initialized to the value that handleSessionFinalized
   *  applied (latency compensation + sample-perfect alignment); user
   *  drags refine it via host.setAudioOffsetSamples. */
  offsetSamples: number;
}

/** The takes that are already in the scene: a take is a track, so it is still here after the project is opened again. */
async function keptTakes(host: PluginUIProps['host']): Promise<Take[]> {
  const kept = await host.getPluginSampleTracks();
  return Promise.all(kept.map(async ({ track, sample }, chunkIndex) => {
    const [state, offsetSamples] = await Promise.all([host.getTrackInfo(track.id), host.getAudioOffsetSamples(track.id)]);
    return {
      trackId: track.id, dbId: track.dbId, label: track.name, filePath: sample.filePath, chunkIndex, offsetSamples, drawerOpen: false,
      runtimeState: { muted: state.muted, solo: state.soloed, volume: state.volume, pan: state.pan },
    };
  }));
}

/** Take counter — engineers expect take numbers to start at 1, not 0. */
function buildTakeLabel(takeNumber: number, chunkIndex: number): string {
  return `Take ${takeNumber} · chunk ${chunkIndex + 1}`;
}

/** The next take's number: one more than the highest in the list, so a deleted take's number is not given twice. */
function nextTakeNumber(takes: Take[]): number {
  return 1 + Math.max(0, ...takes.map((t) => Number(/^Take (\d+)/.exec(t.label)?.[1] ?? 0)));
}

const projectOf = (host: PluginUIProps['host']): string | null => host.getProjectId?.() ?? null;

export const RecorderPanel: React.FC<PluginUIProps> = ({
  host,
  activeSceneId,
  isAuthenticated,
  isConnected,
}) => {
  const [targetInfo, setTargetInfo] = useState<RecordingTargetInfo | null>(null);
  const [platformInput, setPlatformInput] = useState<AudioInputDevice | null>(null);
  const [takes, setTakes] = useState<Take[]>([]);
  const [error, setError] = useState<string | null>(null);
  const hasMetronomeSdk = typeof host.getMetronome === 'function' && typeof host.setMetronome === 'function';
  const [metronome, setMetronome] = useState<{ enabled: boolean; supported: boolean; note: string | null }>(() => ({
    enabled: false,
    supported: false,
    note: hasMetronomeSdk ? 'Reading the metronome…' : null,
  }));
  const [metronomeBusy, setMetronomeBusy] = useState(false);

  useEffect(() => {
    if (!hasMetronomeSdk) return undefined;
    let cancelled = false;
    const read = async (): Promise<void> => {
      if (typeof host.getMetronome !== 'function') return;
      try {
        const state = await host.getMetronome();
        if (!cancelled) {
          setMetronome({
            enabled: state.supported && state.enabled,
            supported: state.supported,
            note: state.supported ? null : (state.reason ?? 'This audio engine has no metronome.'),
          });
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setMetronome({
            enabled: false,
            supported: false,
            note: err instanceof Error ? err.message : String(err),
          });
        }
      }
    };
    void read();
    const unsub = host.onMetronomeChange?.(() => { if (!cancelled) void read(); });
    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [hasMetronomeSdk, host]);

  const handleToggleClick = useCallback(async (): Promise<void> => {
    if (typeof host.setMetronome !== 'function' || metronomeBusy || !metronome.supported) return;
    setMetronomeBusy(true);
    try {
      const next = await host.setMetronome(!metronome.enabled);
      setMetronome({
        enabled: next.supported && next.enabled,
        supported: next.supported,
        note: next.supported ? null : (next.reason ?? 'This audio engine has no metronome.'),
      });
    } catch (err: unknown) {
      setMetronome((prev) => ({
        ...prev,
        note: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      setMetronomeBusy(false);
    }
  }, [host, metronome.enabled, metronome.supported, metronomeBusy]);
  /** Where Record was pressed. */
  const recorded = useRef<RecordingPlace | null>(null);
  /** False once the panel is closed: a recording that ends then has no list to go to. */
  const open = useRef(true);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);

  // Phase 8.10 — live input level polled at ~30Hz so the recorder
  // panel itself can show a meter + scrolling waveform without forcing
  // the user to look at the Audio Routing panel. Mirrors the polling
  // loop in AudioRoutingContext but stays in plugin-host land
  // (no direct context dependency — the recorder is plugin-scoped).
  const [meterLevelDb, setMeterLevelDb] = useState(-120);
  const [meterActive, setMeterActive] = useState(false);
  const [meterClipped, setMeterClipped] = useState(false);
  // Ref mirror of meterLevelDb so the scrolling waveform can pull
  // the freshest value per RAF without re-rendering on each tick.
  const meterLevelDbRef = useRef(-120);
  meterLevelDbRef.current = meterLevelDb;

  // Refresh target info when scene changes; gates Record button.
  // Also re-fetch on input device changes — `canRecordSamplePerfect` and
  // `recordingCompatibilityReason` depend on the active input device, so
  // without this subscription the panel keeps reporting
  // "input_device_not_configured" after the user picks a device in
  // Audio Routing (the meter and label update via platformInput, but the
  // record button stays gated).
  useEffect(() => {
    let cancelled = false;
    const fetchTarget = (): void => {
      host
        .getRecordingTargetInfo()
        .then((info) => {
          if (!cancelled) setTargetInfo(info);
        })
        .catch((err: unknown) => {
          if (!cancelled) setError(err instanceof Error ? err.message : String(err));
        });
    };
    fetchTarget();
    const unsubscribe = host.onInputDeviceChange(fetchTarget);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [host, activeSceneId]);

  // Read the platform-configured input device on mount AND whenever
  // it changes (user picks a new device in Audio Routing). Without the
  // subscription, this panel would still show "Configure an input
  // device in Audio Routing" until the next remount / app restart.
  useEffect(() => {
    let cancelled = false;
    const fetchDevice = (): void => {
      host
        .getCurrentInputDevice()
        .then((device) => {
          if (!cancelled) setPlatformInput(device);
        })
        .catch(() => {
          // Fall through — UI shows "configure input" hint.
        });
    };
    fetchDevice();
    const unsubscribe = host.onInputDeviceChange(fetchDevice);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [host]);

  // Engine-mirrored runtime state for owned take tracks. Subscribed
  // once for the lifetime of the panel so cross-track solos and
  // remote (CLI / API) volume changes reflect in the take rows.
  useEffect(() => {
    const unsub = host.onTrackStateChange((trackId, state) => {
      setTakes((prev) =>
        prev.map((t) =>
          t.trackId === trackId
            ? {
                ...t,
                runtimeState: {
                  muted: state.muted,
                  solo: state.solo,
                  volume: state.volume,
                  pan: state.pan,
                },
              }
            : t
        )
      );
    });
    return unsub;
  }, [host]);

  // The list is the scene's: another scene has its own takes, and a panel that opens shows those already recorded.
  useEffect(() => {
    let cancelled = false;
    setTakes([]);
    if (!activeSceneId) return undefined;
    keptTakes(host).then((kept) => {
      if (cancelled) return;
      // A take that landed while these were read is in both lists.
      setTakes((prev) => [...kept.filter((k) => !prev.some((t) => t.trackId === k.trackId)), ...prev]);
      for (const take of kept) {
        analyzeWavPeak(host, take.filePath)
          .then((peak) => setTakes((prev) => prev.map((t) => (t.trackId === take.trackId ? { ...t, peak } : t))))
          .catch((err: unknown) => console.warn(`[RecorderPanel] peak analysis failed for ${take.label}:`, err));
      }
    }).catch((err: unknown) => console.warn('[RecorderPanel] the scene\'s takes could not be listed:', err));
    return () => { cancelled = true; };
  }, [host, activeSceneId]);

  // Takes that come or go without this panel's buttons (an agent, a recording brought back after a crash).
  useEffect(() => {
    if (!activeSceneId || typeof host.onAfterAgentMutation !== 'function') return undefined;
    let last = 0;
    const stop = host.onAfterAgentMutation(() => {
      const mine = ++last;
      keptTakes(host).then((kept) => {
        if (mine !== last) return;
        setTakes((prev) => kept.map((k) => {
          const shown = prev.find((t) => t.trackId === k.trackId);
          return shown ? { ...k, drawerOpen: shown.drawerOpen, peak: shown.peak } : k;
        }));
      }).catch((err: unknown) => console.warn('[RecorderPanel] the scene\'s takes could not be listed:', err));
    });
    return () => { last = -1; stop(); };
  }, [host, activeSceneId]);

  // The engine's input level, for the meter and the scrolling waveform: asked for only while the meter is on the screen,
  // about 30 times a second while the input is open and twice a second otherwise. The panel cannot share the app's own
  // loop for it (a plugin sees its host only). The engine keeps a clip until it is cleared, so none is missed meanwhile.
  const meter = useShown();
  useEffect(() => {
    if (!meter.shown) return undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const tick = async (): Promise<void> => {
      if (stopped) return;
      let active = false;
      try {
        const level = await host.getRecordingInputLevel();
        if (!stopped) {
          active = level.active;
          setMeterActive(level.active);
          setMeterLevelDb(level.active ? level.peakDb : -120);
          if (level.clipped) setMeterClipped(true);
        }
      } catch {
        // Engine may not be up yet; just retry next tick.
      }
      if (!stopped) {
        timer = setTimeout(tick, active ? 33 : 500);
      }
    };
    tick();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [host, meter.shown]);

  const handleClearClip = useCallback(async (): Promise<void> => {
    try {
      await host.clearRecordingInputClipIndicator();
      setMeterClipped(false);
    } catch (err) {
      console.warn('[RecorderPanel] clearRecordingInputClipIndicator failed:', err);
    }
  }, [host]);

  /**
   * Puts a recording's takes on tracks of the open scene, all in one go after the recording: nothing is made while it
   * runs. A new track goes to the scene that is open, so what was recorded in another one waits until that one is.
   * Answers how many are on a track.
   */
  const placeTakes = useCallback(
    async (place: RecordingPlace, chunks: RecordingChunkFinalizedEvent[], from = 0): Promise<number> => {
      const elsewhere = (): boolean => !open.current || projectOf(host) !== place.projectId || host.getActiveSceneId() !== place.sceneId;
      const wait = (next: number): void => {
        holdTakes(place, chunks, next);
        host.showToast('info', 'Your recording is kept', 'Open the Recorder in the scene it was made in, and it is added there.');
      };
      if (elsewhere()) { wait(from); return 0; }

      // Read the platform's calibrated round-trip latency offset ONCE
      // at the start of the batch — applied as a constant compensation
      // to every take so the recorded vocal lines up with what the user
      // HEARD (not when their voice arrived at the mic, which was
      // L_rt samples later).
      let latencyOffset = 0;
      try {
        latencyOffset = await host.getRecordingLatencyOffsetSamples();
      } catch (err) {
        console.warn('[RecorderPanel] getRecordingLatencyOffsetSamples failed:', err);
      }

      // Per-take placement (S-473): sample-perfect when the engine
      // supplied the chunk's frames and a host-time boundary, else the
      // latency alone. Pure math in takePlacement.ts (tested there).
      const takeOffsets = computeTakeOffsets(chunks, latencyOffset, place.target);

      const firstNumber = nextTakeNumber(await keptTakes(host).catch((): Take[] => []));
      const newTakes: Take[] = [];
      const edit = host.asOneUndoStep?.() ?? host; // one recording is one Undo step, with all its takes

      for (let i = from; i < chunks.length; i++) {
        if (elsewhere()) { wait(i); break; }
        const event = chunks[i];
        const label = buildTakeLabel(firstNumber + i - from, i); // engines count their chunks from 0 or from 1
        try {
          const handle: PluginTrackHandle = await edit.createTrack({ name: label });
          // Muted before it has a sound: a new take is never heard by itself.
          await edit.setTrackMute(handle.id, true);
          try {
            await edit.writeAudioClip(handle.id, event.filePath);
          } catch (refused) {
            // No empty track in the take's place. When the answer never came, the take may be on it, so that one stays.
            if ((refused as { code?: string } | null)?.code !== 'TIMEOUT') await edit.deleteTrack(handle.id).catch(() => undefined);
            throw refused;
          }

          // Signed: the host persists it as given (the OffsetScrubber
          // shows the calibrated trim).
          let takeOffset = takeOffsets[i];

          if (takeOffset !== 0) {
            try {
              await edit.setAudioOffsetSamples(handle.id, takeOffset);
            } catch (offsetErr) {
              console.warn('[RecorderPanel] setAudioOffsetSamples failed:', offsetErr);
              takeOffset = 0; // where it really is
              setError(`${label} is in the scene, but not lined up with the music: its start could not be moved.`);
            }
          }

          newTakes.push({
            trackId: handle.id,
            dbId: handle.dbId,
            label,
            filePath: event.filePath,
            chunkIndex: event.chunkIndex,
            runtimeState: { muted: true, solo: false, volume: 1, pan: 0 },
            drawerOpen: false,
            offsetSamples: takeOffset,
          });
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(
            `[RecorderPanel] Failed to attach take for chunk ${event.chunkIndex}:`,
            msg
          );
          setError(msg);
        }
      }

      if (newTakes.length > 0) {
        // The recording's own file goes once its takes are on their tracks: from here on a take is the project's file.
        const kept = await keptTakes(host).catch((): Take[] => []);
        for (const take of newTakes) take.filePath = kept.find((k) => k.trackId === take.trackId)?.filePath || take.filePath;

        // A list read while these were placed may hold some of them already.
        setTakes((prev) => [...prev.filter((t) => !newTakes.some((n) => n.trackId === t.trackId)), ...newTakes]);

        // Phase 8.10 — kick off peak analysis for each new take so the
        // row can render a peak/clip badge. Best-effort: rows render
        // without the badge until the analysis resolves. Done per-take
        // to surface results progressively rather than all-at-once.
        for (const take of newTakes) {
          analyzeWavPeak(host, take.filePath)
            .then((peak) => {
              setTakes((prev) =>
                prev.map((t) => (t.trackId === take.trackId ? { ...t, peak } : t))
              );
            })
            .catch((err) => {
              console.warn(
                `[RecorderPanel] peak analysis failed for ${take.label}:`,
                err
              );
            });
        }
      }
      return newTakes.length;
    },
    [host]
  );

  /**
   * Batch-create audio tracks from the chunks captured during the
   * recording session. Called once when `useRecorder.stop()` resolves —
   * NOT per-chunk. This keeps engine mutations off the audio thread
   * during the live capture window; instead, all N tracks appear in one
   * tight loop after the user clicks Stop.
   */
  const handleSessionFinalized = useCallback(
    async (chunks: RecordingChunkFinalizedEvent[]): Promise<void> => {
      if (chunks.length === 0) {
        setError('Nothing was recorded: no sound came from the input.');
        return;
      }
      if (recorded.current) await placeTakes(recorded.current, chunks);
    },
    [placeTakes]
  );

  const recorder = useRecorder(host, { onSessionFinalized: handleSessionFinalized });

  // Another scene (or none) was opened while recording: the recording ends there, and what was sung is kept for the
  // scene it was made in (placeTakes). The deck goes on, as with every other end of a recording.
  useEffect(() => {
    if (recorded.current?.sceneId === activeSceneId) return;
    if (recorder.state === 'arming' || recorder.state === 'recording') {
      recorder.stop().catch((err) => console.warn('[RecorderPanel] stop on scene change failed:', err));
    }
  }, [activeSceneId, recorder]);

  // The panel is open in the scene of a waiting recording: its takes are added.
  const [heldCount, setHeldCount] = useState(0);
  useEffect(() => onTakesHeld(() => setHeldCount((n) => n + 1)), []);
  useEffect(() => {
    // While a scene is being changed, the page and the host name different ones for a moment.
    if (!activeSceneId || host.getActiveSceneId() !== activeSceneId || (recorder.state !== 'idle' && recorder.state !== 'error')) return;
    const waiting = takeWaiting(projectOf(host), activeSceneId);
    void (async () => {
      let added = 0;
      for (const { place, chunks, from } of waiting) added += await placeTakes(place, chunks, from);
      if (added > 0) host.showToast('success', 'Your recording was added', added === 1 ? 'Its take is in this scene, muted.' : `Its ${added} takes are in this scene, muted.`);
    })();
  }, [host, activeSceneId, recorder.state, heldCount, placeTakes]);

  // Asymmetric stop rule: stopping LOOP-A playback (via the bottom
  // transport, scene switch, all-decks-stopped, etc.) ALSO stops an
  // in-flight recording — recording without backing playback would
  // produce takes with no anchor. The reverse is NOT true: recorder
  // Stop leaves loop-a playing so the user can keep listening or
  // queue another take.
  //
  // We use a ref to read the freshest recorder state inside the
  // engine-event callback without re-subscribing on every recorder
  // state change.
  const recorderRef = useRef(recorder);
  recorderRef.current = recorder;
  useEffect(() => {
    const unsubDeck = host.onDeckStateChanged((data) => {
      if (data.deckId !== 'loop-a' || data.property !== 'playing') return;
      if (data.value === false) {
        const r = recorderRef.current;
        if (r.state === 'arming' || r.state === 'recording') {
          r.stop().catch((err) => {
            console.warn('[RecorderPanel] auto-stop on deck pause failed:', err);
          });
        }
      }
    });
    const unsubAll = host.onAllDecksStopped(() => {
      const r = recorderRef.current;
      if (r.state === 'arming' || r.state === 'recording') {
        r.stop().catch((err) => {
          console.warn('[RecorderPanel] auto-stop on allDecksStopped failed:', err);
        });
      }
    });
    return () => {
      unsubDeck();
      unsubAll();
    };
  }, [host]);

  // Listening to one take: ▶ stops the scene and plays the take's recording, once. Nothing in the project changes, so
  // there is nothing to undo. In the scene, with its effects and its level, a take is heard when its M is off.
  const [previewingTrackId, setPreviewingTrackId] = useState<string | null>(null);
  const preview = useRef<{ trackId: string; end?: ReturnType<typeof setTimeout> } | null>(null);

  const endPreview = useCallback(async (): Promise<void> => {
    const was = preview.current;
    if (!was) return;
    clearTimeout(was.end);
    preview.current = null;
    setPreviewingTrackId(null);
    await host.stopPreview().catch((err) => console.warn('[RecorderPanel] preview stop failed:', err));
  }, [host]);

  const togglePreviewTake = useCallback(
    async (take: Take): Promise<void> => {
      const same = preview.current?.trackId === take.trackId;
      await endPreview();
      if (same) return;
      const mine: NonNullable<typeof preview.current> = { trackId: take.trackId };
      preview.current = mine;
      setPreviewingTrackId(take.trackId);
      try {
        const [length] = await Promise.all([host.getAudioFileInfo?.(take.filePath).catch(() => undefined), host.deckStop('loop-a')]);
        if (preview.current !== mine) return;
        await host.previewSample(take.filePath);
        // Ended while the file was read: it must not begin after that.
        if (preview.current === null) await host.stopPreview();
        else if (preview.current === mine && length) mine.end = setTimeout(() => void endPreview(), length.durationSeconds * 1000);
      } catch (err) {
        console.warn('[RecorderPanel] take preview failed:', err);
        if (preview.current !== mine) return;
        await endPreview();
        setError('This take could not be played.');
      }
    },
    [host, endPreview]
  );

  // The scene starts, the panel closes, or another scene is opened: the listening is over.
  useEffect(() => host.onDeckStateChanged((data) => {
    if (data.deckId === 'loop-a' && data.property === 'playing' && data.value === true) void endPreview();
  }), [host, endPreview]);
  useEffect(() => () => void endPreview(), [activeSceneId, endPreview]);

  // Record was pressed, and the input is not open yet.
  const [opening, setOpening] = useState(false);
  const pressed = useRef(false);
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => { gone.current = true; };
  }, []);

  /**
   * Record: the input first, then the scene from where it stands, then the take. An input that opened after the scene
   * would miss still more of it: the take begins a moment after the scene as it is. Without an input the scene does not start, and without the scene there is no take. An older
   * host cannot open the input alone: there the scene starts, and the take after it.
   */
  const record = useCallback(async (sceneId: string): Promise<void> => {
    setError(null);
    recorded.current = { projectId: projectOf(host), sceneId, target: targetInfo };
    // The input would record the take that is being listened to.
    await endPreview();
    const prepared = host.prepareTrackRecording !== undefined;
    const giveBack = (): Promise<unknown> => host.stopTrackRecording().catch((err) => console.warn('[RecorderPanel] the input was not given back:', err));
    if (host.prepareTrackRecording) {
      setOpening(true);
      const ready = await host.prepareTrackRecording()
        .catch((err: unknown) => ({ active: false as const, reason: err instanceof Error ? err.message : String(err) }));
      setOpening(false);
      if (!ready.active) {
        setError(`Recording did not work: ${ready.reason}`);
        return;
      }
      // Meanwhile the panel was closed, or another scene opened: nobody waits for this take.
      if (gone.current || host.getActiveSceneId() !== sceneId) {
        await giveBack();
        return;
      }
    }
    const played = await host.deckPlay('loop-a', sceneId, 'scene').catch((err: unknown) => {
      console.warn('[RecorderPanel] failed to start scene playback:', err);
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    });
    if (prepared && played?.success === false) {
      await giveBack();
      setError(`Recording did not work: the scene did not start. ${played.error ?? ''}`.trim());
      return;
    }
    await recorder.start('');
  }, [targetInfo, recorder, host, endPreview]);

  const handleRecordClick = useCallback(async (): Promise<void> => {
    if (!activeSceneId || pressed.current) return;
    pressed.current = true;
    try {
      await record(activeSceneId);
    } finally {
      pressed.current = false;
    }
  }, [activeSceneId, record]);

  /**
   * Stop click. Stops loop-a IMMEDIATELY (fire-and-forget) so audio
   * silences within an IPC round-trip, then finalizes the recording
   * session in parallel. Awaiting recorder.stop first would block the
   * deck stop behind the take-finalization batch (per chunk:
   * createTrack + writeAudioClip + setTrackMute + setAudioOffsetSamples,
   * plus a debounced LoopWorkstation reload that walks every track in
   * the scene), which felt like a UI freeze.
   *
   * The cross-direction listener (deck stop → recorder stop) still
   * covers the other half of the symmetric rule — e.g. when the user
   * presses Stop on the bottom transport instead. Calling
   * recorder.stop() here AND from the listener is safe: the hook's
   * stop is idempotent (returns early when state isn't recording).
   */
  const handleStopClick = useCallback((): void => {
    host.deckStop('loop-a').catch((err) => {
      console.warn('[RecorderPanel] failed to stop scene playback:', err);
    });
    recorder.stop().catch((err) => {
      console.warn('[RecorderPanel] recorder stop failed:', err);
    });
  }, [recorder, host]);

  const handleDeleteTake = useCallback(
    async (trackId: string): Promise<void> => {
      try {
        if (preview.current?.trackId === trackId) await endPreview();
        await host.deleteTrack(trackId);
        setTakes((prev) => prev.filter((t) => t.trackId !== trackId));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[RecorderPanel] Failed to delete take:', msg);
        setError('The take could not be deleted.');
      }
    },
    [host, endPreview]
  );

  // Per-take mute/solo/volume/pan handlers. Optimistic UI: update the
  // panel's runtimeState immediately, then call the host. On error,
  // roll back. The eventual host.onTrackStateChange callback (set up
  // earlier) reconciles to engine truth.
  const updateTakeRuntime = useCallback(
    (trackId: string, partial: Partial<Take['runtimeState']>): void => {
      setTakes((prev) =>
        prev.map((t) =>
          t.trackId === trackId
            ? { ...t, runtimeState: { ...t.runtimeState, ...partial } }
            : t
        )
      );
    },
    []
  );

  const handleTakeMuteToggle = useCallback(
    async (trackId: string): Promise<void> => {
      const take = takes.find((t) => t.trackId === trackId);
      if (!take) return;
      const newMuted = !take.runtimeState.muted;
      updateTakeRuntime(trackId, { muted: newMuted });
      try {
        await host.setTrackMute(trackId, newMuted);
      } catch (err) {
        updateTakeRuntime(trackId, { muted: !newMuted });
        console.warn('[RecorderPanel] setTrackMute failed:', err);
      }
    },
    [takes, host, updateTakeRuntime]
  );

  const handleTakeSoloToggle = useCallback(
    async (trackId: string): Promise<void> => {
      const take = takes.find((t) => t.trackId === trackId);
      if (!take) return;
      const newSolo = !take.runtimeState.solo;
      updateTakeRuntime(trackId, { solo: newSolo });
      try {
        await host.setTrackSolo(trackId, newSolo);
      } catch (err) {
        updateTakeRuntime(trackId, { solo: !newSolo });
        console.warn('[RecorderPanel] setTrackSolo failed:', err);
      }
    },
    [takes, host, updateTakeRuntime]
  );

  const handleTakeVolumeChange = useCallback(
    async (trackId: string, volume: number): Promise<void> => {
      updateTakeRuntime(trackId, { volume });
      try {
        await host.setTrackVolume(trackId, volume);
      } catch (err) {
        console.warn('[RecorderPanel] setTrackVolume failed:', err);
      }
    },
    [host, updateTakeRuntime]
  );

  const handleTakePanChange = useCallback(
    async (trackId: string, pan: number): Promise<void> => {
      updateTakeRuntime(trackId, { pan });
      try {
        await host.setTrackPan(trackId, pan);
      } catch (err) {
        console.warn('[RecorderPanel] setTrackPan failed:', err);
      }
    },
    [host, updateTakeRuntime]
  );

  // OffsetScrubber commit — write the new sample offset to the engine
  // and mirror it in panel state so subsequent renders reflect the
  // committed value.
  const handleTakeOffsetChange = useCallback(
    async (trackId: string, offsetSamples: number): Promise<void> => {
      const was = takes.find((t) => t.trackId === trackId)?.offsetSamples ?? 0;
      const show = (offset: number): void => setTakes((prev) =>
        prev.map((t) => (t.trackId === trackId ? { ...t, offsetSamples: offset } : t))
      );
      show(offsetSamples);
      try {
        await host.setAudioOffsetSamples(trackId, offsetSamples);
      } catch (err) {
        show(was);
        setError('The take could not be moved.');
        console.warn('[RecorderPanel] setAudioOffsetSamples failed:', err);
      }
    },
    [takes, host]
  );

  // FX button on a take row — open/close the SDK track drawer (FX tab).
  // The drawer's third-party FX section (TrackExternalFxSection) reads
  // its own state through `externalFxHost`, so there is nothing to
  // refresh panel-side.
  const toggleTakeFxDrawer = useCallback((trackId: string): void => {
    setTakes((prev) =>
      prev.map((t) => (t.trackId === trackId ? { ...t, drawerOpen: !t.drawerOpen } : t))
    );
  }, []);

  // Scene loop length in engine samples — used so each take row's
  // waveform spans a full loop width (partial last chunks render with
  // a flat tail instead of being stretched to fill the row). Falls
  // back to undefined when there's no scene context, in which case
  // WaveformView fills naturally with the chunk's actual sample count.
  const loopLengthSamples: number | undefined = useMemo(() => {
    return loopLengthEngineSamples(targetInfo) ?? undefined;
  }, [targetInfo]);

  // Synthetic cue points for the OffsetScrubber. Recorder takes don't
  // have detection-derived cues (no Lyria pass), so we synthesize a
  // regular beat grid from the project BPM + bars. The scrubber uses
  // it for tick marks + snap; it's the same grid the recorder is
  // sample-locked to, so user nudges land on musically meaningful
  // boundaries.
  const projectBpm = targetInfo?.bpm && targetInfo.bpm > 0 ? targetInfo.bpm : 120;
  const cuePoints = useMemo(() => {
    if (!targetInfo || targetInfo.bars == null) return null;
    return synthesizeCuePoints({
      bpm: projectBpm,
      sampleRate: targetInfo.engineSampleRate > 0 ? targetInfo.engineSampleRate : 48000,
      bars: targetInfo.bars,
    });
  }, [targetInfo, projectBpm]);

  const noScene = targetInfo?.sceneId == null;
  const renderLocked = targetInfo?.isRenderLocked === true;
  const noPlatformInput = platformInput == null;

  // Path 2 / sample-perfect-recording gate. When the engine reports
  // that input + output devices can't be sample-aligned, refuse to
  // record. The user gets a clear explanation of *why* (different
  // devices, bluetooth, etc.) so they can fix the routing.
  const samplePerfectBlocked =
    targetInfo?.canRecordSamplePerfect === false;
  const samplePerfectReason = (() => {
    if (!samplePerfectBlocked) return null;
    switch (targetInfo?.recordingCompatibilityReason) {
      case 'different_devices_unsynced_clocks':
        return 'Recording needs input and output on the same device. Set them to match in Audio Routing.';
      case 'bluetooth_unstable_clock':
        return 'Bluetooth audio cannot stay in sync with playback. Use a wired input and output.';
      case 'input_device_not_configured':
        return 'No input device configured.';
      case 'output_device_not_configured':
        return 'No output device configured.';
      default:
        return 'Input and output devices are not clock-aligned. Recording would drift.';
    }
  })();

  const blockedReason = !isAuthenticated
    ? 'Sign in to use the recorder'
    : !isConnected
      ? 'Audio engine not connected'
      : noPlatformInput
        ? 'Configure an input device in Audio Routing'
        : noScene
          ? 'Select a scene to record into'
          : renderLocked
            ? 'Render in progress — please wait'
            : samplePerfectReason;

  // True when the blocker is something the user fixes in Settings →
  // Audio In / Out (missing/mismatched device). Drives the click-to-
  // open-settings affordance below.
  const blockedByAudioRouting = noPlatformInput || samplePerfectBlocked;

  const openAudioRoutingSettings = useCallback((): void => {
    window.dispatchEvent(
      new CustomEvent('openSettings', { detail: { section: 'Audio In / Out' } })
    );
  }, []);

  const canRecord =
    blockedReason === null && (recorder.state === 'idle' || recorder.state === 'error');
  const isRecording = recorder.state === 'arming' || recorder.state === 'recording';
  const elapsedMs = useElapsed(isRecording);

  return (
    <div className="flex flex-col gap-2 p-3" data-testid="recorder-panel">
      {/* Status + Enable Click + Record/Stop */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs text-sas-muted min-w-0" data-testid="recorder-status">
          {blockedReason ? (
            blockedByAudioRouting ? (
              <button
                type="button"
                data-testid="recorder-open-audio-settings"
                onClick={openAudioRoutingSettings}
                className="text-sas-accent underline hover:text-sas-accent/80 cursor-pointer text-left"
              >
                {blockedReason} — Open Audio Settings
              </button>
            ) : (
              blockedReason
            )
          ) : isRecording ? (
            recordingStatusText(elapsedMs)
          ) : recorder.state === 'stopping' ? (
            'Finalizing takes…'
          ) : opening ? (
            'Opening the input…'
          ) : (
            'Ready to record'
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0 ml-auto">
          {hasMetronomeSdk && (
            <button
              type="button"
              data-testid="recorder-click-toggle"
              data-supported={metronome.supported ? 'true' : 'false'}
              aria-label="Enable Click"
              aria-pressed={metronome.enabled}
              aria-disabled={!metronome.supported}
              disabled={!metronome.supported || metronomeBusy}
              onClick={() => { void handleToggleClick(); }}
              title={metronome.note ?? (metronome.enabled ? 'Click track on' : 'Click track off')}
              className={`inline-flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium rounded border transition-colors whitespace-nowrap ${
                metronome.enabled
                  ? 'border-sas-accent bg-sas-accent/20 text-sas-accent'
                  : 'border-sas-border bg-sas-panel text-sas-muted hover:text-sas-text hover:bg-sas-border/40'
              } ${metronome.supported ? '' : 'opacity-50 cursor-not-allowed'}`.trim()}
            >
              <span aria-hidden="true" className="text-[10px] leading-none">
                {metronome.enabled ? '●' : '○'}
              </span>
              <span>Enable Click</span>
            </button>
          )}
          {canRecord && (
            <button
              data-testid="recorder-record-button"
              onClick={handleRecordClick}
              className="px-2 py-0.5 text-xs font-semibold rounded border bg-red-600/20 border-red-600 text-red-400 hover:bg-red-600 hover:text-white"
            >
              ● Record
            </button>
          )}
          {isRecording && (
            <button
              data-testid="recorder-stop-button"
              onClick={handleStopClick}
              className="px-2 py-0.5 text-xs font-semibold rounded border bg-sas-panel border-sas-border text-sas-muted hover:bg-sas-border"
            >
              ■ Stop
            </button>
          )}
        </div>
      </div>

      {/* Platform input device readout (read-only — configured in Audio Routing) */}
      {!noPlatformInput && (
        <div className="text-[10px] text-sas-muted/60" data-testid="recorder-input-readout">
          Input: {platformInput.label}
        </div>
      )}

      {/* Live level meter: moves whenever the engine has the input open. */}
      {!noPlatformInput && (
        <div ref={meter.ref}>
          <LevelMeter
            peakDb={meterLevelDb}
            active={meterActive}
            clipped={meterClipped}
            onClearClip={handleClearClip}
            data-testid="recorder-live-meter"
          />
        </div>
      )}

      {/* Phase 8.10 — scrolling waveform during recording. The wave
          freezes when not recording so the user can see the last
          take's tail without it scrolling away. */}
      {(isRecording || meterActive) && (
        <div
          className="w-full h-12 rounded border border-sas-border bg-black/40"
          data-testid="recorder-scrolling-waveform-wrap"
        >
          <ScrollingWaveform
            getPeakDb={() => meterLevelDbRef.current}
            active={isRecording}
            className="w-full h-full"
            fillStyle={isRecording ? '#dc3545' : '#6af2c5'}
          />
        </div>
      )}

      {/* Take list — uses SDK TrackRow so takes look and behave like
          AI audio tracks: M/S/volume/pan/delete. Each take is a real
          audio track (created at session-finalize), so the same
          host calls back the engine. WaveformView in the contentSlot
          spans the full loop length so partial last chunks show a flat
          tail rather than being stretched to fill. */}
      {takes.length > 0 && (
        <div className="flex flex-col gap-1" data-testid="recorder-takes-list">
          {takes.map((take) => (
            <TrackRow
              key={take.trackId}
              track={{ id: take.trackId, name: take.label }}
              runtimeState={take.runtimeState}
              drawerOpen={take.drawerOpen}
              drawerTab="fx"
              accentColor="#FF6B6B"
              onMuteToggle={() => handleTakeMuteToggle(take.trackId)}
              onSoloToggle={() => handleTakeSoloToggle(take.trackId)}
              onVolumeChange={(vol) => handleTakeVolumeChange(take.trackId, vol)}
              onPanChange={(pan) => handleTakePanChange(take.trackId, pan)}
              onDelete={() => handleDeleteTake(take.trackId)}
              externalFxHost={host}
              onToggleFxDrawer={() => toggleTakeFxDrawer(take.trackId)}
              contentSlot={
                <div
                  data-testid="recorder-take-row"
                  className="flex flex-col gap-1 px-2 py-1 min-w-0"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <button
                      type="button"
                      data-testid="recorder-take-preview"
                      onClick={() => togglePreviewTake(take)}
                      disabled={isRecording || recorder.state === 'stopping'}
                      title={previewingTrackId === take.trackId ? 'Stop listening' : 'Listen to the recording by itself. To hear it in the scene, switch off its M.'}
                      className="shrink-0 w-6 h-6 rounded-full border border-sas-border flex items-center justify-center text-[11px] hover:border-sas-accent hover:text-sas-accent"
                    >
                      {previewingTrackId === take.trackId ? '■' : '▶'}
                    </button>
                    <span
                      className="w-24 truncate text-[10px] text-sas-muted shrink-0"
                      title={take.label}
                    >
                      {take.label}
                    </span>
                    <div className="flex-1 min-w-0 h-8">
                      <WaveformView
                        host={host}
                        filePath={take.filePath}
                        className="w-full h-8"
                        targetSamples={loopLengthSamples}
                      />
                    </div>
                    {take.peak && (
                      <span
                        data-testid="recorder-take-peak"
                        className={`shrink-0 px-1 py-0.5 rounded text-[9px] font-semibold tabular-nums ${
                          take.peak.clipped
                            ? 'bg-sas-danger text-white'
                            : take.peak.peakDb > -3
                              ? 'bg-yellow-500/30 text-yellow-300'
                              : 'bg-sas-panel text-sas-muted'
                        }`}
                        title={
                          take.peak.clipped
                            ? `CLIPPED — peak ${take.peak.peakDb.toFixed(1)} dBFS`
                            : `Peak ${take.peak.peakDb.toFixed(1)} dBFS`
                        }
                      >
                        {take.peak.clipped ? 'CLIP' : `${take.peak.peakDb.toFixed(0)}dB`}
                      </span>
                    )}
                  </div>
                  <OffsetScrubber
                    cuePoints={cuePoints}
                    offsetSamples={take.offsetSamples}
                    projectBpm={projectBpm}
                    onChange={(n) => handleTakeOffsetChange(take.trackId, n)}
                  />
                </div>
              }
            />
          ))}
        </div>
      )}

      {(error ?? recorder.error) && (
        <div className="text-[10px] text-sas-danger" data-testid="recorder-error">
          {error ?? `Recording did not work: ${recorder.error}`}
        </div>
      )}
    </div>
  );
};

export default RecorderPanel;
