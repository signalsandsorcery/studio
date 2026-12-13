/**
 * The duel panel: two short clips of ONE section — A (the standing version)
 * and B (a challenger) — and one tap that says which is better.
 *
 * It owns its own two <audio> elements. The Player's main element has an
 * `emptied` handler that zeroes the playhead store and a src bound to the
 * draft; borrowing it for clips would rewind the mix every time a pair
 * arrived. Clip src is bound per DUEL (the urls are presigned and rotate on
 * every refetch — lib/audioBinding.ts, same rule as the main element), so a
 * poll never restarts a clip mid-listen.
 *
 * Only one thing plays at a time: Listen A pauses B and vice versa, a clip
 * starting pauses the main mix (`onListen` → the Player), and the main mix
 * starting pauses both clips (`mainPlaying`). `listening` in the reducer is
 * driven by the elements' own play/pause events, never by a play() promise
 * (lib/safePlay.ts explains why that promise cannot be trusted).
 *
 * The escape hatches stay visible: "Both bad" is a real pick (both lose to
 * the session's next winner); "Can't tell" is a skip — no pick is posted,
 * the gateway is simply asked for another pair. Silence writes nothing.
 */
import { useEffect, useRef, type MutableRefObject } from 'react';

import { bindingForDraft, rebindAfterError, type AudioBinding } from '../lib/audioBinding';
import {
  canPick,
  isSettled,
  SETTLE_WINS,
  statusLine,
  type DuelDetail,
  type DuelSession,
  type DuelSide,
  type DuelState,
  type DuelWinner,
  type DuelVary,
} from '../lib/duel';
import { safePlay } from '../lib/safePlay';

export interface DuelPanelProps {
  state: DuelState;
  /** The pair on screen (from `useDuel`); null until the 202 lands. */
  duel: DuelDetail | null;
  /** The folded session (from a pick or `useDuelSession`); null before the first. */
  session: DuelSession | null;
  /** A clip element's play/pause event — the Player pauses the mix on `playing`. */
  onListen: (side: DuelSide, playing: boolean) => void;
  onPick: (winner: DuelWinner) => void;
  /** Can't tell: ask for another pair WITHOUT posting a pick. */
  onSkip: () => void;
  /** Keep duelling after settled, or try again after a failure. */
  onContinue: () => void;
  onApply: () => void;
  onClose: () => void;
  applying: boolean;
  /** True while the main mix plays — the clips yield to it. */
  mainPlaying: boolean;
  /**
   * What the duel log adds up to for this project (P3 readback), as
   * one-line sentences — "for drop sections, half_entry entrances win…".
   * Empty until a few duels have been decided.
   */
  highlights?: string[];
  /** Vary chips (P2): how the NEXT challenger should differ. */
  onVary?: (vary: DuelVary) => void;
}

const VARY_CHIPS: Array<{ vary: DuelVary; label: string; title: string }> = [
  { vary: 'auto', label: 'auto', title: 'Coarse-to-fine: re-deal until the standing version wins once, then one knob at a time' },
  { vary: 'everything', label: 'everything', title: 'Re-deal the whole section' },
  { vary: 'entry', label: 'entry', title: 'Same layers, a different way in (entry mode)' },
  { vary: 'units', label: 'units', title: 'Same entry, a different alternative unit (needs alt-track groups)' },
  { vary: 'hold', label: 'hold', title: 'Same layers — loop the closing bars instead of playing through (or play through if the section already loops)' },
];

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

/**
 * One clip element: src bound per duel, play/pause reported upward, an
 * expired signature swapped in place after a media error. Returned as the
 * element's ref + the url to render so the two sides share one rule.
 */
