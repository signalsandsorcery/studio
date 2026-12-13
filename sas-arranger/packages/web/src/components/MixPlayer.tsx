/**
 * The player for a DESKTOP arrangement's synced checkpoint (S-066): the real
 * mix when the desktop has uploaded its master, else the server preview —
 * and a badge that says which one you are hearing, because they differ by
 * design (plan §2: the preview has no bus FX). No feedback / duel controls:
 * the desktop owns this arrangement; the cloud's AI tools stay on cloud drafts.
 *
 * The playhead position is published through `positionStore` (seconds), so
 * the arrangement view below can follow the audio without re-rendering.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { computeBlockSpans, formatTime, type DraftDetail } from '@signalsandsorcery/arranger-contract';

import { usePeaks } from '../api';
import { bindingForDraft, rebindAfterError, type AudioBinding } from '../lib/audioBinding';
import { loopedTime, type LoopRegion } from '../lib/loopRegion';
import { playbackBadge } from '../lib/playback';
import type { PlaybackPositionStore } from '../lib/playbackPosition';
import { safePlay } from '../lib/safePlay';
import { Waveform } from './Waveform';

/** What the player needs: a desktop draft, or a shared mix (keyed by its token). */
export type PlayableMix = Pick<
  DraftDetail,
  | 'draft_id'
  | 'playback'
  | 'preview_status'
  | 'audio_url'
  | 'peaks_url'
  | 'duration_seconds'
  | 'master_report'
  | 'contract'
  | 'download_wav_url'
  | 'download_flac_url'
  | 'download_m4a_url'
>;

interface MixPlayerProps {
  draft: PlayableMix;
  positionStore: PlaybackPositionStore;
  /** The loop (S-177): playback wraps from its end back to its start — past the mix's own end too — and jumps into it when set. */
  loop?: Pick<LoopRegion, 'startSec' | 'endSec'> | null;
  /** The phone's top bar (S-197): just play / pause and the time — the same audio, loop and position. */
  compact?: boolean;
}

export function MixPlayer({ draft, positionStore, loop = null, compact = false }: MixPlayerProps): JSX.Element {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const badge = playbackBadge(draft);
  const peaks = usePeaks(draft.draft_id, draft.playback === 'server_preview' ? draft.peaks_url : undefined);
  const spans = useMemo(() => (draft.contract ? computeBlockSpans(draft.contract) : []), [draft.contract]);
  const duration = draft.duration_seconds ?? (spans.at(-1)?.endSec ?? 0);

  // <audio src> follows the draft (presigned urls rotate on every refetch).
  const [mediaErrored, setMediaErrored] = useState(false);
  const srcRef = useRef<AudioBinding | null>(null);
  const binding = bindingForDraft(srcRef.current, `${draft.draft_id}:${draft.playback ?? ''}`, draft.audio_url);
  srcRef.current = binding;
  useEffect(() => {
    if (!mediaErrored) return;
    const fresh = srcRef.current ? rebindAfterError(srcRef.current, draft.audio_url) : null;
    if (fresh) {
      srcRef.current = fresh;
      setMediaErrored(false);
    }
  }, [mediaErrored, draft.audio_url]);

  const loopRef = useRef(loop);
  loopRef.current = loop;
  // Setting a loop moves playback into it.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !loop) return;
    const next = loopedTime(audio.currentTime, loop);
    if (next !== audio.currentTime) {
      audio.currentTime = next;
      positionStore.set(next);
    }
  }, [loop?.startSec, loop?.endSec, positionStore]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    positionStore.set(0);
    let raf = 0;
    const tick = (): void => {
      const next = loopedTime(audio.currentTime, loopRef.current);
      if (next !== audio.currentTime) audio.currentTime = next;
      positionStore.set(next);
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
    // The mix ran out inside the loop (the loop ends at the arrangement's end): go round again.
    const onEnded = (): void => {
      const loop = loopRef.current;
      if (!loop) {
        onPause();
        return;
      }
      audio.currentTime = loop.startSec;
      positionStore.set(loop.startSec);
      void safePlay(audio);
    };
    const onError = (): void => setMediaErrored(true);
    audio.addEventListener('play', onPlay);
    audio.addEventListener('pause', onPause);
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('emptied', onPause);
    audio.addEventListener('error', onError);
    return () => {
      cancelAnimationFrame(raf);
      audio.removeEventListener('play', onPlay);
      audio.removeEventListener('pause', onPause);
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('emptied', onPause);
      audio.removeEventListener('error', onError);
    };
  }, [binding.draftId, positionStore]);

  // The m:ss readout changes once a second, so that is when it renders.
  useEffect(() => positionStore.subscribe((sec) => setElapsed((prev) => (Math.floor(prev) === Math.floor(sec) ? prev : sec))), [positionStore]);

  const toggle = (): void => {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) void safePlay(audio);
    else audio.pause();
  };
  const seek = (sec: number): void => {
    const audio = audioRef.current;
    if (audio) audio.currentTime = sec;
    positionStore.set(sec);
  };

  const download = draft.download_wav_url ?? draft.download_flac_url ?? draft.download_m4a_url;
  if (compact) {
    return (
      <span className="mix-player compact" data-playback={draft.playback ?? 'none'}>
        <button type="button" className="play-button" onClick={toggle} disabled={!binding.url} aria-label={playing ? 'Pause' : 'Play'}>
          {playing ? '❚❚' : '▶'}
        </button>
        <span className="time">{formatTime(elapsed)}</span>
        <audio ref={audioRef} src={binding.url} preload="metadata" />
      </span>
    );
  }
  return (
    <div className="player mix-player" data-playback={draft.playback ?? 'none'}>
      <p className={`mix-badge ${badge.kind}`} title={badge.detail ?? undefined}>
        <strong>{badge.label}</strong>
        {badge.detail && <span className="mix-badge-detail"> · {badge.detail}</span>}
      </p>
      {binding.url && (
        <>
          <Waveform peaks={peaks.data ?? null} spans={spans} durationSec={duration} positionStore={positionStore} onSeek={seek} />
          <div className="transport">
            <button className="play-button" onClick={toggle} aria-label={playing ? 'Pause' : 'Play'}>
              {playing ? '❚❚' : '▶'}
            </button>
            <div className="transport-info">
              <span className="time">
                {formatTime(elapsed)} / {formatTime(duration)}
              </span>
            </div>
            {download && (
              <a className="transport-side download-link" href={download}>
                Download {badge.kind === 'master' ? 'the mix' : 'the preview'}
              </a>
            )}
          </div>
        </>
      )}
      <audio ref={audioRef} src={binding.url} preload="metadata" />
    </div>
  );
}
