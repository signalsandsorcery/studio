/**
 * The Transitions tab of the Arranger: every way from one scene of the song to another. For each: the kinds that suit the two
 * scenes, have one made, listen to what came, and choose one or none for the song file.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';

import type { TransitionType } from '../../../shared/sasplay/song-bridge';
import type { SceneTransitions, TransitionPair, TransitionPairList, TransitionProgress, TransitionWish } from '../../../shared/types/song-transitions.types';
import { plainError } from '../../../shared/plain-error';
import { ArcaneSpinner } from '../ArcaneSpinner';

const KINDS: Record<TransitionType, string> = { 'drum-fill': 'Drum fill', riser: 'Riser', 'filter-sweep': 'Filter sweep', breakdown: 'Breakdown' };
const BUTTON = 'min-h-[36px] sm:min-h-0 px-2 py-1 rounded text-[11px] border border-sas-border text-sas-text hover:border-sas-accent disabled:opacity-40';
const SELECT = 'min-h-[36px] sm:min-h-0 px-1 py-1 text-base sm:text-[11px] bg-sas-panel-alt border border-sas-border rounded-sm text-sas-text';
const bars = (count: number): string => `${count} ${count === 1 ? 'bar' : 'bars'}`;
const isMissing = ({ blocked, made }: TransitionPair): boolean => !blocked && made.length === 0;

/** Plays the sound with the browser's own player. It is fetched when it is asked for. */
const Listen: React.FC<{ transitions: SceneTransitions; option: string; label: string; onProblem(error: string): void }> = ({ transitions, option, label, onProblem }) => {
  const [url, setUrl] = useState<string>();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => (url ? (): void => URL.revokeObjectURL(url) : undefined), [url]);
  const load = async (): Promise<void> => {
    const reply = await transitions.sound(option);
    if (!mounted.current) return;
    if (reply.ok) setUrl(URL.createObjectURL(new Blob([reply.data], { type: 'audio/wav' })));
    else onProblem(plainError(reply.error, 'This transition cannot be played. Make another one.'));
  };
  return url
    ? <audio controls autoPlay src={url} aria-label={label} className="h-8 flex-1 min-w-[12rem]" />
    : <button type="button" className={BUTTON} data-testid="transition-listen" aria-label={label} onClick={(): void => void load()}>Listen</button>;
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
}

