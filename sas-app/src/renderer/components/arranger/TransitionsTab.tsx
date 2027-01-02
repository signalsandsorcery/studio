/**
 * The Transitions tab of the Arranger: every way from one scene of the song to another. For each: the kinds that suit the two
 * scenes, have one made, listen to what came, and choose one or none for the song file.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';

import { changedWishes } from '../../../shared/sasplay/changed-transitions';
import { isBrowserShimActive } from '../../services/browserModeAuth';
import { subscribeCoreDocumentReload, windowDomainEvents } from '../../utils/core-document-reload';
import type { TransitionType } from '../../../shared/sasplay/song-bridge';
import type { SceneTransitions, TransitionPair, TransitionPairList, TransitionWish } from '../../../shared/types/song-transitions.types';
import { plainError } from '../../../shared/plain-error';
import { useKeptFocus } from '../../hooks/useKeptFocus';
import { ArcaneSpinner } from '../ArcaneSpinner';

type RowKind = TransitionType | 'fade';
const KINDS: Record<TransitionType, string> = { inpaint: 'Inpaint', 'drum-fill': 'Drum fill', riser: 'Riser', 'filter-sweep': 'Filter sweep', breakdown: 'Breakdown' };
const INTRO_KINDS: Record<TransitionType, string> = { inpaint: 'Inpaint intro', riser: 'Swell in', 'drum-fill': 'Pickup fill', 'filter-sweep': 'Sweep in', breakdown: 'Breakdown in' };
const OUTRO_KINDS: Record<TransitionType, string> = { inpaint: 'Inpaint outro', breakdown: 'Breakdown out', 'filter-sweep': 'Sweep out', riser: 'Swell out', 'drum-fill': 'Fill out' };
const isEndEdge = (edge?: TransitionPair['edge']): edge is 'intro' | 'outro' => edge === 'intro' || edge === 'outro';
const fadeOptionLabel = (edge?: TransitionPair['edge']): string => (edge === 'intro' ? 'Fade in (default)' : 'Fade out (default)');
const kindLabel = (kind: TransitionType, edge?: TransitionPair['edge']): string =>
  edge === 'intro' ? INTRO_KINDS[kind] : edge === 'outro' ? OUTRO_KINDS[kind] : KINDS[kind];
const kindsForEdge = (edge?: TransitionPair['edge']): readonly TransitionType[] =>
  edge === 'intro'
    ? ['inpaint', 'riser', 'drum-fill', 'filter-sweep']
    : edge === 'outro'
      ? ['inpaint', 'breakdown', 'filter-sweep']
      : (Object.keys(KINDS) as TransitionType[]);
const BUTTON = 'min-h-[36px] sm:min-h-0 px-2 py-1 rounded text-[11px] border border-sas-border text-sas-text hover:border-sas-accent disabled:opacity-40 whitespace-nowrap touch-manipulation';
const BUTTON_ACTIVE = 'min-h-[36px] sm:min-h-0 px-2 py-1 rounded text-[11px] border border-sas-accent text-sas-accent bg-sas-accent/10 hover:border-sas-accent disabled:opacity-40 whitespace-nowrap touch-manipulation';
/** One is being made: it cannot be pressed, and is not dimmed, as its spinner is what to look at. */
const BUTTON_WORKING = 'inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 px-2 py-1 rounded text-[11px] border border-sas-accent/60 text-sas-accent bg-sas-accent/10 whitespace-nowrap touch-manipulation';
const SELECT = 'min-h-[36px] sm:min-h-0 px-1 py-1 text-base sm:text-[11px] bg-sas-panel-alt border border-sas-border rounded-sm text-sas-text touch-manipulation';
const bars = (count: number): string => `${count} ${count === 1 ? 'bar' : 'bars'}`;
/** The kind and the length that its row shows: Inpaint by default between scenes; Fade in / Fade out by default for intros & outros. */
function shownWish(
  { proposals, bars: possible, edge, chosen, made }: TransitionPair,
  picked: { type?: RowKind; bars?: number } = {},
): { selectedKind: RowKind; type: TransitionType; usable: number[]; length: number | undefined } {
  const chosenMadeType = made.find(({ id }) => chosen.includes(id))?.type;
  const defaultBetween: TransitionType = proposals.some((one) => one.type === 'inpaint')
    ? 'inpaint'
    : (proposals[0]?.type ?? 'inpaint');
  const selectedKind: RowKind = picked.type
    ?? (isEndEdge(edge) ? (chosenMadeType ?? 'fade') : defaultBetween);
  const type: TransitionType = selectedKind === 'fade'
    ? (proposals.some((one) => one.type === 'inpaint') ? 'inpaint' : (proposals[0]?.type ?? 'inpaint'))
    : selectedKind;
  const usable = possible.filter((count) => type !== 'breakdown' || count > 1);
  const defaultBars = edge === 'outro' || (type === 'inpaint' && edge !== 'intro') ? 4 : 2;
  const wished = picked.bars ?? proposals.find((one) => one.type === type)?.bars ?? defaultBars;
  return { selectedKind, type, usable, length: usable.includes(wished) ? wished : usable[0] };
}
const isMissing = ({ blocked, made }: TransitionPair): boolean => !blocked && made.length === 0;

interface ListenProps {
  transitions: SceneTransitions;
  option: string;
  bridgeBars: number;
  edgeMode?: TransitionPair['edge'];
  label: string;
  auditionSummary: string;
  active: boolean;
  onActiveChange(active: boolean): void;
  onStopScenePlayback(): void;
  onProblem(error: string): void;
}

const WAVE_COLUMNS = 56;
const DEFAULT_PEAKS = Array.from({ length: WAVE_COLUMNS }, (_, i) => 0.28 + 0.22 * Math.sin(i * 0.45));

function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

/** Extract normalized peak columns + duration from a 48 kHz 16-bit stereo WAV audition buffer. */
function analyzeAuditionWav(bytes: Uint8Array): { peaks: number[]; durationSec: number } {
  if (bytes.byteLength <= 44 + WAVE_COLUMNS * 4) {
    return { peaks: DEFAULT_PEAKS, durationSec: 0 };
  }
  const pcmBytes = bytes.byteLength - 44;
  const totalFrames = Math.floor(pcmBytes / 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset + 44, totalFrames * 4);
  const framesPerCol = Math.max(1, Math.floor(totalFrames / WAVE_COLUMNS));
  const stride = Math.max(1, Math.floor(framesPerCol / 64));
  const raw: number[] = [];
  let maxPeak = 1e-4;
  for (let col = 0; col < WAVE_COLUMNS; col += 1) {
    const start = col * framesPerCol;
    const end = col === WAVE_COLUMNS - 1 ? totalFrames : Math.min(totalFrames, start + framesPerCol);
    let peak = 0;
    for (let f = start; f < end; f += stride) {
      const l = Math.abs(view.getInt16(f * 4, true));
      const r = Math.abs(view.getInt16(f * 4 + 2, true));
      if (l > peak) peak = l;
      if (r > peak) peak = r;
    }
    const norm = peak / 32768;
    raw.push(norm);
    if (norm > maxPeak) maxPeak = norm;
  }
  return {
    peaks: raw.map((v) => Math.max(0.12, Math.min(1, v / maxPeak))),
    durationSec: totalFrames / 48_000,
  };
}

