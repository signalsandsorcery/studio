/** "Between the sections" in Publish…: have a transition made for a place, listen to what came, and choose one or none. */
import React, { useEffect, useRef, useState } from 'react';

import type { MadeTransition, SongJoin, SongPublishing } from '../../../shared/types/song-publish.types';
import type { TransitionType } from '../../../shared/sasplay/song-bridge';
import { plainError } from '../../../shared/plain-error';

const KINDS: Record<TransitionType, string> = { 'drum-fill': 'Drum fill', riser: 'Riser', 'filter-sweep': 'Filter sweep', breakdown: 'Breakdown' };
const BUTTON = 'min-h-[36px] sm:min-h-0 px-2 py-1 rounded text-[11px] border border-sas-border text-sas-text hover:border-sas-accent disabled:opacity-40';
const SELECT = 'min-h-[36px] sm:min-h-0 px-1 py-1 text-base sm:text-[11px] bg-sas-panel-alt border border-sas-border rounded-sm text-sas-text';
const bars = (count: number): string => `${count} ${count === 1 ? 'bar' : 'bars'}`;

/** The sound with the browser's own player. */
const Listen: React.FC<{ sound: Blob; label: string }> = ({ sound, label }) => {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const made = URL.createObjectURL(sound);
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [sound]);
  return <audio controls preload="metadata" src={url} aria-label={label} className="h-8 flex-1 min-w-[12rem]" />;
};

export interface SongTransitionsProps {
  publishing: SongPublishing;
  signedIn: boolean;
  /** A transition is being made: the song waits for it. */
  onBusy(busy: boolean): void;
  /** Another one is chosen, so the song's length has changed. */
  onChanged(): void;
}