export const TransitionsTab: React.FC<TransitionsTabProps> = ({
  transitions,
  boundProjectId,
  arrangement,
  onSummaryChange,
  onShowComposer,
}) => {
  const [list, setList] = useState<TransitionPairList | null>(null);
  const [wishes, setWishes] = useState<Record<string, { type?: TransitionType; bars?: number }>>({});
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<TransitionProgress | null>(null);
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState<{ pair: string | null; error: string } | null>(null);
  const mounted = useRef(true);
  /** Counts the questions, so that the answer to an older one does not undo a newer one. */
  const asked = useRef(0);

  const show = useCallback(async (question: Promise<Awaited<ReturnType<SceneTransitions['list']>>>, pair: string | null, words: string): Promise<void> => {
    const mine = (asked.current += 1);
    const reply = await question;
    if (!mounted.current || mine !== asked.current) return;
    if (reply.ok) setList(reply.data);
    else setProblem({ pair, error: plainError(reply.error, words) });
  }, []);
  const read = useCallback((): Promise<void> => show(transitions.list(), null, 'The transitions cannot be shown. Close the tab, then open it again.'), [show, transitions]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    setProblem(null);
    void read();
  }, [read, boundProjectId, arrangement]);
  useEffect(() => transitions.onChanged(() => void read()), [transitions, read]);
  useEffect(() => transitions.onProgress((now) => { if (mounted.current) setProgress(now); }), [transitions]);

  const make = async (all: TransitionWish[]): Promise<void> => {
    setProblem(null);
    setAsking(false);
    setProgress(null);
    setBusy(true);
    const reply = await transitions.make(all);
    if (!mounted.current) return;
    setBusy(false);
    setProgress(null);
    if (!reply.ok) setProblem({ pair: all.length === 1 ? all[0].pair : null, error: plainError(reply.error, 'The transition could not be made. Try again.') });
    await read();
  };

  const choose = (pair: TransitionPair, option: string | null): void => {
    setProblem(null);
    // At once: a button that jumps back until the choice is stored looks refused.
    setList((now) => now && { ...now, pairs: now.pairs.map((one) => (one.id === pair.id ? { ...one, chosen: option } : one)) });
    void show(transitions.choose(pair.id, option), pair.id, 'That could not be changed. Try again.');
  };

  const validList = list && list.projectId === boundProjectId ? list : null;
  const pairsCount = validList ? validList.pairs.length : 0;
  const chosenCount = validList ? validList.pairs.filter((pair) => pair.chosen !== null).length : 0;
  useEffect(() => {
    onSummaryChange?.({ pairs: pairsCount, chosen: chosenCount, busy });
  }, [onSummaryChange, pairsCount, chosenCount, busy]);

  if (!validList || !list) {
    const errText = problem?.error ?? 'Reading the scenes…';
    const needsNotes = Boolean(problem?.error && /add notes|arranged layer/i.test(problem.error));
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
                    <span>Set a scene contract in <strong className="text-sas-text font-normal">Chords</strong></span>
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
  const missing = list.pairs.filter(isMissing);
  const chosen = list.pairs.filter((pair) => pair.chosen !== null).length;
  const { left } = list;
  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-3" data-testid="transitions-tab">
      <p className="text-[11px] text-sas-muted mb-2" data-testid="transitions-cost">
        A transition is made from your music and stands between two scenes in the song file and in the published song: the Arranger does not play it. The end of one scene and the start of the next are sent to make it.
        {' '}Each one that is made uses up one of your account&apos;s transitions for the day, also when you do not take it{left === null ? '' : `: ${left} left today`}.
      </p>
      <div className="flex flex-wrap items-center gap-2 mb-2">
        <span className="text-[11px] text-sas-text" data-testid="transitions-count">{list.pairs.length} ways between {list.pairs.length === 1 ? 'scenes' : 'the scenes'}, {chosen} with a transition</span>
        {busy ? (
          <button type="button" className={BUTTON} data-testid="transition-cancel" onClick={(): void => void transitions.stop()}>Stop</button>
        ) : asking ? (
          <span className="flex flex-wrap items-center gap-2 text-[11px] text-sas-text" data-testid="transitions-ask">
            Make {missing.length}? They use {missing.length} of your account&apos;s transitions for the day.
            <button type="button" className={BUTTON} data-testid="transitions-make-yes" onClick={(): void => void make(missing.map((pair) => ({ pair: pair.id, ...wishes[pair.id] })))}>Make them</button>
            <button type="button" className={BUTTON} onClick={(): void => setAsking(false)}>Not now</button>
          </span>
        ) : missing.length > 0 && (
          <button type="button" className={BUTTON} data-testid="transitions-make-missing" disabled={!list.signedIn || left === 0} onClick={(): void => setAsking(true)}>Make the {missing.length} missing…</button>
        )}
        {busy && progress && progress.of > 1 && <span className="text-[11px] text-sas-muted" role="status" data-testid="transitions-progress">{progress.done + 1} of {progress.of}</span>}
      </div>
      {!list.signedIn && <p className="text-[11px] text-yellow-300 mb-2" data-testid="transitions-sign-in">Sign in to make transitions.</p>}
      {problem && !list.pairs.some(({ id }) => id === problem.pair) && <p className="text-[11px] text-red-300 mb-2" role="alert" data-testid="transition-problem">{problem.error}</p>}
      {!list.pairs.length && (
        <div
          className="my-3 sas-modal-frame rounded-lg p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3"
          data-testid="transitions-none"
        >
          <div className="flex items-start gap-2.5">
            <span aria-hidden="true" className="text-sas-accent mt-0.5 leading-none">✦</span>
            <p className="text-xs text-sas-muted leading-relaxed">
              A transition needs two scenes in the arrangement.
            </p>
          </div>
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
        {list.pairs.map((pair) => {
          const [best] = pair.proposals;
          const type = wishes[pair.id]?.type ?? best?.type ?? 'drum-fill';
          const usable = pair.bars.filter((count) => type !== 'breakdown' || count > 1);
          const wished = wishes[pair.id]?.bars ?? pair.proposals.find((one) => one.type === type)?.bars ?? 2;
          const length = usable.includes(wished) ? wished : usable[0];
          const wish = (change: { type?: TransitionType; bars?: number }): void => setWishes((all) => ({ ...all, [pair.id]: { type, bars: length, ...change } }));
          const way = `${pair.from} to ${pair.to}`;
          const why = pair.proposals.find((one) => one.type === type)?.why;
          return (
            <li key={pair.id} className="py-2 border-t border-sas-border" data-testid="transition-pair" data-way={way}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] text-sas-text flex-1 min-w-[8rem] truncate">
                  {pair.from} → {pair.to}
                  <span className="text-sas-muted"> · {pair.inSong ? `in the song${pair.inSong > 1 ? ` ${pair.inSong} times` : ''}` : 'when a listener jumps'}</span>
                </span>
                {pair.blocked || !usable.length ? <span className="text-[11px] text-sas-muted">{pair.blocked ?? 'The bars are too long here for a transition.'}</span> : (
                  <>
                    <select className={SELECT} data-testid="transition-kind" aria-label={`Kind of transition, ${way}`} value={type} disabled={busy} onChange={(e): void => wish({ type: e.target.value as TransitionType })}>
                      {(Object.keys(KINDS) as TransitionType[]).filter((kind) => kind !== 'breakdown' || pair.bars.some((count) => count > 1)).map((kind) => (
                        <option key={kind} value={kind}>{KINDS[kind]}{pair.proposals.some((one) => one.type === kind) ? ' (suits)' : ''}</option>
                      ))}
                    </select>
                    <select className={SELECT} aria-label={`Length of the transition, ${way}`} value={length} disabled={busy} onChange={(e): void => wish({ bars: Number(e.target.value) })}>
                      {usable.map((one) => <option key={one} value={one}>{bars(one)}</option>)}
                    </select>
                    <button type="button" className={BUTTON} data-testid="transition-make" aria-label={`Make a transition, ${way}`} disabled={!list.signedIn || busy || left === 0} onClick={(): void => void make([{ pair: pair.id, type, bars: length }])}>{pair.made.length ? 'Make another' : 'Make one'}</button>
                  </>
                )}
              </div>
              {why && <p className="text-[11px] text-sas-muted mt-1" data-testid="transition-why">{why}</p>}
              {busy && progress?.pair === pair.id && <p className="text-[11px] text-sas-muted mt-1" role="status" data-testid="transition-progress">{progress.message}…</p>}
              {problem?.pair === pair.id && <p className="text-[11px] text-red-300 mt-1" role="alert" data-testid="transition-problem">{problem.error}</p>}
              {pair.made.length > 0 && (
                <fieldset className="mt-1" disabled={busy}>
                  <legend className="sr-only">Transition, {way}</legend>
                  <label className="flex items-center gap-2 text-[11px] text-sas-text py-1">
                    <input type="radio" name={`transition-${pair.id}`} data-testid="transition-none" checked={pair.chosen === null} onChange={(): void => choose(pair, null)} />
                    None: {pair.inSong ? 'the scenes follow each other as arranged' : 'the jump fades'}
                  </label>
                  {pair.made.map((made, index) => {
                    const name = `${index + 1}. ${KINDS[made.type]}, ${bars(made.bars)}`;
                    return (
                      <div key={made.id} className="flex flex-wrap items-center gap-2 py-1" data-testid="transition-made">
                        <label className="flex items-center gap-2 text-[11px] text-sas-text whitespace-nowrap">
                          <input type="radio" name={`transition-${pair.id}`} checked={pair.chosen === made.id} onChange={(): void => choose(pair, made.id)} />
                          {name}
                        </label>
                        <Listen transitions={transitions} option={made.id} label={`Listen: ${name}, ${way}`} onProblem={(error): void => setProblem({ pair: pair.id, error })} />
                        <button type="button" className={BUTTON} data-testid="transition-remove" aria-label={`Delete: ${name}, ${way}`} onClick={(): void => void show(transitions.remove(made.id), pair.id, 'It could not be deleted. Try again.')}>Delete</button>
                        {made.note && <p className="basis-full text-[11px] text-yellow-300" data-testid="transition-note">{made.note}</p>}
                        {made.changed && <p className="basis-full text-[11px] text-yellow-300" data-testid="transition-changed">Its scenes have changed since it was made. Listen before you use it.</p>}
                      </div>
                    );
                  })}
                </fieldset>
              )}
            </li>
          );
        })}
      </ul>
      {list.notInSong.length > 0 && <p className="text-[11px] text-sas-muted mt-2" data-testid="transitions-not-in-song">Not in the arrangement, so not in the song file: {list.notInSong.join(', ')}.</p>}
    </div>
  );
};
