/**
 * "Publish…" in the Arranger: the song's title and who may hear it, how far it is, then the link. Below: the songs that
 * were published from this project, and Take down.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';

import { MOST_SONG_BYTES, MOST_SONG_SECONDS, USUAL_BYTES_PER_SECOND, type PublishedSong, type PublishedSongState, type SongPublishing } from '../../../shared/types/song-publish.types';
import type { LeftOut } from '../../../shared/left-out';
import { plainError } from '../../../shared/plain-error';
import { useDialogFocus } from '../../hooks/useKeptFocus';
import { useModalEscape } from '../../hooks/useModalEscape';
import { ArcaneSpinner } from '../ArcaneSpinner';
import { LeftOutNotice } from './LeftOutNotice';

type Phase =
  | { kind: 'form' }
  | { kind: 'running'; percent: number; message: string; cancelling: boolean }
  | { kind: 'done'; song: PublishedSong; again: boolean; note?: string }
  | { kind: 'failed'; error: string; cancelled: boolean; again: boolean };

/** What the same song with the same title would be told once more. */
const SAME_ANSWER = new Set(['SIGNED_OUT', 'TOO_LONG', 'TOO_LARGE', 'song_too_long', 'song_too_large', 'song_refused', 'invalid_song_metadata', 'publish_rate_limited', 'song_limit_reached', 'storage_limit_reached', 'publish_unavailable']);

const STATE_WORDS: Record<PublishedSongState, string> = {
  live: 'It plays now.',
  checking: 'The music site still checks the song. The link plays in a few minutes.',
  refused: 'The music site found a fault in the song and does not play it.',
  gone: 'It is not on the music site any more.',
};
const LABEL = 'block text-[10px] font-mono text-sas-muted uppercase tracking-wider mb-1';
const BUTTON = 'min-h-[36px] sm:min-h-0 px-3 py-1.5 rounded text-xs border border-sas-border text-sas-text hover:border-sas-accent transition-colors disabled:opacity-40';
const PRIMARY = 'min-h-[36px] sm:min-h-0 px-3.5 py-1.5 rounded text-xs font-semibold bg-sas-accent text-sas-bg hover:bg-sas-accent-hover transition-colors disabled:opacity-40';
const INPUT = 'w-full px-2.5 py-1.5 text-base sm:text-xs bg-sas-panel-alt border border-sas-border rounded text-sas-text focus:border-sas-accent focus:outline-none';

const minutes = (seconds: number): string => `${Math.floor(Math.round(seconds) / 60)}:${String(Math.round(seconds) % 60).padStart(2, '0')}`;

/** How long the song is and how much of the site's space it takes, before anything is made. */
function sizeWords(seconds: number): { text: string; much: boolean } {
  const [size, most] = [seconds * USUAL_BYTES_PER_SECOND, MOST_SONG_BYTES].map((bytes) => bytes / 1024 ** 2);
  const mostMinutes = MOST_SONG_SECONDS / 60;
  const text = `The song is ${minutes(seconds)} long: about ${Math.max(1, Math.round(size))} MB. The music site takes ${most} MB and at most ${mostMinutes} minutes.`;
  if (seconds > MOST_SONG_SECONDS) return { text: `${text} This song is longer than ${mostMinutes} minutes. Use fewer or shorter sections.`, much: true };
  return size > most ? { text: `${text} This song may be too large. Use fewer or shorter sections.`, much: true } : { text, much: false };
}

export interface SongPublishDialogProps {
  publishing: SongPublishing;
  arrangementName: string;
  /** Another project is open now. */
  projectClosed?: boolean;
  onClose(): void;
}

