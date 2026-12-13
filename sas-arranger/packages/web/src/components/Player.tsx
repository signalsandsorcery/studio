/**
 * Draft player: <audio> transport + waveform + the feedback target row +
 * Media Session (lock-screen transport for the walking use case).
 *
 * Selection is EXPLICIT. The playhead says what is playing; the user says
 * what they are talking about, and the two are drawn differently on purpose —
 * a transition is two bars long, so a playhead-derived selection could never
 * hold still long enough to rate one. A CLICK on the waveform is explicit
 * too: it selects the section/seam under the mouse and brings the feedback
 * panel into view (lib/waveformAim.ts).
 *
 * The playhead is NOT React state: the rAF loop writes a subscription store
 * (lib/playbackPosition) and the canvases paint from it imperatively. The
 * only renders playback causes are the once-per-second time readout and a
 * block-boundary change of the playing chip — a 60 Hz setState here
 * reconciled this whole tree per frame and made phones choke.
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { computeBlockSpans, formatTime, type DraftDetail } from '@signalsandsorcery/arranger-contract';

import { useDuel, useDuelPick, useDuelSession, usePeaks, useStartDuel } from '../api';
import { IS_EMBEDDED, notifyComposeTransition } from '../embed';
import { bindingForDraft, rebindAfterError, type AudioBinding } from '../lib/audioBinding';
import {
  canPick,
  INITIAL_DUEL,
  nextDuelState,
  type DuelSide,
  type DuelWinner,
} from '../lib/duel';
import { createPlaybackPositionStore, type PlaybackPositionStore } from '../lib/playbackPosition';
import { safePlay } from '../lib/safePlay';
import {
  buildFeedbackTargets,
  parseTargetId,
  targetAtTime,
  SEAM_LEAD_IN_SEC,
  type FeedbackTarget,
  type SeamZoneKind,
} from '../lib/feedbackTargets';
import type { FeedbackCarry } from '../lib/feedbackCarryCopy';
import { cachedNote, type PendingItem, type PendingVerdict } from '../lib/pendingFeedback';
import { aimAtTime } from '../lib/waveformAim';
import { ArrangementGrid } from './ArrangementGrid';
import { DuelPanel } from './DuelPanel';
import { FeedbackPanel } from './FeedbackPanel';
import { Waveform, type WaveformAimWindow } from './Waveform';

/** The m:ss readout — the only component that re-renders as time passes. */
function TransportTime({
  store,
  durationSec,
}: {
  store: PlaybackPositionStore;
  durationSec: number;
}): JSX.Element {
  const [label, setLabel] = useState(() => formatTime(store.get()));
  useEffect(() => {
    const update = (sec: number): void => {
      const next = formatTime(sec);
      setLabel((prev) => (prev === next ? prev : next));
    };
    update(store.get());
    return store.subscribe(update);
  }, [store]);
  return (
    <span className="time">
      {label} / {formatTime(durationSec)}
    </span>
  );
}

/**
 * Transport icons as inline SVG, NOT the ▶/⏸ characters: Android routes
 * those code points through the platform emoji font (Samsung draws its
 * coloured squared-pause emoji inside the button), while desktop renders
 * them as text. currentColor paths look the same everywhere.
 */
function PlayGlyph(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M5.5 2.5 14 8l-8.5 5.5Z" fill="currentColor" />
    </svg>
  );
}
function PauseGlyph(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="3.6" y="2.5" width="3.2" height="11" fill="currentColor" />
      <rect x="9.2" y="2.5" width="3.2" height="11" fill="currentColor" />
    </svg>
  );
}