/** Previews the transition with 2 bars before and 2 bars after using a single active player. */
const Listen: React.FC<ListenProps> = ({
  transitions,
  option,
  bridgeBars,
  edgeMode = 'between',
  label,
  auditionSummary,
  active,
  onActiveChange,
  onStopScenePlayback,
  onProblem,
}) => {
  const [url, setUrl] = useState<string>();
  const [peaks, setPeaks] = useState<readonly number[]>(DEFAULT_PEAKS);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [muted, setMuted] = useState(false);
  const [loading, setLoading] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [needsTap, setNeedsTap] = useState(false);
  const mounted = useRef(true);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const pendingPlayRef = useRef(false);
  const startedAtRef = useRef(0);
  const urlRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (urlRef.current) {
        URL.revokeObjectURL(urlRef.current);
        urlRef.current = undefined;
      }
    };
  }, []);

  const stopScenePlayback = useCallback((): void => {
    onStopScenePlayback();
  }, [onStopScenePlayback]);

  const playAudio = useCallback((): void => {
    const audio = audioRef.current;
    if (!audio) return;
    stopScenePlayback();
    startedAtRef.current = Date.now();
    try {
      const result = audio.play?.();
      if (result && typeof result.then === 'function') {
        result.then(
          () => {
            if (!mounted.current) return;
            setPlaying(true);
            setNeedsTap(false);
          },
          () => {
            if (!mounted.current) return;
            setPlaying(false);
            setNeedsTap(true);
          },
        );
      } else {
        setPlaying(true);
        setNeedsTap(false);
      }
    } catch {
      setPlaying(false);
      setNeedsTap(true);
    }
  }, [stopScenePlayback]);

  useEffect(() => {
    if (!active) {
      pendingPlayRef.current = false;
      const audio = audioRef.current;
      if (audio && !audio.paused) audio.pause?.();
      setPlaying(false);
      setNeedsTap(false);
    }
  }, [active]);

  useEffect(() => {
    if (url && active && pendingPlayRef.current) {
      pendingPlayRef.current = false;
      playAudio();
    }
  }, [url, active, playAudio]);

  const toggle = async (): Promise<void> => {
    if (playing) {
      // Ignore Android Chrome duplicate/ghost clicks immediately after playback starts.
      if (Date.now() - startedAtRef.current < 350) return;
      const audio = audioRef.current;
      if (audio) {
        audio.pause?.();
        try { audio.currentTime = 0; } catch { /* ignore unseekable mock */ }
      }
      setPlaying(false);
      setNeedsTap(false);
      onActiveChange(false);
      return;
    }
    if (url) {
      onActiveChange(true);
      const audio = audioRef.current;
      if (audio) {
        try { audio.currentTime = 0; } catch { /* ignore unseekable mock */ }
      }
      playAudio();
      return;
    }
    setLoading(true);
    setNeedsTap(false);
    pendingPlayRef.current = true;
    onActiveChange(true);
    const reply = await transitions.sound(option);
    if (!mounted.current) return;
    setLoading(false);
    if (reply.ok) {
      const analyzed = analyzeAuditionWav(reply.data);
      const nextUrl = URL.createObjectURL(new Blob([reply.data], { type: 'audio/wav' }));
      if (urlRef.current && urlRef.current !== nextUrl) URL.revokeObjectURL(urlRef.current);
      urlRef.current = nextUrl;
      setPeaks(analyzed.peaks);
      setCurrentTime(0);
      if (analyzed.durationSec > 0) setDuration(analyzed.durationSec);
      setUrl(nextUrl);
    } else {
      pendingPlayRef.current = false;
      onActiveChange(false);
      onProblem(plainError(reply.error, 'This transition cannot be played. Make another one.'));
    }
  };

  const toggleInlinePlay = (): void => {
    const audio = audioRef.current;
    if (!audio) return;
    if (playing) {
      if (Date.now() - startedAtRef.current < 350) return;
      audio.pause?.();
      setPlaying(false);
      onActiveChange(false);
      return;
    }
    if (duration > 0 && currentTime >= duration - 0.05) {
      try { audio.currentTime = 0; } catch { /* ignore unseekable mock */ }
      setCurrentTime(0);
    }
    onActiveChange(true);
    playAudio();
  };

  const handleSeek = (nextSec: number): void => {
    const clamped = Math.max(0, Math.min(duration || 0, nextSec));
    setCurrentTime(clamped);
    const audio = audioRef.current;
    if (audio) {
      try { audio.currentTime = clamped; } catch { /* ignore unseekable mock */ }
    }
  };

  const toggleMute = (): void => {
    const next = !muted;
    setMuted(next);
    if (audioRef.current) audioRef.current.muted = next;
  };

  const totalAuditionBars = edgeMode === 'intro' || edgeMode === 'outro'
    ? Math.max(3, 2 + bridgeBars)
    : Math.max(5, 4 + bridgeBars);
  const bridgeLeftPct = edgeMode === 'intro'
    ? 0
    : (2 / totalAuditionBars) * 100;
  const bridgeWidthPct = (bridgeBars / totalAuditionBars) * 100;
  const progressRatio = duration > 0 ? Math.max(0, Math.min(1, currentTime / duration)) : 0;

  return (
    <>
      <button
        type="button"
        className={playing ? BUTTON_ACTIVE : BUTTON}
        data-testid="transition-listen"
        aria-label={label}
        aria-pressed={playing}
        disabled={loading}
        onClick={(): void => void toggle()}
      >
        {loading ? 'Loading…' : playing ? '■ Stop' : '▶ Preview'}
      </button>
      {needsTap && (
        <span className="basis-full text-[11px] text-sas-brass" data-testid="transition-preview-hint">
          Tap ▶ on the player below to start playback.
        </span>
      )}
      {url && (
        <div className="order-last basis-full w-full mt-1.5 pt-1.5 border-t border-sas-border/40" data-testid="transition-preview-player">
          {(active || playing) && (
            <p className="text-[10px] font-mono text-sas-accent/90 mb-1" data-testid="transition-audition-context">
              {auditionSummary}
            </p>
          )}
          <div className="flex items-center gap-2 px-2 py-1.5 rounded bg-sas-panel-alt border border-sas-border">
            <button
              type="button"
              className={`inline-flex items-center justify-center w-7 h-7 sm:w-6 sm:h-6 rounded text-[10px] border shrink-0 touch-manipulation transition-colors ${
                playing
                  ? 'border-sas-accent text-sas-accent bg-sas-accent/15'
                  : 'border-sas-border text-sas-text hover:border-sas-accent hover:text-sas-accent bg-sas-bg/60'
              }`}
              data-testid="transition-preview-toggle"
              aria-label={playing ? `Pause ${label}` : `Play ${label}`}
              aria-pressed={playing}
              onClick={toggleInlinePlay}
            >
              {playing ? '❚❚' : '▶'}
            </button>
            <span
              className="text-[11px] font-mono tabular-nums text-sas-muted shrink-0 select-none"
              data-testid="transition-preview-time"
            >
              {formatClock(currentTime)} / {formatClock(duration)}
            </span>
            <div className="relative flex-1 h-7 sm:h-6 rounded-sm bg-sas-bg/90 border border-sas-border/80 overflow-hidden">
              <div
                className="pointer-events-none absolute inset-y-0 bg-sas-accent/10 border-x border-sas-accent/35"
                style={{ left: `${bridgeLeftPct}%`, width: `${bridgeWidthPct}%` }}
                title={`Transition (${bars(bridgeBars)})`}
              />
              <div className="pointer-events-none absolute inset-0 flex items-center gap-[1.5px] px-1">
                {peaks.map((peak, idx) => {
                  const colPos = (idx + 0.5) / peaks.length;
                  const isPlayed = progressRatio > 0 && colPos <= progressRatio;
                  const inBridge = colPos * 100 >= bridgeLeftPct && colPos * 100 <= bridgeLeftPct + bridgeWidthPct;
                  return (
                    <span
                      key={idx}
                      className={`flex-1 rounded-[1px] transition-colors ${
                        isPlayed
                          ? 'bg-sas-accent'
                          : inBridge
                            ? 'bg-sas-accent/40'
                            : 'bg-sas-muted/30'
                      }`}
                      style={{ height: `${Math.round(peak * 82)}%` }}
                    />
                  );
                })}
              </div>
              <div
                className="pointer-events-none absolute inset-y-0 w-[1.5px] bg-sas-accent shadow-[0_0_6px_rgba(224,169,88,0.75)]"
                style={{ left: `${progressRatio * 100}%` }}
              />
              <input
                type="range"
                min={0}
                max={duration > 0 ? duration : 1}
                step={0.01}
                value={Math.min(currentTime, duration > 0 ? duration : 1)}
                aria-label={`Seek ${label}`}
                data-testid="transition-preview-seek"
                className="absolute inset-0 w-full h-full opacity-0 cursor-pointer touch-manipulation"
                onChange={(e): void => handleSeek(Number(e.target.value))}
              />
            </div>
            <button
              type="button"
              className={`inline-flex items-center justify-center w-7 h-7 sm:w-6 sm:h-6 rounded border shrink-0 touch-manipulation transition-colors ${
                muted
                  ? 'border-sas-accent/60 text-sas-accent bg-sas-accent/10'
                  : 'border-transparent text-sas-muted hover:text-sas-text hover:border-sas-border'
              }`}
              data-testid="transition-preview-mute"
              aria-label={muted ? `Unmute ${label}` : `Mute ${label}`}
              aria-pressed={muted}
              onClick={toggleMute}
            >
              {muted ? (
                <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M2.5 6h2.6L8.5 3v10L5.1 10H2.5z" />
                  <path d="M11 6l3 4M14 6l-3 4" />
                </svg>
              ) : (
                <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M2.5 6h2.6L8.5 3v10L5.1 10H2.5z" />
                  <path d="M11 5.5a3.5 3.5 0 0 1 0 5M12.8 3.8a6 6 0 0 1 0 8.4" />
                </svg>
              )}
            </button>
          </div>
          <audio
            ref={audioRef}
            preload="auto"
            src={url}
            muted={muted}
            aria-label={label}
            className="sr-only"
            onLoadedMetadata={(): void => {
              const d = audioRef.current?.duration ?? 0;
              if (Number.isFinite(d) && d > 0) setDuration(d);
            }}
            onDurationChange={(): void => {
              const d = audioRef.current?.duration ?? 0;
              if (Number.isFinite(d) && d > 0) setDuration(d);
            }}
            onTimeUpdate={(): void => {
              const t = audioRef.current?.currentTime ?? 0;
              if (Number.isFinite(t)) setCurrentTime(t);
            }}
            onPlay={(): void => {
              setPlaying(true);
              setNeedsTap(false);
              if (!active) onActiveChange(true);
            }}
            onPause={(): void => {
              // Scrubbing the seek bar can emit a transient pause event on mobile browsers.
              if (audioRef.current?.seeking) return;
              setPlaying(false);
              if (active) onActiveChange(false);
            }}
            onEnded={(): void => {
              setPlaying(false);
              setCurrentTime(0);
              onActiveChange(false);
            }}
          />
        </div>
      )}
    </>
  );
};