export const SongPublishDialog: React.FC<SongPublishDialogProps> = ({ publishing, arrangementName, projectClosed = false, onClose }) => {
  const [phase, setPhase] = useState<Phase>({ kind: 'form' });
  const [title, setTitle] = useState<string | null>(null);
  const [listed, setListed] = useState(false);
  const [seconds, setSeconds] = useState<number | null>(null);
  const [signedIn, setSignedIn] = useState(true);
  const [songs, setSongs] = useState<PublishedSong[]>([]);
  const [songsUnread, setSongsUnread] = useState(false);
  const [switchedTo, setSwitchedTo] = useState<string | undefined>();
  const [problem, setProblem] = useState<string | null>(null);
  const [states, setStates] = useState<Record<string, { words: string; unasked: boolean }>>({});
  /** The song whose Take down asks once more. */
  const [asking, setAsking] = useState<string | null>(null);
  /** What became of a song's Glyphs, and the song whose Glyphs are being sent. */
  const [glyphs, setGlyphs] = useState<{ id: string; words?: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [transitions, setTransitions] = useState(0);
  const [left, setLeft] = useState<Partial<LeftOut>>({});
  const stop = useRef<AbortController | null>(null);
  const waits = useRef(new Set<ReturnType<typeof setTimeout>>());
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    const waiting = waits.current;
    return () => {
      mounted.current = false;
      stop.current?.abort();
      waiting.forEach(clearTimeout);
    };
  }, []);

  const load = useCallback(async (): Promise<void> => {
    const reply = await publishing.context();
    if (!mounted.current) return;
    if (!reply.ok) {
      setProblem(plainError(reply.error, 'This arrangement cannot be published.'));
      return;
    }
    setTitle((now) => now ?? reply.data.title);
    setSeconds(reply.data.seconds);
    setTransitions(reply.data.transitions);
    setLeft(reply.data.leftOut ?? {});
    setSignedIn(reply.data.signedIn);
    setSongs(reply.data.songs);
    setSongsUnread(reply.data.songsUnread === true);
    setSwitchedTo(reply.data.switchedTo);
  }, [publishing]);
  useEffect(() => void load(), [load]);

  // A song that is being made belongs to the project it was started in.
  useEffect(() => {
    if (!projectClosed) return;
    stop.current?.abort();
    onClose();
  }, [projectClosed, onClose]);

  const look = useCallback(async (id: string): Promise<void> => {
    const reply = await publishing.state(id);
    if (!mounted.current) return;
    const told = reply.ok ? { words: `${STATE_WORDS[reply.data.state as PublishedSongState]}${reply.data.state === 'refused' ? ` ${reply.data.why ?? 'Publish it again.'}` : ''}`, unasked: false } : { words: reply.error, unasked: true };
    setStates((all) => ({ ...all, [id]: told }));
    if (!reply.ok || reply.data.state !== 'checking') return;
    const wait = setTimeout(() => {
      waits.current.delete(wait);
      void look(id);
    }, reply.data.retryAfter * 1000);
    waits.current.add(wait);
  }, [publishing]);

  const publish = async (): Promise<void> => {
    const abort = new AbortController();
    stop.current = abort;
    setCopied(false);
    setPhase({ kind: 'running', percent: 0, message: 'Starting…', cancelling: false });
    const reply = await publishing.publish({ title: title ?? '', listed }, (percent, message) => {
      if (mounted.current) setPhase((now) => (now.kind === 'running' && !now.cancelling ? { ...now, percent, message } : now));
    }, abort.signal);
    if (!mounted.current) return;
    if (!reply.ok) {
      setPhase({ kind: 'failed', error: plainError(reply.error, 'The song could not be published. Try again.'), cancelled: reply.errorCode === 'CANCELLED', again: !SAME_ANSWER.has(reply.errorCode ?? '') });
      return;
    }
    setPhase({ kind: 'done', ...reply.data, note: reply.userMessage });
    void load();
    void look(reply.data.song.id);
  };

  const cancel = (): void => {
    setPhase((now) => (now.kind === 'running' ? { ...now, cancelling: true } : now));
    stop.current?.abort();
  };

  const takeDown = async (id: string): Promise<void> => {
    setAsking(null);
    setProblem(null);
    setGlyphs(null);
    const reply = await publishing.takeDown(id);
    if (!mounted.current) return;
    if (!reply.ok) setProblem(plainError(reply.error, 'The song was not taken down. Try again.'));
    else setPhase((now) => (now.kind === 'done' && now.song.id === id ? { kind: 'form' } : now));
    if (reply.ok && reply.userMessage) setProblem(reply.userMessage);
    void load();
  };

  const updateGlyphs = async ({ id, title: name }: PublishedSong): Promise<void> => {
    setProblem(null);
    setGlyphs({ id });
    const reply = await publishing.updateGlyphs(id);
    if (!mounted.current) return;
    setGlyphs(reply.ok ? { id, words: `“${name}” shows the Glyphs of this project now. Its sound and its link stay as they are.` } : null);
    if (!reply.ok) setProblem(plainError(reply.error, 'The Glyphs were not updated. Try again.'));
  };

  const linkField = useRef<HTMLInputElement>(null);
  const copy = async (link: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(link);
      if (mounted.current) setCopied(true);
    } catch {
      linkField.current?.select();
    }
  };

  const size = seconds === null ? null : sizeWords(seconds);
  const running = phase.kind === 'running';
  useModalEscape(true, onClose, running);
  const panel = useRef<HTMLDivElement>(null);
  useDialogFocus(panel, phase.kind);
  return (
    <div className="fixed inset-0 bg-sas-bg/70 sas-modal-backdrop flex items-center justify-center z-[60] p-4 overflow-y-auto" data-testid="song-publish-overlay" role="dialog" aria-modal="true" aria-label="Publish the arrangement" onClick={running ? undefined : onClose}>
      <div ref={panel} tabIndex={-1} className="sas-modal-frame bg-sas-panel border border-sas-border rounded-lg shadow-2xl w-full max-w-lg max-h-[calc(100dvh-2rem)] overflow-y-auto p-5 focus:outline-none" data-testid="song-publish" onClick={(e): void => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3 mb-2">
          <div className="min-w-0">
            <p className="text-[10px] font-mono uppercase tracking-[0.18em] text-sas-brass mb-0.5">Minstrel Publishing</p>
            <h2 className="font-display text-base text-sas-text tracking-wide truncate">Publish “{arrangementName}”</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={running}
            aria-label="Dismiss publish dialog"
            className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 p-1.5 inline-flex items-center justify-center rounded text-sas-muted hover:text-sas-text hover:bg-sas-panel-alt transition-colors disabled:opacity-40"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <p className="text-[11px] text-sas-muted leading-relaxed mb-3.5 pb-3 border-b border-sas-border/70">The arrangement goes to the Signals &amp; Sorcery music site as it sounds here, as loud as other songs. Listeners can jump between its scenes. Your project itself is not sent.</p>

        {phase.kind === 'form' && (
          <form onSubmit={(e): void => { e.preventDefault(); void publish(); }}>
            <label className="block mb-3">
              <span className={LABEL}>Title</span>
              <input className={INPUT} data-testid="publish-title" value={title ?? ''} maxLength={200} onChange={(e): void => setTitle(e.target.value)} />
            </label>
            <fieldset className="mb-3">
              <legend className={LABEL}>Who can listen</legend>
              <label className="flex items-center gap-2 text-xs text-sas-text min-h-[36px] sm:min-h-0 sm:mb-1">
                <input type="radio" name="publish-listed" data-testid="publish-link-only" checked={!listed} onChange={(): void => setListed(false)} />
                Only people with the link (they sign in first)
              </label>
              <label className="flex items-center gap-2 text-xs text-sas-text min-h-[36px] sm:min-h-0">
                <input type="radio" name="publish-listed" data-testid="publish-listed" checked={listed} onChange={(): void => setListed(true)} />
                Everybody: the song is shown on the music site
              </label>
            </fieldset>
            <p className="text-[11px] text-sas-muted mb-2" data-testid="publish-transitions">{transitions ? `${transitions === 1 ? 'One transition goes' : `${transitions} transitions go`} with the song.` : 'Without transitions: the scenes follow each other as arranged.'} You make and choose them in the Transitions tab.</p>
            {size && <p className={`text-[11px] mb-2 ${size.much ? 'text-sas-brass' : 'text-sas-muted'}`} data-testid="publish-size">{size.text}</p>}
            <LeftOutNotice left={left} testId="publish-left-out" />
            {!signedIn && <p className="text-[11px] text-sas-brass mb-2" data-testid="publish-sign-in">Sign in to publish a song.</p>}
            <div className="flex justify-end gap-2">
              <button type="button" className={BUTTON} onClick={onClose}>Close</button>
              <button type="submit" className={PRIMARY} data-testid="publish-start" disabled={!signedIn || title === null}>Publish</button>
            </div>
          </form>
        )}

        {phase.kind === 'running' && (
          <div data-testid="publish-running" data-focus-next tabIndex={-1} role="group" aria-label="The song is being published">
            <div role="progressbar" aria-label="Publishing the song" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(phase.percent)} aria-valuetext={`${Math.round(phase.percent)}%, ${phase.message}`} className="h-2.5 bg-sas-panel-alt border border-sas-border rounded-full mb-2.5 overflow-hidden">
              <div
                className="h-full w-full origin-left sorcery-progress-fill transition-transform duration-300 ease-out"
                style={{ transform: `scaleX(${Math.max(2, Math.min(100, phase.percent)) / 100})` }}
              />
            </div>
            <div className="flex items-center gap-2 mb-3">
              <ArcaneSpinner size="xs" />
              <p className="text-xs text-sas-text" data-testid="publish-progress">{Math.round(phase.percent)}% — {phase.message}</p>
            </div>
            <div className="flex justify-end">
              <button className={BUTTON} data-testid="publish-cancel" disabled={phase.cancelling} onClick={cancel}>{phase.cancelling ? 'Cancelling…' : 'Cancel'}</button>
            </div>
          </div>
        )}

        {phase.kind === 'failed' && (
          <div data-testid="publish-failed" data-focus-next tabIndex={-1} role="group" aria-label={phase.cancelled ? 'Cancelled' : 'Not published'}>
            <p className={`text-xs mb-3 break-words ${phase.cancelled ? 'text-sas-muted' : 'text-sas-danger'}`} role="alert">{phase.error}</p>
            <div className="flex justify-end gap-2">
              <button className={BUTTON} onClick={(): void => setPhase({ kind: 'form' })}>Back</button>
              <button className={BUTTON} onClick={onClose}>Close</button>
              {phase.again && <button className={PRIMARY} data-testid="publish-again" onClick={(): void => void publish()}>{phase.cancelled ? 'Publish' : 'Try again'}</button>}
            </div>
          </div>
        )}

        {phase.kind === 'done' && (
          <div data-testid="publish-done" data-focus-next tabIndex={-1} role="group" aria-labelledby="publish-done-words">
            <p id="publish-done-words" className="text-xs text-sas-accent mb-2">{phase.again ? 'This song was published before. It keeps its link:' : 'Published. This is its link:'}</p>
            <div className="flex flex-wrap gap-2 mb-2">
              <input ref={linkField} className={`${INPUT} basis-full sm:basis-0 flex-1 min-w-0`} data-testid="publish-link" aria-label="Link to the song" readOnly value={phase.song.link} onFocus={(e): void => e.target.select()} />
              <button className={BUTTON} data-testid="publish-copy" onClick={(): void => void copy(phase.song.link)}>{copied ? 'Copied' : 'Copy'}</button>
              <a className={`${PRIMARY} inline-flex items-center`} data-testid="publish-open-minstrel" href={phase.song.link} target="_blank" rel="noopener noreferrer">Open in Minstrel ↗</a>
            </div>
            <p className="text-[11px] text-sas-muted mb-2 break-words" data-testid="publish-state" role="status">{states[phase.song.id]?.words ?? ''}</p>
            {states[phase.song.id]?.unasked && <button className={`${BUTTON} mb-2`} data-testid="publish-ask-again" onClick={(): void => void look(phase.song.id)}>Ask again</button>}
            {phase.note && <p className="text-[11px] text-sas-brass mb-2">{phase.note}</p>}
            <div className="flex justify-end">
              <button className={BUTTON} onClick={onClose}>Close</button>
            </div>
          </div>
        )}

        {switchedTo !== undefined && !running && (
          <p className="text-[11px] text-sas-muted mt-2" data-testid="publish-account">
            {switchedTo ? `You are signed in as ${switchedTo}.` : 'You are signed in with another account than before.'} Another account has published songs from this project too. Sign in with that one to see them or to take them down.
          </p>
        )}
        {problem && <p className="text-[11px] text-sas-danger mt-2 break-words" role="alert" data-testid="publish-problem">{problem}</p>}

        {!running && songsUnread && <p className="text-[11px] text-sas-brass mt-2" data-testid="publish-songs-unread">The list of the songs that you published from this project cannot be read just now. The songs are still on the site.</p>}
        {!running && songs.length > 0 && (
          <div className="mt-4 border-t border-sas-border pt-2" data-testid="publish-songs">
            <span className={LABEL}>Published from this project</span>
            <ul>
              {songs.map((song) => (
                <li key={song.id} className="flex flex-wrap items-center gap-2 py-1 text-[11px] text-sas-text">
                  <a className="truncate flex-1 basis-full sm:basis-40 leading-[36px] sm:leading-normal underline" href={song.link} target="_blank" rel="noopener noreferrer" title={song.link}>{song.title}</a>
                  <span className="basis-full sm:basis-auto text-sas-muted">{new Date(song.publishedAt).toLocaleDateString()} · {song.listed === null ? 'see the site' : song.listed ? 'everybody' : 'link only'}</span>
                  {asking === song.id ? (
                    <span className="contents" role="group" aria-label={`Take down ${song.title}?`}>
                      <span data-focus-next tabIndex={-1}>The link stops working.</span>
                      <button className={BUTTON} data-testid="publish-take-down-yes" onClick={(): void => void takeDown(song.id)}>Take it down</button>
                      <button className={BUTTON} onClick={(): void => setAsking(null)}>Keep it</button>
                    </span>
                  ) : (
                    <>
                      <button className={BUTTON} data-testid="publish-update-glyphs" aria-label={`Update the Glyphs of ${song.title}`} title="Shows the song with the Glyphs that its scenes have now. Nothing is uploaded again." disabled={glyphs !== null && !glyphs.words} onClick={(): void => void updateGlyphs(song)}>{glyphs?.id === song.id && !glyphs.words ? 'Updating…' : 'Update Glyphs'}</button>
                      <button className={BUTTON} data-testid="publish-take-down" aria-label={`Take down ${song.title}`} onClick={(): void => setAsking(song.id)}>Take down</button>
                    </>
                  )}
                </li>
              ))}
            </ul>
            <p className="text-[11px] text-sas-muted" role="status" data-testid="publish-glyphs-state">{glyphs?.words ?? ''}</p>
          </div>
        )}
      </div>
    </div>
  );
};