function useClipBinding(
  side: DuelSide,
  duelId: string | null,
  url: string | null,
  onListen: (side: DuelSide, playing: boolean) => void
): { ref: MutableRefObject<HTMLAudioElement | null>; src: string | undefined } {
  const ref = useRef<HTMLAudioElement | null>(null);
  const bindingRef = useRef<AudioBinding | null>(null);
  const erroredRef = useRef(false);
  const listenRef = useRef(onListen);
  listenRef.current = onListen;

  // Bind per duel: the first non-null url for a pair sticks; rotations are
  // ignored. `bindingForDraft` is keyed by an id string — here `duelId:side`.
  const key = duelId ? `${duelId}:${side}` : null;
  let binding: AudioBinding | null = null;
  if (key) {
    const prev = bindingRef.current;
    binding = bindingForDraft(prev, key, url ?? undefined);
    // A pair can be queued (url null) when first bound; take the url once it exists.
    if (binding.url === undefined && url) binding = { draftId: key, url };
    if (erroredRef.current) {
      const fresh = rebindAfterError(binding, url ?? undefined);
      if (fresh) {
        binding = fresh;
        erroredRef.current = false;
      }
    }
  }
  bindingRef.current = binding;

  useEffect(() => {
    const audio = ref.current;
    if (!audio) return;
    const onPlay = (): void => listenRef.current(side, true);
    const onPause = (): void => listenRef.current(side, false);
    const onError = (): void => {
      erroredRef.current = true;
    };
    audio.addEventListener('play', onPlay);
    audio.addEventListener('pause', onPause);
    audio.addEventListener('ended', onPause);
    audio.addEventListener('emptied', onPause);
    audio.addEventListener('error', onError);
    return () => {
      audio.removeEventListener('play', onPlay);
      audio.removeEventListener('pause', onPause);
      audio.removeEventListener('ended', onPause);
      audio.removeEventListener('emptied', onPause);
      audio.removeEventListener('error', onError);
    };
  }, [side]);

  return { ref, src: binding?.url };
}

