/**
 * Section duel — the client's mirror of one king-of-the-hill session.
 *
 * A duel holds one section of a draft still and renders two short clips of
 * it: A (the incumbent — the standing version) and B (a challenger). One tap
 * picks. The winner is the next incumbent, the gateway queues the next pair
 * in the same request, and the incumbent is "settled" once it has held
 * SETTLE_WINS challengers in a row (`DuelSession.settled` — the server
 * decides; SETTLE_WINS only lets the client say so when a pick response
 * queues nothing further).
 *
 * The rules, so a phone that dropped mid-pick can be reasoned about:
 *
 *   1. The SERVER session is the truth for the streak (`incumbentWins`), the
 *      round count and `settled`. The reducer mirrors whatever the last pick
 *      / GET returned and never counts on its own.
 *   2. Anything about a draft or a duel that is not the one on screen is
 *      ignored: a 202 that lands after the mix was switched, a stale poll
 *      for a previous pair. `RESET` (draft switch) returns to INITIAL_DUEL.
 *   3. A pick is one-shot: it is accepted only in `ready`, moves to
 *      `picking`, and is resolved by `NEXT` — a new pair (→ `queued`),
 *      nothing (→ `settled` when the streak says so, otherwise `failed`
 *      with the reason the client can see: the draft's duel cap).
 *   4. Silence writes nothing. "Can't tell · skip" never posts a pick; it is
 *      `CONTINUE` — ask the gateway for another pair, keep the session as it
 *      stands. `CONTINUE` is also "keep duelling" after settled and "try
 *      again" after a failure.
 *   5. `listening` follows the clip elements' own play/pause events (never a
 *      play() promise): `LISTEN {side, playing:true}` sets it, and a pause
 *      only clears it when it was that side — A's late pause event cannot
 *      cancel B's play.
 *   6. `queued` covers both server states `queued` and `rendering` — the
 *      panel shows one spinner line for both; the DuelDetail carries the
 *      exact state for anything that needs it.
 */

export type DuelSide = 'a' | 'b';
export type DuelWinner = 'a' | 'b' | 'both_bad';
export type DuelVary = 'auto' | 'everything' | 'entry' | 'units' | 'hold';
export type DuelServerState = 'queued' | 'rendering' | 'ready' | 'failed';

/** `GET/POST /v1/arranger/drafts/{draft_id}/duels[/{duel_id}]` — one pair. */
export interface DuelDetail {
  duel_id: string;
  draft_id: string;
  block_id: string;
  section_handle: string;
  section_key: string;
  round: number;
  stage: 'reroll' | 'one_knob';
  vary: string;
  /** 'a' when A is the standing version; null after a both_bad reroll (two fresh challengers). */
  incumbent_side: 'a' | null;
  state: DuelServerState;
  error: string | null;
  winner: DuelWinner | null;
  /** Presigned clip urls (TTL 3600); null until the pair is ready. */
  a_url: string | null;
  b_url: string | null;
  created_at: string;
  rendered_at: string | null;
}

/** The folded (draft, block) session — what the streak actually is. */
export interface DuelSession {
  block_id: string;
  section_handle: string;
  rounds: number;
  incumbent_wins: number;
  settled: boolean;
  champion_side: DuelSide | null;
  /** True when the standing recipe differs from the draft's own block — i.e. Apply changes something. */
  champion_differs: boolean;
  tried_modes: string[];
  reroll_both: boolean;
  cap: { used: number; limit: number };
}

/** The incumbent has held this many challengers in a row ⇒ settled. Mirrors the gateway's rule. */
export const SETTLE_WINS = 3;

export type DuelPhase = 'idle' | 'queued' | 'ready' | 'picking' | 'settled' | 'failed';