export interface PlayerProps {
  draft: DraftDetail;
  projectTitle: string;
  dispositions: Record<string, string>;
  /** Inherited verdicts report for child mixes (see feedbackCarryCopy). */
  carry?: FeedbackCarry | null;
  pending: PendingItem[];
  onStageVerdict: (target: FeedbackTarget, verdict: PendingVerdict) => void;
  onStageNote: (target: FeedbackTarget, note: string) => void;
  onRemovePending: (targetId: string) => void;
  onSubmit: () => void;
  submitting: boolean;
  submitError: string | null;
  onRemix: () => void;
  remixPending: boolean;
  /** Apply every standing duel winner on this draft as one child mix. */
  onApplyDuels: () => void;
  applyingDuels: boolean;
  /** Priors readback lines for the duel panel (P3); empty until duels accumulate. */
  duelHighlights?: string[];
}

export function Player({
  draft,
  projectTitle,
  dispositions,
  carry,
  pending,
  onStageVerdict,
  onStageNote,
  onRemovePending,
  onSubmit,
  submitting,
  submitError,
  onRemix,
  remixPending,
  onApplyDuels,
  applyingDuels,
  duelHighlights,
}: PlayerProps): JSX.Element {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const positionStore = useMemo(() => createPlaybackPositionStore(), []);
  const [playing, setPlaying] = useState(false);
  const [playingTargetId, setPlayingTargetId] = useState<string | null>(null);
  const [selectedTargetId, setSelectedTargetId] = useState<string | null>(null);
  // Seam selections can narrow to one zone of the handoff (tail/blend/head);
  // null = the whole handoff, which is also the only state sections have.
  const [selectedZone, setSelectedZone] = useState<SeamZoneKind | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  // The section duel session — a pure reducer (lib/duel.ts) that mirrors the
  // server's numbers and never counts on its own; wired up further down.
  const [duel, dispatchDuel] = useReducer(nextDuelState, INITIAL_DUEL);
  const peaks = usePeaks(draft.draft_id, draft.peaks_url);

  // <audio src> follows the DRAFT, not the rotating presigned url — the
  // rules (and why) live in lib/audioBinding.ts, where they are tested.
  const [mediaErrored, setMediaErrored] = useState(false);
  const srcRef = useRef<AudioBinding | null>(null);
  const binding = bindingForDraft(srcRef.current, draft.draft_id, draft.audio_url);
  srcRef.current = binding;
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const onError = (): void => setMediaErrored(true);
    audio.addEventListener('error', onError);
    return () => audio.removeEventListener('error', onError);
  }, []);
  useEffect(() => {
    if (!mediaErrored) return;
    const fresh = srcRef.current ? rebindAfterError(srcRef.current, draft.audio_url) : null;
    if (fresh) {
      srcRef.current = fresh;
      setMediaErrored(false); // re-render picks up the fresh url
    }
  }, [mediaErrored, draft.audio_url]);

  // Staged notes, read at SELECTION time only. Restoring the cached note is
  // keyed on the target changing, never on `pending` changing — `pending`
  // updates on every keystroke (each one stages), so an effect that also
  // depended on it would fight the cursor.
  const pendingRef = useRef(pending);
  pendingRef.current = pending;

  const spans = useMemo(
    () => (draft.contract ? computeBlockSpans(draft.contract) : []),
    [draft.contract]
  );
  const targets = useMemo(
    () => buildFeedbackTargets(draft.contract, spans),
    [draft.contract, spans]
  );
  const duration = draft.duration_seconds ?? (spans.at(-1)?.endSec ?? 0);
  const playingTarget = targets.find((target) => target.id === playingTargetId) ?? null;
  const selected = targets.find((target) => target.id === selectedTargetId) ?? null;

  // The playing chip (and the pill highlight) change on block boundaries —
  // every ~15-30 s — so that is the only cadence at which they may render.
  useEffect(() => {
    const update = (sec: number): void => {
      const id = targetAtTime(targets, sec)?.id ?? null;
      setPlayingTargetId((prev) => (prev === id ? prev : id));
    };
    update(positionStore.get());
    return positionStore.subscribe(update);
  }, [targets, positionStore]);

  // What the feedback is actually ABOUT: the selected target, narrowed to
  // the active zone when one is picked. A zone-narrowed seam stages under
  // the zone's own id ("seam_02:tail") and label ("end of A2"), so verdicts,
  // notes and the composed instruction all address the edge — never the
  // whole handoff by accident.
  const activeZone =
    selected && selectedZone
      ? (selected.zones?.find((zone) => zone.zone === selectedZone) ?? null)
      : null;
  const effective: FeedbackTarget | null =
    selected && activeZone
      ? {
          ...selected,
          id: activeZone.id,
          label: activeZone.label,
          startSec: activeZone.startSec,
          endSec: activeZone.endSec,
          seekSec: Math.max(0, activeZone.startSec - SEAM_LEAD_IN_SEC),
        }
      : selected;

  // A different mix is a different conversation — drop the aim, and the duel.
  useEffect(() => {
    setSelectedTargetId(null);
    setSelectedZone(null);
    setNoteDraft('');
    dispatchDuel({ type: 'RESET' });
  }, [draft.draft_id]);

  // Whatever put a target in focus — a pill, the staged list, a restored
  // draft — the note box shows what was already typed about THAT target.
  // Notes survive wandering off to audition something else and coming back.
  // Keyed by the EFFECTIVE id: "end of A2" keeps its own note, separate from
  // the whole handoff's.
  const effectiveId = effective?.id ?? null;
  useEffect(() => {
    setNoteDraft(cachedNote(pendingRef.current, effectiveId));
  }, [effectiveId, draft.draft_id]);

  // ---- Section duel -------------------------------------------------------
  // Clips play in the DuelPanel's own elements — the main <audio> above is
  // never touched by a duel; the two only ever pause each other.
  const { startDuel } = useStartDuel(
    (created) => dispatchDuel({ type: 'QUEUED', duel: created }),
    (error) => dispatchDuel({ type: 'FAIL', error: error.message })
  );
  const duelQuery = useDuel(duel.draftId, duel.duelId);
  const duelSessionQuery = useDuelSession(duel.draftId, duel.sectionId, duel.phase !== 'idle');
  const pickDuel = useDuelPick();
  useEffect(() => {
    if (duelQuery.data) dispatchDuel({ type: 'SYNC', duel: duelQuery.data, session: null });
  }, [duelQuery.data]);
  useEffect(() => {
    if (duelQuery.error) dispatchDuel({ type: 'FAIL', error: duelQuery.error.message });
  }, [duelQuery.error]);
  useEffect(() => {
    if (duelSessionQuery.data) {
      dispatchDuel({ type: 'SYNC', duel: null, session: duelSessionQuery.data.session });
    }
  }, [duelSessionQuery.data]);

  const onDuel = (): void => {
    if (!effective || effective.kind !== 'section') return;
    dispatchDuel({
      type: 'START',
      draftId: draft.draft_id,
      sectionId: effective.id,
      sectionLabel: effective.label,
    });
    startDuel(draft.draft_id, effective.id);
  };
  /** Skip / keep duelling / try again: another pair, no pick posted. */
  const onDuelContinue = (): void => {
    if (!duel.draftId || !duel.sectionId) return;
    dispatchDuel({ type: 'CONTINUE' });
    startDuel(duel.draftId, duel.sectionId, duel.vary);
  };
  const onDuelPick = async (winner: DuelWinner): Promise<void> => {
    if (!canPick(duel) || !duel.draftId || !duel.duelId) return;
    dispatchDuel({ type: 'PICK', winner });
    try {
      const result = await pickDuel(duel.draftId, duel.duelId, winner, duel.vary);
      dispatchDuel({ type: 'SYNC', duel: result.duel, session: result.session });
      dispatchDuel({ type: 'NEXT', duel: result.next });
    } catch (error: unknown) {
      dispatchDuel({
        type: 'FAIL',
        error: error instanceof Error ? error.message : 'Could not record the pick',
      });
    }
  };
  /** A clip starting takes the floor from the mix; its pause just clears the state. */
  const onDuelListen = useCallback((side: DuelSide, isPlaying: boolean): void => {
    if (isPlaying) audioRef.current?.pause();
    dispatchDuel({ type: 'LISTEN', side, playing: isPlaying });
  }, []);
  const duelActiveHere =
    duel.phase !== 'idle' && duel.sectionId === effective?.id && duel.draftId === draft.draft_id;

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    positionStore.set(0); // new draft, new src — the element rewinds itself
    let raf = 0;
    const tick = (): void => {
      positionStore.set(audio.currentTime);
      raf = requestAnimationFrame(tick);
    };
    const onPlay = (): void => {
      setPlaying(true);
      raf = requestAnimationFrame(tick);
    };
    const onPause = (): void => {
      setPlaying(false);
      cancelAnimationFrame(raf);
      positionStore.set(audio.currentTime);
    };
    audio.addEventListener('play', onPlay);
    audio.addEventListener('pause', onPause);
    audio.addEventListener('ended', onPause);
    // A src swap mid-play (draft switch) stops the element WITHOUT a pause
    // event — 'emptied' is what actually fires.
    audio.addEventListener('emptied', onPause);
    return () => {
      cancelAnimationFrame(raf);
      audio.removeEventListener('play', onPlay);
      audio.removeEventListener('pause', onPause);
      audio.removeEventListener('ended', onPause);
      audio.removeEventListener('emptied', onPause);
    };
  }, [draft.draft_id, positionStore]);

  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: `Arrangement draft ${draft.draft_id.slice(0, 8)}`,
      artist: projectTitle,
      album: 'Signals & Sorcery Arranger',
    });
    const audio = audioRef.current;
    navigator.mediaSession.setActionHandler('play', () => {
      if (audio) void safePlay(audio);
    });
    navigator.mediaSession.setActionHandler('pause', () => audio?.pause());
    return () => {
      navigator.mediaSession.setActionHandler('play', null);
      navigator.mediaSession.setActionHandler('pause', null);
    };
  }, [draft.draft_id, projectTitle]);

  const toggle = (): void => {
    const audio = audioRef.current;
    if (!audio) return;
    // safePlay: a pause() before the play promise settles (tap-tap while
    // buffering) is normal, not an unhandled rejection.
    if (audio.paused) void safePlay(audio);
    else audio.pause();
  };

  const seek = useCallback(
    (sec: number): void => {
      const audio = audioRef.current;
      if (!audio) return;
      audio.currentTime = sec;
      positionStore.set(sec);
    },
    [positionStore]
  );

  /** Selecting a target also parks the playhead on it — aim and audition together. */
  const selectTarget = (target: FeedbackTarget): void => {
    setSelectedTargetId(target.id);
    setSelectedZone(null);
    seek(target.seekSec);
  };

  /**
   * Narrow (or widen) the aim within the selected seam. Parks the playhead
   * just ahead of the zone so the ear lands on what the aim now means.
   */
  const selectZone = (zone: SeamZoneKind | null): void => {
    setSelectedZone(zone);
    if (!selected) return;
    const zoneTarget = zone ? selected.zones?.find((z) => z.zone === zone) : null;
    seek(zoneTarget ? Math.max(0, zoneTarget.startSec - SEAM_LEAD_IN_SEC) : selected.seekSec);
  };

  /** Zone-qualified ids ("seam_02:tail") re-select the seam AND its zone. */
  const selectById = (targetId: string): void => {
    const { baseId, zone } = parseTargetId(targetId);
    const target = targets.find((t) => t.id === baseId);
    if (!target) return;
    setSelectedTargetId(target.id);
    setSelectedZone(zone);
    const zoneTarget = zone ? target.zones?.find((z) => z.zone === zone) : null;
    seek(zoneTarget ? Math.max(0, zoneTarget.startSec - SEAM_LEAD_IN_SEC) : target.seekSec);
  };

  // Stable identities so the memoized Waveform skips the renders this tree
  // still has (note keystrokes stage feedback state on every key).
  const waveformSelection = useMemo(
    () =>
      selected
        ? {
            startSec: selected.startSec,
            endSec: selected.endSec,
            kind: selected.kind,
            label: selected.label,
            zones: selected.zones?.map((zone) => ({
              startSec: zone.startSec,
              endSec: zone.endSec,
              label: zone.label,
              active: zone.zone === selectedZone,
            })),
          }
        : null,
    [selected, selectedZone]
  );
  const onZoneClick = useCallback(
    (index: number) => {
      const zone = selected?.zones?.[index];
      if (zone) setSelectedZone(zone.zone);
    },
    [selected]
  );

  // Waveform click outside a zone: aim at whatever is under the mouse and
  // bring the panel into view. The playhead lands where the click was (the
  // Waveform seeks right after), not at the target's lead-in — the user
  // pointed at a spot. 'nearest' scrolls only when the panel is off-screen.
  const onAim = useCallback(
    (sec: number) => {
      const aim = aimAtTime(targets, sec);
      if (!aim) return;
      setSelectedTargetId(aim.target.id);
      setSelectedZone(null);
      requestAnimationFrame(() =>
        panelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      );
    },
    [targets]
  );
  const aimWindowAt = useCallback(
    (sec: number): WaveformAimWindow | null => {
      const aim = aimAtTime(targets, sec);
      return aim
        ? { startSec: aim.startSec, endSec: aim.endSec, kind: aim.target.kind, label: aim.target.label }
        : null;
    },
    [targets]
  );

  return (
    <div className="player">
      <audio ref={audioRef} src={binding.url} preload="metadata" />
      <Waveform
        peaks={peaks.data ?? null}
        spans={spans}
        durationSec={duration}
        positionStore={positionStore}
        onSeek={seek}
        selection={waveformSelection}
        onZoneClick={onZoneClick}
        onAim={onAim}
        aimWindowAt={aimWindowAt}
      />
      <div className="transport">
        <button className="play-button" onClick={toggle} aria-label={playing ? 'Pause' : 'Play'}>
          {playing ? <PauseGlyph /> : <PlayGlyph />}
        </button>
        <div className="transport-info">
          <TransportTime store={positionStore} durationSec={duration} />
          {playingTarget && (
            <span className={`block-chip ${playingTarget.kind}`}>
              <PlayGlyph /> {playingTarget.label}
              {playingTarget.lengthBars !== null ? ` · ${playingTarget.lengthBars} bars` : ''}
            </span>
          )}
        </div>
        <span className="transport-side">
          <span className="draft-meta">
            {draft.lufs != null ? `${draft.lufs.toFixed(1)} LUFS` : ''}
          </span>
          {/* "Take this mix with you" — the presigned urls carry an
              attachment disposition, so these are plain anchors: tap = save,
              named {project}-{draft8}.wav/.m4a. WAV = the full-quality
              master; M4A = the small file this player streams. */}
          {draft.download_wav_url && (
            <a
              className="download-link"
              href={draft.download_wav_url}
              title="Download the full-quality WAV master of this mix"
            >
              ↓ WAV
            </a>
          )}
          {draft.download_m4a_url && (
            <a
              className="download-link"
              href={draft.download_m4a_url}
              title="Download the compressed M4A (small, phone-friendly)"
            >
              ↓ M4A
            </a>
          )}
        </span>
      </div>

      {/* Sections and the transitions between them, as one row of equals.
          With something selected the row dims everything else, so the pill,
          the waveform spotlight and the panel below all point at one thing. */}
      <div
        className={`targets-row ${selectedTargetId ? 'has-selection' : ''}`}
        role="listbox"
        aria-label="Feedback targets"
      >
        {targets.map((target) => {
          // Zone feedback ("seam_02:tail") marks its parent seam pill — the
          // pill is the only row-level anchor a zone has.
          const idsHere = [target.id, `${target.id}:tail`, `${target.id}:head`];
          const disposition = dispositions[target.id];
          const rerollHere = idsHere.some((id) => dispositions[id] === 'reroll');
          const staged = pending.find((item) => idsHere.includes(item.targetId));
          const remixDispositions = draft.contract?.remix?.dispositions;
          const rerolledHere = idsHere.some((id) => remixDispositions?.[id] === 'reroll');
          return (
            <button
              key={target.id}
              role="option"
              aria-selected={selectedTargetId === target.id}
              className={[
                'target-pill',
                target.kind,
                selectedTargetId === target.id ? 'selected' : '',
                playingTarget?.id === target.id ? 'playing' : '',
                staged ? 'staged' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              title={
                target.kind === 'seam'
                  ? `${target.label} — the transition between these sections`
                  : `${target.label}${target.lengthBars ? ` · ${target.lengthBars} bars` : ''}`
              }
              onClick={() => selectTarget(target)}
            >
              {target.kind === 'seam' ? <span className="pill-kind">⇄</span> : null}
              <span className="pill-label">{target.label}</span>
              {disposition === 'lock' ? <span className="pill-mark">🔒</span> : null}
              {rerollHere ? <span className="pill-mark">👎</span> : null}
              {rerolledHere ? <span className="pill-mark">🎲</span> : null}
              {staged?.verdict ? <span className="pill-mark staged-mark">•</span> : null}
              {staged?.note ? <span className="pill-mark staged-mark">✎</span> : null}
            </button>
          );
        })}
      </div>

      <div ref={panelRef} className="feedback-anchor">
      <FeedbackPanel
        selected={effective}
        zones={selected?.zones}
        selectedZone={selectedZone}
        onZoneChange={selectZone}
        pending={pending}
        dispositions={dispositions}
        carry={carry}
        noteDraft={noteDraft}
        onNoteDraftChange={(text) => {
          setNoteDraft(text);
          if (effective) onStageNote(effective, text);
        }}
        onVerdict={(verdict) => effective && onStageVerdict(effective, verdict)}
        onSelectTarget={selectById}
        onRemovePending={(targetId) => {
          onRemovePending(targetId);
          if (effective?.id === targetId) setNoteDraft('');
        }}
        onSubmit={onSubmit}
        submitting={submitting}
        submitError={submitError}
        onRemix={onRemix}
        remixPending={remixPending}
        onComposeTransition={
          IS_EMBEDDED && selected?.kind === 'seam' && selected.fromSceneId && selected.toSceneId
            ? () =>
                notifyComposeTransition({
                  fromSceneId: selected.fromSceneId as string,
                  toSceneId: selected.toSceneId as string,
                  seamLabel: selected.label,
                })
            : undefined
        }
        onDuel={effective?.kind === 'section' && !duelActiveHere ? onDuel : undefined}
        duelSlot={
          duel.phase !== 'idle' ? (
            <DuelPanel
              state={duel}
              duel={duelQuery.data ?? null}
              session={duelSessionQuery.data?.session ?? null}
              onListen={onDuelListen}
              onPick={(winner) => void onDuelPick(winner)}
              onSkip={onDuelContinue}
              onContinue={onDuelContinue}
              onApply={onApplyDuels}
              onClose={() => dispatchDuel({ type: 'RESET' })}
              applying={applyingDuels}
              mainPlaying={playing}
              highlights={duelHighlights}
              onVary={(vary) => dispatchDuel({ type: 'SET_VARY', vary })}
            />
          ) : null
        }
      />
      </div>

      <ArrangementGrid contract={draft.contract} positionStore={positionStore} durationSec={duration} />
    </div>
  );
}