export function DuelPanel({
  state,
  duel,
  session,
  onListen,
  onPick,
  onSkip,
  onContinue,
  onApply,
  onClose,
  applying,
  mainPlaying,
  highlights,
  onVary,
}: DuelPanelProps): JSX.Element {
  const a = useClipBinding('a', state.duelId, duel?.a_url ?? null, onListen);
  const b = useClipBinding('b', state.duelId, duel?.b_url ?? null, onListen);

  // The main mix took the floor — both clips yield.
  useEffect(() => {
    if (!mainPlaying) return;
    a.ref.current?.pause();
    b.ref.current?.pause();
  }, [mainPlaying, a.ref, b.ref]);

  // A pick, a skip, a new pair: whatever was playing stops with the pair.
  useEffect(() => {
    if (state.phase === 'ready') return;
    a.ref.current?.pause();
    b.ref.current?.pause();
  }, [state.phase, state.duelId, a.ref, b.ref]);

  const pickable = canPick(state) && !!duel?.a_url && !!duel?.b_url;
  const busy = state.phase === 'queued' || state.phase === 'picking';
  const settled = isSettled(state);
  const handle = duel?.section_handle ?? session?.section_handle ?? state.sectionLabel ?? 'This section';
  const listenLabel = (side: DuelSide): string =>
    side === 'a'
      ? state.incumbentSide === 'a'
        ? 'A · standing'
        : 'A · fresh'
      : state.incumbentSide === 'a'
        ? 'B · challenger'
        : 'B · fresh';

  const listen = (side: DuelSide): void => {
    const self = side === 'a' ? a.ref.current : b.ref.current;
    const other = side === 'a' ? b.ref.current : a.ref.current;
    if (!self) return;
    if (!self.paused) {
      self.pause();
      return;
    }
    other?.pause();
    if (self.ended) self.currentTime = 0;
    void safePlay(self);
  };

  return (
    <div className={`duel-panel ${state.phase}`} role="group" aria-label={`Duel — ${handle}`}>
      <audio ref={a.ref} src={a.src} preload="auto" />
      <audio ref={b.ref} src={b.src} preload="auto" />

      <div className="duel-head">
        <span className="duel-title">
          ⚔ Duel · <span className="target-chip small section">{state.sectionLabel ?? handle}</span>
        </span>
        <span className="duel-round">
          {state.round > 0 ? `round ${state.round}` : ''}
          {session ? ` · ${session.cap.used}/${session.cap.limit}` : ''}
        </span>
        <button className="duel-close" title="Close the duel (the session is kept)" aria-label="Close duel" onClick={onClose}>
          ×
        </button>
      </div>

      {settled ? (
        <div className="duel-settled" role="status">
          <p className="duel-settled-text">
            <strong>{handle}</strong> has held {SETTLE_WINS} rounds
            {session?.champion_differs === false ? ' — and it is what this mix already plays.' : '.'}
          </p>
          <div className="duel-settled-actions">
            <button
              className="primary"
              disabled={applying || !session?.champion_differs}
              title={
                session?.champion_differs === false
                  ? 'Nothing to apply — the standing version is the mix itself'
                  : 'Render a new mix with every standing winner on this draft'
              }
              onClick={onApply}
            >
              {applying ? 'Applying…' : 'Apply to a new mix'}
            </button>
            <button onClick={onContinue}>Keep duelling</button>
          </div>
          {highlights && highlights.length > 0 && (
            <ul className="duel-highlights" aria-label="What is winning in this project">
              {highlights.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <>
          {/* Listen A | Listen B — one segmented strip, one at a time. */}
          <div className="zone-segments duel-listen" role="group" aria-label="Listen">
            {(['a', 'b'] as DuelSide[]).map((side) => (
              <button
                key={side}
                className={`zone-segment duel-listen-side ${state.listening === side ? 'active' : ''}`}
                disabled={!pickable}
                aria-pressed={state.listening === side}
                title={
                  side === 'a'
                    ? state.incumbentSide === 'a'
                      ? 'The standing version of this section, with one loop of the previous section as lead-in'
                      : 'A fresh version of this section'
                    : 'The challenger — same lead-in'
                }
                onClick={() => listen(side)}
              >
                {state.listening === side ? <PauseGlyph /> : <PlayGlyph />} {listenLabel(side)}
              </button>
            ))}
          </div>

          <div className="feedback-buttons duel-picks">
            <button
              className="verdict good duel-pick"
              disabled={!pickable}
              aria-label="A wins"
              title="A is better — it stays the standing version"
              onClick={() => onPick('a')}
            >
              <span className="verdict-glyph">A</span>
              <span className="verdict-word">wins</span>
            </button>
            <button
              className="verdict good duel-pick"
              disabled={!pickable}
              aria-label="B wins"
              title="B is better — it becomes the standing version"
              onClick={() => onPick('b')}
            >
              <span className="verdict-glyph">B</span>
              <span className="verdict-word">wins</span>
            </button>
          </div>

          <div className="duel-secondary">
            <button
              className="duel-secondary-button"
              disabled={!pickable}
              title="Neither works — both lose, the next pair is two fresh versions"
              onClick={() => onPick('both_bad')}
            >
              Both bad · reroll both
            </button>
            <button
              className="duel-secondary-button"
              disabled={!pickable}
              title="Not a verdict — nothing is recorded; just get another pair"
              onClick={onSkip}
            >
              Can't tell · skip
            </button>
          </div>

          {onVary && (
            <div className="duel-vary" role="group" aria-label="Next challenger varies">
              <span className="duel-vary-label">next pair varies:</span>
              {VARY_CHIPS.map((chip) => (
                <button
                  key={chip.vary}
                  type="button"
                  className={`chip duel-vary-chip ${state.vary === chip.vary ? 'on' : ''}`}
                  title={chip.title}
                  aria-pressed={state.vary === chip.vary}
                  onClick={() => onVary(chip.vary)}
                >
                  {chip.label}
                </button>
              ))}
            </div>
          )}

          <p className={`status duel-status ${state.phase === 'failed' ? 'error' : ''}`} role="status">
            {busy && <span className="banner-spinner duel-spinner" aria-hidden="true" />}
            {statusLine(state)}
            {state.phase === 'failed' && (
              <>
                {' '}
                <button type="button" className="link-button" onClick={onContinue}>
                  try again
                </button>
              </>
            )}
          </p>

          {/* A standing winner that differs from the mix can be applied at any
              time — a duel does not have to settle to be worth keeping. */}
          {session?.champion_differs && !busy && (
            <div className="duel-apply-row">
              <button
                className="primary"
                disabled={applying}
                title="Render a new mix with every standing winner on this draft"
                onClick={onApply}
              >
                {applying ? 'Applying…' : 'Apply winners to a new mix'}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