export interface DuelState {
  draftId: string | null;
  /** The section's `block_id`. */
  sectionId: string | null;
  sectionLabel: string | null;
  /** The pair on screen; null while the POST that creates one is in flight. */
  duelId: string | null;
  phase: DuelPhase;
  /** The current pair's round number (1-based), from the DuelDetail. */
  round: number;
  /** Server streak — how many challengers the incumbent has beaten in a row. */
  incumbentWins: number;
  /** Which side is the standing version; null = two fresh challengers. */
  incumbentSide: 'a' | null;
  listening: DuelSide | null;
  vary: DuelVary;
  /** The draft's duel cap is used up — a pick can queue no next pair. */
  capped: boolean;
  error: string | null;
}

export const INITIAL_DUEL: DuelState = {
  draftId: null,
  sectionId: null,
  sectionLabel: null,
  duelId: null,
  phase: 'idle',
  round: 0,
  incumbentWins: 0,
  incumbentSide: null,
  listening: null,
  vary: 'auto',
  capped: false,
  error: null,
};

export type DuelEvent =
  /** The ⚔ button: a new session for this section — the POST is in flight. */
  | { type: 'START'; draftId: string; sectionId: string; sectionLabel: string; vary?: DuelVary }
  /** The POST landed (202): this is the pair the gateway is rendering. */
  | { type: 'QUEUED'; duel: DuelDetail }
  /** Server truth arrived — a poll (duel only) or a pick response (both). */
  | { type: 'SYNC'; duel: DuelDetail | null; session: DuelSession | null }
  /** A clip element's play/pause event. */
  | { type: 'LISTEN'; side: DuelSide; playing: boolean }
  /** The pick request is in flight. */
  | { type: 'PICK'; winner: DuelWinner }
  /** The pick landed; `duel` is the pair the gateway queued next (or nothing). */
  | { type: 'NEXT'; duel: DuelDetail | null }
  | { type: 'FAIL'; error: string }
  /** Ask for another pair without a pick: skip, keep duelling, try again. */
  | { type: 'CONTINUE' }
  /** The vary chips (P2): how the NEXT challenger should differ; 'auto' = coarse-to-fine. */
  | { type: 'SET_VARY'; vary: DuelVary }
  | { type: 'RESET' };

/** Rule 6: two server states, one client phase. */
function phaseForServerState(state: DuelServerState): DuelPhase {
  switch (state) {
    case 'ready':
      return 'ready';
    case 'failed':
      return 'failed';
    default:
      return 'queued';
  }
}

/** Rule 2: is this DuelDetail about the session on screen at all? */
function belongsHere(state: DuelState, duel: DuelDetail): boolean {
  return duel.draft_id === state.draftId && duel.block_id === state.sectionId;
}

/** Take a pair as the one on screen (from QUEUED or NEXT). */
function adoptPair(state: DuelState, duel: DuelDetail): DuelState {
  return {
    ...state,
    duelId: duel.duel_id,
    phase: phaseForServerState(duel.state),
    round: duel.round,
    incumbentSide: duel.incumbent_side,
    listening: null,
    error: duel.state === 'failed' ? (duel.error ?? 'The pair failed to render') : null,
  };
}

/** Rule 1: mirror the session's numbers; never derive them. */
function mirrorSession(state: DuelState, session: DuelSession): DuelState {
  return {
    ...state,
    incumbentWins: session.incumbent_wins,
    capped: session.cap.used >= session.cap.limit,
  };
}