export const SongTransitions: React.FC<SongTransitionsProps> = ({ publishing, signedIn, onBusy, onChanged }) => {
  const [joins, setJoins] = useState<SongJoin[]>([]);
  const [wishes, setWishes] = useState<Record<string, { type?: TransitionType; bars?: number }>>({});
  const [busy, setBusy] = useState<{ join: string; message: string } | null>(null);
  const [problem, setProblem] = useState<{ join: string; error: string } | null>(null);
  const [left, setLeft] = useState<number | null>(null);
  const stop = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  /** Counts the choices, so that the answer to an older one does not undo a newer one. */
  const choices = useRef(0);

  useEffect(() => {
    mounted.current = true;
    void publishing.joins().then((reply) => { if (mounted.current && reply.ok) setJoins(reply.data); });
    return () => {
      mounted.current = false;
      stop.current?.abort();
    };
  }, [publishing]);

  const make = async (join: SongJoin, type: TransitionType, count: number): Promise<void> => {
    const abort = new AbortController();
    stop.current = abort;
    setProblem(null);
    setBusy({ join: join.id, message: 'Starting' });
    onBusy(true);
    const reply = await publishing.makeTransition({ join: join.id, type, bars: count }, (message) => {
      if (mounted.current && !abort.signal.aborted) setBusy({ join: join.id, message });
    }, abort.signal);
    if (!mounted.current) return;
    setBusy(null);
    onBusy(false);
    if (!reply.ok) {
      setProblem({ join: join.id, error: plainError(reply.error, 'The transition could not be made. Try again.') });
      return;
    }
    setJoins(reply.data.joins);
    setLeft(reply.data.left);
    onChanged();
  };

  const choose = async (join: SongJoin, made: string | null): Promise<void> => {
    const show = (chosen: string | null): void => setJoins((now) => now.map((one) => (one.id === join.id ? { ...one, chosen } : one)));
    show(made); // at once: a button that jumps back until the choice is stored looks refused
    const mine = (choices.current += 1);
    const reply = await publishing.chooseTransition(join.id, made);
    if (!mounted.current) return;
    if (mine === choices.current) {
      if (reply.ok) setJoins(reply.data);
      else {
        show(join.chosen);
        setProblem({ join: join.id, error: plainError(reply.error, 'That could not be changed. Try again.') });
      }
    }
    onChanged();
  };

  if (!joins.length) return null;
  const chosen = joins.filter((join) => join.chosen !== null).length;
  return (
    <details className="mb-3 border border-sas-border rounded-sm p-2" data-testid="publish-transitions">
      <summary className="text-xs text-sas-text cursor-pointer">Transitions between the sections{chosen ? ` (${chosen})` : ''}</summary>
      <p className="text-[11px] text-sas-muted my-2" data-testid="transitions-cost">
        A transition is made from your music and put between two sections, so the song gets longer. The end of one section and the start of the next are sent to make it.
        {' '}Each one that is made uses up one of your account&apos;s transitions for the day, also when you do not take it{left === null ? '' : `: ${left} left today`}.
        {' '}They are in the published song only, and here until you close or reload Studio.
      </p>
      <ul>
        {joins.map((join) => {
          const { type = 'drum-fill' as TransitionType, bars: count = join.bars.includes(2) ? 2 : join.bars[0] } = wishes[join.id] ?? {};
          const wish = (change: { type?: TransitionType; bars?: number }): void => setWishes((all) => ({ ...all, [join.id]: { ...all[join.id], ...change } }));
          const place = `${join.from} to ${join.to}`;
          const usable = join.bars.filter((one) => type !== 'breakdown' || one > 1);
          const length = usable.includes(count) ? count : usable[0];
          return (
            <li key={join.id} className="py-2 border-t border-sas-border" data-testid="transition-place">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] text-sas-text flex-1 min-w-[8rem] truncate">{join.from} → {join.to}</span>
                {join.blocked || !usable.length ? <span className="text-[11px] text-sas-muted">{join.blocked ?? 'The bars are too long here for a transition.'}</span> : (
                  <>
                    <select className={SELECT} aria-label={`Kind of transition, ${place}`} value={type} disabled={busy !== null} onChange={(e): void => wish({ type: e.target.value as TransitionType })}>
                      {(Object.keys(KINDS) as TransitionType[]).map((kind) => <option key={kind} value={kind}>{KINDS[kind]}</option>)}
                    </select>
                    <select className={SELECT} aria-label={`Length of the transition, ${place}`} value={length} disabled={busy !== null} onChange={(e): void => wish({ bars: Number(e.target.value) })}>
                      {usable.map((one) => <option key={one} value={one}>{bars(one)}</option>)}
                    </select>
                    {busy?.join === join.id
                      ? <button type="button" className={BUTTON} data-testid="transition-cancel" onClick={(): void => stop.current?.abort()}>Cancel</button>
                      : <button type="button" className={BUTTON} data-testid="transition-make" aria-label={`Make a transition, ${place}`} disabled={!signedIn || busy !== null || left === 0} onClick={(): void => void make(join, type, length)}>{join.made.length ? 'Make another' : 'Make one'}</button>}
                  </>
                )}
              </div>
              {busy?.join === join.id && <p className="text-[11px] text-sas-muted mt-1" role="status" data-testid="transition-progress">{busy.message}…</p>}
              {problem?.join === join.id && <p className="text-[11px] text-red-300 mt-1" role="alert" data-testid="transition-problem">{problem.error}</p>}
              {join.made.length > 0 && (
                <fieldset className="mt-1" disabled={busy !== null}>
                  <legend className="sr-only">Transition, {place}</legend>
                  <label className="flex items-center gap-2 text-[11px] text-sas-text py-1">
                    <input type="radio" name={`transition-${join.id}`} data-testid="transition-none" checked={join.chosen === null} onChange={(): void => void choose(join, null)} />
                    None: the sections follow each other as arranged
                  </label>
                  {join.made.map((made: MadeTransition, index) => {
                    const name = `${index + 1}. ${KINDS[made.type]}, ${bars(made.bars)}`;
                    return (
                      <div key={made.id} className="flex flex-wrap items-center gap-2 py-1" data-testid="transition-made">
                        <label className="flex items-center gap-2 text-[11px] text-sas-text whitespace-nowrap">
                          <input type="radio" name={`transition-${join.id}`} checked={join.chosen === made.id} onChange={(): void => void choose(join, made.id)} />
                          {name}
                        </label>
                        <Listen sound={made.sound} label={`Listen: ${name}, ${place}`} />
                        {made.note && <p className="basis-full text-[11px] text-yellow-300" data-testid="transition-note">{made.note}</p>}
                      </div>
                    );
                  })}
                </fieldset>
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
};