export interface TransitionsTabProps {
  transitions: SceneTransitions;
  boundProjectId: string;
  /** Changes with the arrangement: the ways are read again. */
  arrangement: unknown;
  /** Nested Minstrel publish & export actions for Mobile Lab (< 640px). */
  canExport?: boolean;
  onPublish?: () => void;
  onExport?: () => void;
  /** Reports transition readiness to the parent header (used on Desktop Web Lab). */
  onSummaryChange?: (summary: { pairs: number; chosen: number; busy: boolean }) => void;
  /** Stops deck playback and releases AudioFocus before previewing/generating transitions. */
  onStopScenePlayback?: () => void;
  /** Return to the Composer view (shown on mobile empty states). */
  onShowComposer?: () => void;
  /** Puts the scenes that are not arranged yet on the timeline. Without: there is nothing to arrange. */
  onArrangeScenes?: () => void;
}

export const TransitionsTab: React.FC<TransitionsTabProps> = ({
  transitions,
  boundProjectId,
  arrangement,
  canExport = false,
  onPublish,
  onExport,
  onSummaryChange,
  onStopScenePlayback,
  onShowComposer,
  onArrangeScenes,
}) => {
  const stopScenePlayback = useCallback((): void => {
    if (onStopScenePlayback) {
      onStopScenePlayback();
      return;
    }
    void Promise.resolve(window.electronAPI?.deck?.stopAll?.()).then(() => window.electronAPI?.deck?.releaseAudioFocus?.());
  }, [onStopScenePlayback]);
  const [list, setList] = useState<TransitionPairList | null>(null);
  const [wishes, setWishes] = useState<Record<string, { type?: RowKind; bars?: number }>>({});
  /** The ways one is being made for, whoever asked: by this tab before it was closed, or by a command, too. */
  const [told, setTold] = useState<ReadonlySet<string>>(() => new Set());
  const lastTold = useRef<ReadonlySet<string> | null>(null);
  /** Pressed here: the row says so at once. */
  const [pressed, setPressed] = useState<ReadonlySet<string>>(() => new Set());
  const [messages, setMessages] = useState<Record<string, string>>({});
  const making = new Set([...told, ...pressed]);
  const busy = making.size > 0;
  /** What was pressed and waits for a yes, as it uses up the day. */
  const [asking, setAsking] = useState<'all' | 'missing' | 'changed' | 'ends-all' | 'ends-missing' | 'left' | null>(null);
  /** The last press for several that did not make them all: what it asked for, and what was there before it. */
  const [broken, setBroken] = useState<{ wishes: TransitionWish[]; before: ReadonlySet<string> } | null>(null);
  const [endsOpen, setEndsOpen] = useState(false);
  /** What went wrong, by its way; under '' what is about no single one. */
  const [problems, setProblems] = useState<Record<string, string>>({});
  const setProblem = useCallback((pair: string | null, error: string | null): void => {
    setProblems(({ [pair ?? '']: _, ...others }) => (error === null ? others : { ...others, [pair ?? '']: error }));
  }, []);
  const [activePreviewId, setActivePreviewId] = useState<string | null>(null);
  const [freshIds, setFreshIds] = useState<ReadonlySet<string>>(() => new Set());
  const area = useRef<HTMLDivElement>(null);
  useKeptFocus(area);
  /** What was made last, for who does not see the list. */
  const [madeWords, setMadeWords] = useState('');
  const askedKey = (event: React.KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    setAsking(null);
  };
  const mounted = useRef(true);
  /** Counts the questions, so that the answer to an older one does not undo a newer one. */
  const asked = useRef(0);

  const show = useCallback(async (question: Promise<Awaited<ReturnType<SceneTransitions['list']>>>, pair: string | null, words: string): Promise<void> => {
    const mine = (asked.current += 1);
    const reply = await question;
    if (!mounted.current || mine !== asked.current) return;
    if (!reply.ok) {
      setProblem(pair, plainError(reply.error, words));
      return;
    }
    setList(reply.data);
    // Only until the first progress is heard: an answer may be older than that.
    if (!lastTold.current) setTold(new Set(reply.data.making));
  }, [setProblem]);
  const read = useCallback((): Promise<void> => show(transitions.list(), null, 'The transitions cannot be shown. Close the tab, then open it again.'), [show, transitions]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  // Decouple list refreshes from preview resets: trailing arrangement doc updates must never stop an active preview.
  useEffect(() => {
    setProblems({});
    void read();
  }, [read, boundProjectId, arrangement]);
  useEffect(() => {
    setActivePreviewId(null);
    setFreshIds(new Set());
    setBroken(null);
  }, [boundProjectId]);
  useEffect(() => transitions.onChanged(() => void read()), [transitions, read]);
  // A scene that changes while the tab is open may make its transitions old. Once for a whole drag, and without a word if it fails.
  useEffect(() => {
    let soon: ReturnType<typeof setTimeout> | undefined;
    const off = subscribeCoreDocumentReload(windowDomainEvents(), () => {
      clearTimeout(soon);
      soon = setTimeout(() => {
        const mine = (asked.current += 1);
        void transitions.list().then((reply) => { if (reply.ok && mounted.current && mine === asked.current) setList(reply.data); }, () => undefined);
      }, 300);
    });
    return () => { clearTimeout(soon); off(); };
  }, [transitions]);
  useEffect(() => transitions.onProgress((now) => {
    if (!mounted.current) return;
    const [before, after] = [lastTold.current, new Set(now.making)];
    lastTold.current = after;
    setTold(after);
    // Its row is free again as soon as it has ended, also while others of the same press are being made.
    setPressed((all) => ([...all].some((pair) => before?.has(pair) && !after.has(pair)) ? new Set([...all].filter((pair) => !before?.has(pair) || after.has(pair))) : all));
    setMessages((all) => ({ ...all, [now.pair]: now.message }));
  }), [transitions]);

  const make = async (all: TransitionWish[]): Promise<void> => {
    const ways = new Set(all.map(({ pair }) => pair));
    const before = new Set([...(list?.pairs ?? []), ...(list?.ends ?? [])].flatMap(({ made }) => made.map(({ id }) => id)));
    if (all.length > 1) setBroken(null);
    for (const pair of [null, ...ways]) setProblem(pair, null);
    setAsking(null);
    setMadeWords('');
    stopScenePlayback();
    setPressed((now) => new Set([...now, ...ways]));
    const reply = await transitions.make(all);
    if (!mounted.current) return;
    setPressed((now) => new Set([...now].filter((pair) => !ways.has(pair))));
    if (!reply.ok) {
      setProblem(all.length === 1 ? all[0].pair : null, plainError(reply.error, 'The transition could not be made. Try again.'));
      if (all.length > 1) setBroken({ wishes: all, before });
    } else if (reply.data.made.length > 0) {
      setMadeWords(reply.data.made.length === 1 ? 'One transition was made.' : `${reply.data.made.length} transitions were made.`);
      setFreshIds((prev) => {
        const next = new Set(prev);
        for (const created of reply.data.made) next.add(created.option);
        return next;
      });
    }
    await read();
  };

  const choose = (pair: TransitionPair, options: string[]): void => {
    setProblem(pair.id, null);
    if (isEndEdge(pair.edge)) {
      const nextMadeType = pair.made.find(({ id }) => options.includes(id))?.type;
      setWishes((all) => ({ ...all, [pair.id]: { ...all[pair.id], type: nextMadeType ?? 'fade' } }));
    }
    // At once: a button that jumps back until the choice is stored looks refused.
    setList((now) => now && {
      ...now,
      pairs: now.pairs.map((one) => (one.id === pair.id ? { ...one, chosen: options } : one)),
      ...(now.ends ? { ends: now.ends.map((one) => (one.id === pair.id ? { ...one, chosen: options } : one)) } : {}),
    });
    void show(transitions.choose(pair.id, options), pair.id, 'That could not be changed. Try again.');
  };

  const validList = list && list.projectId === boundProjectId ? list : null;
  const pairsCount = validList ? validList.pairs.length : 0;
  const chosenCount = validList ? validList.pairs.filter((pair) => pair.chosen.length).length : 0;
  const known = validList !== null;
  useEffect(() => {
    // Before the list is read nothing is known, and what is being made must not look finished.
    if (known) onSummaryChange?.({ pairs: pairsCount, chosen: chosenCount, busy });
  }, [onSummaryChange, known, pairsCount, chosenCount, busy]);

  if (!validList || !list) {
    const problem = problems[''];
    const errText = problem ?? 'Reading the scenes…';
    const needsNotes = Boolean(problem && /add notes|arranged layer/i.test(problem));
    return (
      <div
        className="flex-1 min-h-0 flex items-center justify-center p-4"
        role={problem ? 'alert' : 'status'}
        data-testid="transitions-empty"
      >
        <div className="sas-modal-frame rounded-xl p-6 max-w-md w-full text-center flex flex-col items-center">
          {!problem ? (
            <>
              <ArcaneSpinner size="md" className="mb-3" />
              <p className="text-xs font-mono uppercase tracking-[0.18em] text-sas-muted">{errText}</p>
            </>
          ) : (
            <>
              <div className="w-11 h-11 rounded-full bg-sas-bg/85 border border-sas-accent/35 flex items-center justify-center text-sas-accent mb-3 shadow-glow-soft">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4" />
                </svg>
              </div>
              <div className="text-[10px] font-mono uppercase tracking-[0.22em] text-sas-accent mb-1">
                ✦ Scene Transitions
              </div>
              <h3 className="font-display text-base text-sas-text tracking-wide mb-2">
                {needsNotes ? 'Compose Your First Layer' : 'Transitions Unavailable'}
              </h3>
              <p className="text-xs text-sas-muted leading-relaxed mb-3">
                {errText}
              </p>
              {needsNotes && (
                <div className="w-full text-left text-[11px] text-sas-muted/90 bg-sas-bg/60 border border-sas-border/80 rounded-md px-3.5 py-2.5 space-y-1.5 mb-4">
                  <div className="flex items-start gap-2">
                    <span className="text-sas-accent font-bold">1.</span>
                    <span>Create a chord progression in <strong className="text-sas-text font-normal">Chords</strong></span>
                  </div>
                  <div className="flex items-start gap-2">
                    <span className="text-sas-accent font-bold">2.</span>
                    <span>Create at least one <strong className="text-sas-text font-normal">Drums</strong> or <strong className="text-sas-text font-normal">Synths</strong> layer with notes</span>
                  </div>
                  <div className="flex items-start gap-2">
                    <span className="text-sas-accent font-bold">3.</span>
                    <span>Add a second scene in <strong className="text-sas-text font-normal">Scenes</strong> to bridge them</span>
                  </div>
                </div>
              )}
              {onShowComposer && (
                <button
                  type="button"
                  onClick={onShowComposer}
                  className="sm:hidden min-h-[38px] px-4 py-2 rounded bg-sas-accent text-sas-bg text-xs font-semibold hover:bg-sas-accent-hover transition-colors"
                >
                  ← Back to Compose
                </button>
              )}
            </>
          )}
        </div>
      </div>
    );
  }
  const ends = list.ends ?? [];
  const allKnownPairs = [...list.pairs, ...ends];
  const free = list.pairs.filter((pair) => !pair.blocked && !making.has(pair.id) && shownWish(pair, wishes[pair.id]).usable.length > 0);
  const missing = free.filter(isMissing);
  const changed = changedWishes(list.pairs).filter(({ pair }) => !making.has(pair));
  const freeEnds = ends.filter((pair) => !pair.blocked && !making.has(pair.id) && shownWish(pair, wishes[pair.id]).usable.length > 0);
  const aiSelectedEnds = freeEnds.filter((pair) => shownWish(pair, wishes[pair.id]).selectedKind !== 'fade');
  const missingAiSelectedEnds = aiSelectedEnds.filter(isMissing);
  // Those of a broken press that still have no new one. They may have older ones, so they need not be among the missing.
  const unmade = (broken?.wishes ?? []).filter(({ pair }) => allKnownPairs.some(({ id, blocked, made }) => id === pair && !blocked && !making.has(id) && made.every((one) => broken!.before.has(one.id))));
  const isAskingBetween = asking === 'all' || asking === 'missing' || asking === 'changed';
  const isAskingEnds = asking === 'ends-all' || asking === 'ends-missing';
  const wishedFor = asking === 'left'
    ? unmade
    : asking === 'changed'
    ? changed
    : asking === 'missing'
      ? missing.map((pair): TransitionWish => {
          const picked = wishes[pair.id];
          const pickedType = picked?.type && picked.type !== 'fade' ? picked.type : undefined;
          return { pair: pair.id, ...(pickedType ? { type: pickedType } : {}), ...(picked?.bars !== undefined ? { bars: picked.bars } : {}) };
        })
      : asking === 'ends-missing'
        ? missingAiSelectedEnds.map((pair): TransitionWish => { const { type, length } = shownWish(pair, wishes[pair.id]); return { pair: pair.id, type, bars: length }; })
        : asking === 'ends-all'
          ? (aiSelectedEnds.length > 0 ? aiSelectedEnds : freeEnds).map((pair): TransitionWish => { const { type, length } = shownWish(pair, wishes[pair.id]); return { pair: pair.id, type, bars: length }; })
          : free.map((pair): TransitionWish => { const { type, length } = shownWish(pair, wishes[pair.id]); return { pair: pair.id, type, bars: length }; });
  // The day has fewer left: those that the song goes come before those of a listener who jumps.
  const inSong = new Set(allKnownPairs.filter((pair) => pair.inSong > 0).map(({ id }) => id));
  const short = list.left !== null && list.left < wishedFor.length;
  const wanted = short ? [...wishedFor.filter(({ pair }) => inSong.has(pair)), ...wishedFor.filter(({ pair }) => !inSong.has(pair))].slice(0, list.left ?? 0) : wishedFor;
  const again = asking === 'changed'
    || ((asking === 'left' || asking === 'all' || asking === 'ends-all') && wanted.some(({ pair }) => allKnownPairs.some(({ id, made }) => id === pair && made.length > 0)));
  const general = Object.entries(problems).filter(([id]) => !allKnownPairs.some((pair) => pair.id === id));
  const chosen = list.pairs.filter((pair) => pair.chosen.length).length;
  const endsChosen = ends.filter((pair) => pair.chosen.length).length;
  const endsHaveProblem = ends.some((pair) => Boolean(problems[pair.id]));
  const endsWorkingCount = ends.filter((pair) => making.has(pair.id)).length;
  const selected = allKnownPairs.reduce((sum, pair) => sum + pair.chosen.length, 0);
  const { left } = list;
  const isBrowserMode = typeof window !== 'undefined' && isBrowserShimActive(window.electronAPI);

  const renderPairRow = (pair: TransitionPair, testId = 'transition-pair'): React.ReactNode => {
    const { selectedKind, type, usable, length } = shownWish(pair, wishes[pair.id]);
    const isEnd = isEndEdge(pair.edge);
    const isFadeSelected = isEnd && selectedKind === 'fade';
    const working = making.has(pair.id);
    const wish = (change: { type?: RowKind; bars?: number }): void => {
      setWishes((all) => ({ ...all, [pair.id]: { type: selectedKind, bars: length, ...change } }));
      if (isEnd && change.type === 'fade' && pair.chosen.length) {
        choose(pair, []);
      }
    };
    const way = `${pair.from} to ${pair.to}`;
    const why = isFadeSelected
      ? (pair.edge === 'intro'
          ? `${pair.to} fades in. That uses none of today's transitions. For an intro made from your music, choose its kind above.`
          : `${pair.from} fades out. That uses none of today's transitions. For an outro made from your music, choose its kind above.`)
      : pair.proposals.find((one) => one.type === type)?.why;
    const subtitle = pair.edge === 'intro'
      ? (pair.inSong ? 'opens the song' : 'when Minstrel starts here')
      : pair.edge === 'outro'
        ? (pair.inSong ? 'ends the song' : 'when Minstrel resolves here')
        : (pair.inSong ? `in the song${pair.inSong > 1 ? ` ${pair.inSong} times` : ''}` : 'when a listener jumps');
    const noneText = pair.edge === 'intro'
      ? 'Fade in: the scene starts without a made intro'
      : pair.edge === 'outro'
        ? 'Fade out: the scene ends without a made outro'
        : `None: ${pair.inSong ? 'the scenes follow each other as arranged' : 'a jump fades from one scene to the other'}`;
    return (
      <li key={pair.id} className="py-2 border-t border-sas-border" data-testid={testId} data-way={way}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] text-sas-text flex-1 basis-full sm:basis-0 min-w-[8rem] break-words sm:truncate">
            {pair.from} → {pair.to}
            <span className="text-sas-muted"> · {subtitle}</span>
          </span>
          {pair.blocked || !usable.length ? <span className="text-[11px] text-sas-muted">{pair.blocked ?? 'The bars are too long here for a transition.'}</span> : (
            <>
              <select className={SELECT} data-testid="transition-kind" aria-label={`Kind of transition, ${way}`} value={selectedKind} disabled={working} onChange={(e): void => wish({ type: e.target.value as RowKind })}>
                {isEnd && <option value="fade">{fadeOptionLabel(pair.edge)}</option>}
                {kindsForEdge(pair.edge).filter((kind) => (kind !== 'breakdown' || pair.bars.some((count) => count > 1)) && (pair.edge !== 'intro' || kind !== 'drum-fill' || pair.proposals.some((one) => one.type === 'drum-fill') || type === 'drum-fill')).map((kind) => (
                  <option key={kind} value={kind}>{kindLabel(kind, pair.edge)}{!isEnd && pair.proposals.some((one) => one.type === kind) ? ' (suits)' : ''}</option>
                ))}
              </select>
              {isFadeSelected ? (
                <span
                  className="px-2 py-0.5 rounded text-[10px] font-mono uppercase tracking-wide border border-sas-border/80 bg-sas-panel-alt text-sas-muted whitespace-nowrap"
                  data-testid="transition-fade-selected"
                >
                  Selected · free
                </span>
              ) : (
                <>
                  <select className={SELECT} aria-label={`Length of the transition, ${way}`} value={length} disabled={working} onChange={(e): void => wish({ bars: Number(e.target.value) })}>
                    {usable.map((one) => <option key={one} value={one}>{bars(one)}</option>)}
                  </select>
                  <button type="button" className={working ? BUTTON_WORKING : BUTTON} data-testid="transition-make" aria-label={pair.made.length ? `Make another transition, ${way}` : `Make a transition, ${way}`} aria-busy={working} disabled={!list.signedIn || working || left === 0} onClick={(): void => void make([{ pair: pair.id, type, bars: length }])}>
                    {working ? <><span className="inline-flex" data-testid="transition-spinner"><ArcaneSpinner size="xs" /></span>Generating…</> : pair.made.length ? 'Generate another' : 'Generate'}
                  </button>
                  {working && making.size > 1 && <button type="button" className={BUTTON} data-testid="transition-stop" aria-label={`Stop the transition, ${way}`} onClick={(): void => void transitions.stop(pair.id)}>Stop</button>}
                </>
              )}
            </>
          )}
        </div>
        {why && <p className="text-[11px] text-sas-muted mt-1" data-testid="transition-why">{why}</p>}
        {working && messages[pair.id] && <p className="text-[11px] text-sas-muted mt-1" role="status" data-testid="transition-progress">{messages[pair.id]}…</p>}
        {problems[pair.id] && <p className="text-[11px] text-sas-danger mt-1" role="alert" data-testid="transition-problem">{problems[pair.id]}</p>}
        {pair.made.length > 0 && (
          <fieldset className="mt-1">
            <legend className="sr-only">Transition, {way}</legend>
            <label className="flex items-center gap-2 text-[11px] text-sas-text py-1 max-sm:min-h-[36px]">
              <input type="checkbox" data-testid="transition-none" checked={!pair.chosen.length} onChange={(): void => choose(pair, [])} />
              {noneText}
            </label>
            {pair.chosen.length > 1 && <p className="text-[11px] text-sas-muted" data-testid="transition-several">{pair.chosen.length} selected: the player takes another one each time.</p>}
            {pair.chosen.length === 1 && pair.made.length > 1 && <p className="text-[11px] text-sas-muted" data-testid="transition-several-hint">Select more than one, and the player takes another one each time.</p>}
            {pair.made.map((made, index) => {
              const labelKind = kindLabel(made.type, pair.edge);
              const name = `${index + 1}. ${labelKind}, ${bars(made.bars)}`;
              const isSelected = pair.chosen.includes(made.id);
              const validBars = pair.bars.filter((count) => made.type !== 'breakdown' || count > 1);
              const regenBars = validBars.includes(made.bars) ? made.bars : undefined;
              const regenDisabled = !list.signedIn || working || left === 0 || Boolean(pair.blocked) || !validBars.length;
              const auditionSummary = pair.edge === 'intro'
                ? `Auditioning: ${labelKind} (${bars(made.bars)}) → 2 bars of ${pair.to}`
                : pair.edge === 'outro'
                  ? `Auditioning: 2 bars of ${pair.from} → ${labelKind} (${bars(made.bars)})`
                  : `Auditioning: 2 bars of ${pair.from} → ${labelKind} (${bars(made.bars)}) → 2 bars of ${pair.to}`;
              const freshHint = pair.edge === 'intro'
                ? `Ready — press Preview to hear the intro leading into 2 bars of ${pair.to}.`
                : pair.edge === 'outro'
                  ? `Ready — press Preview to hear 2 bars of ${pair.from} resolving into silence.`
                  : 'Ready — press Preview to hear 2 bars before, the transition, and 2 bars after.';
              return (
                <div
                  key={made.id}
                  className={`flex flex-wrap items-center gap-2 rounded border px-2 py-1.5 mt-1.5 ${isSelected ? 'border-sas-accent/60 bg-sas-panel-alt/60' : 'border-sas-border/70 bg-sas-panel-alt/20'}`}
                  data-testid="transition-made"
                >
                  <label className="flex items-center gap-2 text-[11px] text-sas-text whitespace-nowrap max-sm:min-h-[36px]">
                    <input type="checkbox" checked={isSelected} onChange={(): void => choose(pair, pair.made.flatMap(({ id }) => ((id === made.id) !== pair.chosen.includes(id) ? [id] : [])))} />
                    {name}
                    {isSelected && (
                      <span
                        className="px-1.5 py-0.5 rounded text-[10px] font-mono uppercase tracking-wide bg-sas-accent/20 text-sas-accent"
                        data-testid="transition-selected-badge"
                      >
                        Selected
                      </span>
                    )}
                  </label>
                  <Listen
                    transitions={transitions}
                    option={made.id}
                    bridgeBars={made.bars}
                    edgeMode={pair.edge}
                    label={`Preview: ${name}, ${way}`}
                    auditionSummary={auditionSummary}
                    active={activePreviewId === made.id}
                    onStopScenePlayback={stopScenePlayback}
                    onActiveChange={(nextActive): void => {
                      if (nextActive) {
                        setActivePreviewId(made.id);
                        setFreshIds((prev) => {
                          if (!prev.has(made.id)) return prev;
                          const next = new Set(prev);
                          next.delete(made.id);
                          return next;
                        });
                      } else {
                        setActivePreviewId((cur) => (cur === made.id ? null : cur));
                      }
                    }}
                    onProblem={(error): void => setProblem(pair.id, error)}
                  />
                  <button
                    type="button"
                    className={BUTTON}
                    data-testid="transition-regenerate"
                    aria-label={`Regenerate: ${name}, ${way}`}
                    title={isSelected ? 'Makes it again. The new one takes its place in the song, and this one stays in the list.' : 'Makes another one like it, and selects it'}
                    disabled={regenDisabled}
                    onClick={(): void => void make([{ pair: pair.id, type: made.type, ...(regenBars !== undefined ? { bars: regenBars } : {}), ...(isSelected ? { instead: made.id } : {}) }])}
                  >
                    ↻ Regenerate
                  </button>
                  <button
                    type="button"
                    className={BUTTON}
                    data-testid="transition-remove"
                    aria-label={`Delete: ${name}, ${way}`}
                    disabled={working}
                    onClick={(): void => {
                      setActivePreviewId((cur) => (cur === made.id ? null : cur));
                      void show(transitions.remove(made.id), pair.id, 'It could not be deleted. Try again.');
                    }}
                  >
                    Delete
                  </button>
                  {(freshIds.has(made.id) || (broken !== null && !broken.before.has(made.id))) && (
                    <p className="basis-full text-[11px] text-sas-accent/90" data-testid="transition-fresh-hint">
                      {freshHint}
                    </p>
                  )}
                  {made.note && <p className="basis-full text-[11px] text-sas-brass" data-testid="transition-note">{made.note}</p>}
                  {made.changed && <p className="basis-full text-[11px] text-sas-brass" data-testid="transition-changed">Its scenes have changed since it was made. Listen before you use it.</p>}
                </div>
              );
            })}
          </fieldset>
        )}
      </li>
    );
  };
  return (
    <div ref={area} className="flex-1 min-h-0 overflow-y-auto p-3 pb-8 sm:pb-3 focus:outline-none" data-testid="transitions-tab">
      <p className="sr-only" role="status" data-testid="transitions-said">{busy ? `Making ${making.size === 1 ? 'one transition' : `${making.size} transitions`}…` : madeWords}</p>
      <p className="text-[11px] text-sas-muted mb-2" data-testid="transitions-cost">
        {isBrowserMode
          ? 'A transition is made from your music and connects two scenes in your Minstrel song (published or exported .sasplay). The end of one scene and the start of the next are sent to make it.'
          : 'A transition is made from your music and stands between two scenes in the song file and in the published song: the Arranger does not play it. The end of one scene and the start of the next are sent to make it.'}
        {' '}Each one that is made uses up one of your account&apos;s transitions for the day, also when you do not take it{left === null ? '' : `: ${left} left today`}.
      </p>
      <div className="flex flex-wrap items-center gap-2 mb-2">
        <span className="text-[11px] text-sas-text" data-testid="transitions-count">{list.pairs.length} ways between {list.pairs.length === 1 ? 'scenes' : 'the scenes'}, {chosen} with a transition</span>
        {busy && (
          <>
            <span className="text-[11px] text-sas-muted" data-testid="transitions-progress">Making {making.size}…</span>
            <button type="button" className={BUTTON} data-testid="transition-cancel" onClick={(): void => void transitions.stop()}>{making.size > 1 ? 'Stop all' : 'Stop'}</button>
          </>
        )}
        {isAskingBetween && wanted.length > 0 ? (
          <span className="flex flex-wrap items-center gap-2 text-[11px] text-sas-text" data-testid="transitions-ask" data-focus-next tabIndex={-1} role="group" aria-label="Make them?" onKeyDown={askedKey}>
            Make {wanted.length}{short ? ` of the ${wishedFor.length}` : ''}{asking === 'changed' ? ' again' : ''}? {wanted.length === 1 ? 'It uses' : 'They use'} {wanted.length} of your account&apos;s transitions for the day{short ? ', and no more are left today' : ''}.{again ? ' The older ones stay in the list.' : ''}
            <button type="button" className={BUTTON} data-testid="transitions-make-yes" onClick={(): void => void make(wanted)}>Make them</button>
            <button type="button" className={BUTTON} onClick={(): void => setAsking(null)}>Not now</button>
          </span>
        ) : (
          <>
            {free.length > 0 && <button type="button" className={BUTTON_ACTIVE} data-testid="transitions-generate-all" title="One for every way between scenes, with the kind and the length that its row shows" disabled={!list.signedIn || left === 0} onClick={(): void => setAsking('all')}>Generate all ({free.length})…</button>}
            {missing.length > 0 && missing.length < free.length && <button type="button" className={BUTTON} data-testid="transitions-make-missing" disabled={!list.signedIn || left === 0} onClick={(): void => setAsking('missing')}>Make the {missing.length} missing…</button>}
            {changed.length > 0 && <button type="button" className={BUTTON} data-testid="transitions-make-changed" title="Their scenes have changed since they were made" disabled={!list.signedIn || left === 0} onClick={(): void => setAsking('changed')}>Make the {changed.length} changed again…</button>}
          </>
        )}
      </div>
      {!list.signedIn && <p className="text-[11px] text-sas-brass mb-2" data-testid="transitions-sign-in">Sign in to make transitions.</p>}
      {general.map(([id, error]) => <p key={id} className="text-[11px] text-sas-danger mb-2" role="alert" data-testid="transition-problem">{error}</p>)}
      {unmade.length > 0 && !busy && (
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-sas-text mb-2" data-testid="transitions-left">
          {asking === 'left' && wanted.length > 0 ? (
            <span className="contents" role="group" aria-label="Make them?" onKeyDown={askedKey}>
              <span data-focus-next tabIndex={-1}>Make {wanted.length}{short ? ` of the ${wishedFor.length}` : ''}? {wanted.length === 1 ? 'It uses' : 'They use'} {wanted.length} of your account&apos;s transitions for the day{short ? ', and no more are left today' : ''}.{again ? ' The older ones stay in the list.' : ''}</span>
              <button type="button" className={BUTTON_ACTIVE} data-testid="transitions-left-yes" onClick={(): void => void make(wanted)}>Make them</button>
              <button type="button" className={BUTTON} onClick={(): void => setAsking(null)}>Not now</button>
            </span>
          ) : (
            <>
              <span>{broken && broken.wishes.length > unmade.length ? 'Those that were made are kept. ' : ''}Not made: {unmade.slice(0, 4).map(({ pair }) => allKnownPairs.find(({ id }) => id === pair)).map((one) => `${one?.from} → ${one?.to}`).join(', ')}{unmade.length > 4 ? ` and ${unmade.length - 4} more` : ''}.</span>
              <button type="button" className={BUTTON_ACTIVE} data-testid="transitions-make-left" disabled={!list.signedIn || left === 0} onClick={(): void => setAsking('left')}>{unmade.length === 1 ? 'Make it…' : `Make the ${unmade.length} left…`}</button>
            </>
          )}
        </div>
      )}
      {!list.pairs.length && (
        <div
          className="my-3 sas-modal-frame rounded-lg p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3"
          data-testid="transitions-none"
        >
          <div className="flex items-start gap-2.5">
            <span aria-hidden="true" className="text-sas-accent mt-0.5 leading-none">✦</span>
            <p className="text-xs text-sas-muted leading-relaxed">
              {isBrowserMode
                ? 'Add at least two scenes in Compose to generate transitions.'
                : 'A transition needs two scenes in the arrangement.'}
            </p>
          </div>
          {onArrangeScenes && (
            <button
              type="button"
              data-testid="transitions-arrange-scenes"
              onClick={onArrangeScenes}
              className="min-h-[36px] sm:min-h-0 px-3 py-1.5 rounded bg-sas-accent text-sas-bg text-xs font-medium hover:bg-sas-accent-hover whitespace-nowrap"
            >
              Arrange scenes in order
            </button>
          )}
          {onShowComposer && (
            <button
              type="button"
              onClick={onShowComposer}
              className="sm:hidden min-h-[36px] px-3 py-1.5 rounded border border-sas-accent/50 bg-sas-accent/10 text-sas-accent text-xs font-medium hover:bg-sas-accent/20 whitespace-nowrap"
            >
              ← Back to Compose
            </button>
          )}
        </div>
      )}
      <ul>
        {list.pairs.map((pair) => renderPairRow(pair, 'transition-pair'))}
      </ul>
      {ends.length > 0 && (
        <div className="mt-4 rounded-md border border-sas-border bg-sas-panel-alt/30" data-testid="transitions-ends-section">
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <button
              type="button"
              className="inline-flex items-center gap-1.5 text-left text-[11px] text-sas-text hover:text-sas-accent touch-manipulation"
              data-testid="transitions-ends-toggle"
              aria-expanded={endsOpen || endsHaveProblem}
              onClick={(): void => setEndsOpen((open) => !open)}
            >
              <span aria-hidden="true" className="font-mono text-sas-accent">{endsOpen || endsHaveProblem ? '▾' : '▸'}</span>
              <span className="font-medium">Intros &amp; Outros</span>
              <span className="text-sas-muted" data-testid="transitions-ends-count">
                {endsChosen === 0
                  ? `· ${ends.length} ways · Fade in / Fade out (default)`
                  : `· ${ends.length} ways · ${endsChosen} AI, ${ends.length - endsChosen} Fade in/out`}
                {endsWorkingCount > 0 ? ` · Making ${endsWorkingCount}…` : ''}
              </span>
            </button>
            <div className="flex flex-wrap items-center gap-2">
              {isAskingEnds && wanted.length > 0 ? (
                <span className="flex flex-wrap items-center gap-2 text-[11px] text-sas-text" data-testid="transitions-ends-ask" data-focus-next tabIndex={-1} role="group" aria-label="Make them?" onKeyDown={askedKey}>
                  {aiSelectedEnds.length === 0 ? `Make ${wanted.length} intros & outros in place of the fades? ` : `Make ${wanted.length}${short ? ` of the ${wishedFor.length}` : ''} intros & outros? `}
                  {wanted.length === 1 ? 'It uses' : 'They use'} {wanted.length} of your account&apos;s transitions for the day{short ? ', and no more are left today' : ''}.{again ? ' The older ones stay in the list.' : ''}
                  <button type="button" className={BUTTON_ACTIVE} data-testid="transitions-ends-make-yes" onClick={(): void => void make(wanted)}>Make them</button>
                  <button type="button" className={BUTTON} onClick={(): void => setAsking(null)}>Not now</button>
                </span>
              ) : (
                <>
                  {aiSelectedEnds.length > 0 ? (
                    <button
                      type="button"
                      className={BUTTON_ACTIVE}
                      data-testid="transitions-generate-ends"
                      title="For every row below that is not set to Fade in or Fade out"
                      disabled={!list.signedIn || left === 0}
                      onClick={(): void => setAsking('ends-all')}
                    >
                      Generate selected ({aiSelectedEnds.length})…
                    </button>
                  ) : freeEnds.length > 0 ? (
                    <button
                      type="button"
                      className={BUTTON}
                      data-testid="transitions-generate-ends"
                      title="A 2-bar intro and a 4-bar outro for every scene, in place of the fades"
                      disabled={!list.signedIn || left === 0}
                      onClick={(): void => setAsking('ends-all')}
                    >
                      Make all ({freeEnds.length})…
                    </button>
                  ) : null}
                  {missingAiSelectedEnds.length > 0 && missingAiSelectedEnds.length < aiSelectedEnds.length && (
                    <button
                      type="button"
                      className={BUTTON}
                      data-testid="transitions-make-missing-ends"
                      disabled={!list.signedIn || left === 0}
                      onClick={(): void => setAsking('ends-missing')}
                    >
                      Make the {missingAiSelectedEnds.length} missing…
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
          {(endsOpen || endsHaveProblem) && (
            <div className="px-3 pb-2">
              <p className="text-[11px] text-sas-muted pb-1.5">
                Every scene fades in and out, unless you choose something else. To have an opening or an ending made from your music, choose its kind in the row.
              </p>
              <ul>
                {ends.map((pair) => renderPairRow(pair, 'transition-end-pair'))}
              </ul>
            </div>
          )}
        </div>
      )}
      {list.notInSong.length > 0 && <p className="text-[11px] text-sas-muted mt-2" data-testid="transitions-not-in-song">Not in the arrangement, so not in the song file: {list.notInSong.join(', ')}.</p>}
      {(onPublish || onExport) && (
        <div className="mt-4 pt-3 border-t border-sas-border" data-testid="transitions-publish-section">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <h3 className="text-[11px] font-mono uppercase tracking-wider text-sas-text">Publish to Minstrel</h3>
              {selected === 0 ? (
                <p className="text-[11px] text-sas-muted mt-0.5" data-testid="publish-without-transitions">
                  No transition is selected: the scenes follow each other as arranged.
                </p>
              ) : (
                <p className="text-[11px] text-sas-muted mt-0.5">
                  {selected} {selected === 1 ? 'transition' : 'transitions'} selected — preview or regenerate any take above before publishing.
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {onExport && (
                <button
                  type="button"
                  className={BUTTON}
                  data-testid="arrangement-export"
                  disabled={!canExport || busy}
                  onClick={onExport}
                >
                  Export .sasplay…
                </button>
              )}
              {onPublish && (
                <button
                  type="button"
                  className="min-h-[36px] sm:min-h-0 px-3 py-1.5 sm:py-1 rounded text-[11px] bg-sas-accent text-sas-bg font-medium hover:bg-sas-accent-hover disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap"
                  data-testid="arrangement-publish"
                  disabled={!canExport || busy}
                  onClick={onPublish}
                >
                  Publish to Minstrel…
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