export function nextDuelState(state: DuelState, event: DuelEvent): DuelState {
  switch (event.type) {
    case 'START':
      return {
        ...INITIAL_DUEL,
        draftId: event.draftId,
        sectionId: event.sectionId,
        sectionLabel: event.sectionLabel,
        vary: event.vary ?? 'auto',
        phase: 'queued',
      };

    case 'RESET':
      return INITIAL_DUEL;

    case 'QUEUED': {
      // Only the POST we are waiting on (rule 2) — a late 202 for a session
      // that was reset or superseded is dropped.
      if (state.phase !== 'queued' || state.duelId !== null) return state;
      if (!belongsHere(state, event.duel)) return state;
      return adoptPair(state, event.duel);
    }

    case 'SYNC': {
      if (state.phase === 'idle') return state;
      let next = state;
      const { duel, session } = event;
      if (duel && duel.duel_id === state.duelId && belongsHere(state, duel)) {
        if (duel.state === 'failed') {
          next = { ...next, phase: 'failed', error: duel.error ?? 'The pair failed to render' };
        } else if (next.phase === 'queued' && duel.state === 'ready') {
          next = { ...next, phase: 'ready', error: null };
        }
        // `picking`/`ready`/`settled` never move on a poll: the pick's own
        // NEXT decides what comes after (rule 3).
        next = { ...next, round: duel.round, incumbentSide: duel.incumbent_side };
      }
      if (session) {
        next = mirrorSession(next, session);
        // The gateway settled the session on this pick; a NEXT of null will
        // agree, a NEXT with a pair (it never sends one when settled) wins.
        if (session.settled && next.phase === 'picking') next = { ...next, phase: 'settled' };
      }
      return next;
    }

    case 'LISTEN': {
      if (event.playing) return state.listening === event.side ? state : { ...state, listening: event.side };
      // Rule 5: a pause clears only its own side.
      return state.listening === event.side ? { ...state, listening: null } : state;
    }

    case 'PICK':
      if (!canPick(state)) return state;
      return { ...state, phase: 'picking', listening: null, error: null };

    case 'NEXT': {
      if (state.phase !== 'picking' && state.phase !== 'settled') return state;
      if (event.duel) {
        if (!belongsHere(state, event.duel)) return state;
        return adoptPair(state, event.duel);
      }
      if (state.phase === 'settled' || state.incumbentWins >= SETTLE_WINS) {
        return { ...state, phase: 'settled', duelId: null, listening: null, error: null };
      }
      return {
        ...state,
        phase: 'failed',
        duelId: null,
        listening: null,
        error: state.capped
          ? 'This draft has used all its duels — apply the winners to a new mix to keep going.'
          : 'The gateway queued no next pair.',
      };
    }

    case 'FAIL':
      if (state.phase === 'idle') return state;
      return { ...state, phase: 'failed', listening: null, error: event.error };

    case 'SET_VARY':
      return state.vary === event.vary ? state : { ...state, vary: event.vary };
    case 'CONTINUE': {
      // Rule 4: skip / keep duelling / try again — the session stands.
      if (state.phase !== 'ready' && state.phase !== 'settled' && state.phase !== 'failed') return state;
      return { ...state, phase: 'queued', duelId: null, listening: null, error: null };
    }

    default:
      return state;
  }
}

// ---- selectors ------------------------------------------------------------

/** A pick is accepted only for a ready, unpicked pair (rule 3). */
export function canPick(state: DuelState): boolean {
  return state.phase === 'ready' && state.duelId !== null;
}

export function isSettled(state: DuelState): boolean {
  return state.phase === 'settled';
}

/** The `.status` line under the clips — one sentence per phase. */
export function statusLine(state: DuelState): string {
  const held =
    state.incumbentWins === 1 ? 'has held 1 round' : `has held ${state.incumbentWins} rounds`;
  switch (state.phase) {
    case 'idle':
      return '';
    case 'queued':
      return state.duelId === null
        ? 'Asking for a pair…'
        : 'Rendering the pair… seconds, not minutes';
    case 'ready':
      return state.incumbentSide === null
        ? `Round ${state.round} · two fresh challengers — which is closer?`
        : state.incumbentWins === 0
          ? `Round ${state.round} · A is the standing version, B a full reroll`
          : `Round ${state.round} · A ${held} — B changes one thing`;
    case 'picking':
      return 'Recording your pick…';
    case 'settled':
      return `A ${held} — settled`;
    case 'failed':
      return state.error ?? 'The duel failed';
    default:
      return '';
  }
}
