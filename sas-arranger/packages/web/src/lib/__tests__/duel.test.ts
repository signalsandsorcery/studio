/**
 * The duel session as the phone sees it: one pair on screen, one tap picks,
 * the gateway's session numbers are the truth. These pin the transitions
 * that make a dropped request or a late response harmless — a stale 202
 * cannot resurrect a session the user left, a skip cannot count as a pick,
 * and the streak is never counted client-side.
 */
import { describe, expect, it } from 'vitest';

import {
  INITIAL_DUEL,
  SETTLE_WINS,
  canPick,
  isSettled,
  nextDuelState,
  statusLine,
  type DuelDetail,
  type DuelEvent,
  type DuelSession,
  type DuelState,
} from '../duel';

const DRAFT = 'draft-1';
const BLOCK = 'blk_02';

const detail = (id: string, extra?: Partial<DuelDetail>): DuelDetail => ({
  duel_id: id,
  draft_id: DRAFT,
  block_id: BLOCK,
  section_handle: 'B2',
  section_key: 'B2|scene-9|drop',
  round: 1,
  stage: 'reroll',
  vary: 'everything',
  incumbent_side: 'a',
  state: 'queued',
  error: null,
  winner: null,
  a_url: null,
  b_url: null,
  created_at: '2026-08-28T12:00:00Z',
  rendered_at: null,
  ...extra,
});

const session = (extra?: Partial<DuelSession>): DuelSession => ({
  block_id: BLOCK,
  section_handle: 'B2',
  rounds: 1,
  incumbent_wins: 0,
  settled: false,
  champion_side: 'a',
  champion_differs: false,
  tried_modes: [],
  reroll_both: false,
  cap: { used: 1, limit: 40 },
  ...extra,
});

const run = (events: DuelEvent[], from: DuelState = INITIAL_DUEL): DuelState =>
  events.reduce(nextDuelState, from);

const START: DuelEvent = { type: 'START', draftId: DRAFT, sectionId: BLOCK, sectionLabel: 'B2 · DROP' };

/** The state right after START: everything reset, waiting on the POST. */
const STARTED: DuelState = {
  ...INITIAL_DUEL,
  draftId: DRAFT,
  sectionId: BLOCK,
  sectionLabel: 'B2 · DROP',
  phase: 'queued',
};

/** A ready round-1 pair on screen. */
const READY_1: DuelState = { ...STARTED, duelId: 'd1', round: 1, incumbentSide: 'a', phase: 'ready' };

describe('nextDuelState — the happy path', () => {
  it('START → QUEUED → SYNC(ready) → PICK a → SYNC(wins 1) → NEXT queues round 2', () => {
    let state = run([START]);
    expect(state).toEqual(STARTED);

    state = run([{ type: 'QUEUED', duel: detail('d1') }], state);
    expect(state).toEqual({ ...STARTED, duelId: 'd1', round: 1, incumbentSide: 'a' });
    expect(canPick(state)).toBe(false);

    state = run([{ type: 'SYNC', duel: detail('d1', { state: 'rendering' }), session: null }], state);
    expect(state.phase).toBe('queued');

    state = run(
      [{ type: 'SYNC', duel: detail('d1', { state: 'ready', a_url: 'a', b_url: 'b' }), session: null }],
      state
    );
    expect(state).toEqual(READY_1);
    expect(canPick(state)).toBe(true);

    state = run([{ type: 'PICK', winner: 'a' }], state);
    expect(state).toEqual({ ...READY_1, phase: 'picking' });
    expect(canPick(state)).toBe(false);

    state = run(
      [
        {
          type: 'SYNC',
          duel: detail('d1', { state: 'ready', winner: 'a' }),
          session: session({ incumbent_wins: 1, cap: { used: 2, limit: 40 } }),
        },
        { type: 'NEXT', duel: detail('d2', { round: 2, stage: 'one_knob', vary: 'entry' }) },
      ],
      state
    );
    expect(state).toEqual({
      ...READY_1,
      duelId: 'd2',
      round: 2,
      incumbentWins: 1,
      phase: 'queued',
    });
  });

  it('a ready QUEUED pair (a reused clip) is pickable immediately', () => {
    const state = run([START, { type: 'QUEUED', duel: detail('d1', { state: 'ready' }) }]);
    expect(state).toEqual(READY_1);
  });
});

describe('nextDuelState — the streak is the server\'s', () => {
  const WITH_STREAK: DuelState = { ...READY_1, duelId: 'd3', round: 3, incumbentWins: 2 };

  it('pick b: the challenger becomes the incumbent and the streak resets', () => {
    const state = run(
      [
        { type: 'PICK', winner: 'b' },
        { type: 'SYNC', duel: detail('d3', { winner: 'b', state: 'ready' }), session: session({ incumbent_wins: 0, rounds: 3 }) },
        { type: 'NEXT', duel: detail('d4', { round: 4 }) },
      ],
      WITH_STREAK
    );
    expect(state).toEqual({ ...WITH_STREAK, duelId: 'd4', round: 4, incumbentWins: 0, phase: 'queued' });
  });

  it('both_bad: the next pair has no incumbent', () => {
    const state = run(
      [
        { type: 'PICK', winner: 'both_bad' },
        {
          type: 'SYNC',
          duel: detail('d3', { winner: 'both_bad', state: 'ready' }),
          session: session({ incumbent_wins: 0, reroll_both: true, champion_side: null }),
        },
        { type: 'NEXT', duel: detail('d4', { round: 4, incumbent_side: null }) },
      ],
      WITH_STREAK
    );
    expect(state).toEqual({
      ...WITH_STREAK,
      duelId: 'd4',
      round: 4,
      incumbentWins: 0,
      incumbentSide: null,
      phase: 'queued',
    });
    expect(statusLine({ ...state, phase: 'ready' })).toContain('two fresh challengers');
  });

  it('SYNC never counts: the streak is whatever the session says, even down', () => {
    const state = run([{ type: 'SYNC', duel: null, session: session({ incumbent_wins: 0 }) }], WITH_STREAK);
    expect(state).toEqual({ ...WITH_STREAK, incumbentWins: 0 });
  });
});

describe('nextDuelState — skip writes nothing', () => {
  it('CONTINUE from ready asks for a new pair and keeps the session numbers', () => {
    const before: DuelState = { ...READY_1, incumbentWins: 2, round: 3, duelId: 'd3', listening: 'b' };
    const state = run([{ type: 'CONTINUE' }], before);
    expect(state).toEqual({ ...before, phase: 'queued', duelId: null, listening: null });
    // The replacement pair lands like any first one; nothing about the
    // streak moved because no pick was posted.
    const next = run([{ type: 'QUEUED', duel: detail('d5', { round: 3 }) }], state);
    expect(next).toEqual({ ...before, phase: 'queued', duelId: 'd5', listening: null });
  });

  it('PICK outside ready is a no-op (double tap, or a pick while rendering)', () => {
    const queued: DuelState = { ...STARTED, duelId: 'd1', round: 1, incumbentSide: 'a' };
    expect(run([{ type: 'PICK', winner: 'a' }], queued)).toEqual(queued);
    const picking: DuelState = { ...READY_1, phase: 'picking' };
    expect(run([{ type: 'PICK', winner: 'b' }], picking)).toEqual(picking);
  });
});

describe('nextDuelState — settled at SETTLE_WINS', () => {
  const THIRD: DuelState = { ...READY_1, duelId: 'd3', round: 3, incumbentWins: SETTLE_WINS - 1 };

  it('the gateway settles the session and queues nothing; CONTINUE re-queues', () => {
    let state = run(
      [
        { type: 'PICK', winner: 'a' },
        {
          type: 'SYNC',
          duel: detail('d3', { round: 3, winner: 'a', state: 'ready' }),
          session: session({ incumbent_wins: SETTLE_WINS, settled: true, rounds: 3 }),
        },
        { type: 'NEXT', duel: null },
      ],
      THIRD
    );
    expect(state).toEqual({ ...THIRD, duelId: null, incumbentWins: SETTLE_WINS, phase: 'settled' });
    expect(isSettled(state)).toBe(true);
    expect(statusLine(state)).toBe('A has held 3 rounds — settled');

    state = run([{ type: 'CONTINUE' }], state);
    expect(state).toEqual({ ...THIRD, duelId: null, incumbentWins: SETTLE_WINS, phase: 'queued' });
    expect(isSettled(state)).toBe(false);

    state = run([{ type: 'QUEUED', duel: detail('d4', { round: 4 }) }], state);
    expect(state).toEqual({ ...THIRD, duelId: 'd4', round: 4, incumbentWins: SETTLE_WINS, phase: 'queued' });
  });

  it('settles on the streak alone when the session flag is missing', () => {
    const state = run(
      [
        { type: 'PICK', winner: 'a' },
        { type: 'SYNC', duel: null, session: session({ incumbent_wins: SETTLE_WINS }) },
        { type: 'NEXT', duel: null },
      ],
      THIRD
    );
    expect(state.phase).toBe('settled');
  });

  it('no next pair below the streak is a failure that names the cap', () => {
    const state = run(
      [
        { type: 'PICK', winner: 'b' },
        { type: 'SYNC', duel: null, session: session({ incumbent_wins: 0, cap: { used: 40, limit: 40 } }) },
        { type: 'NEXT', duel: null },
      ],
      THIRD
    );
    expect(state.phase).toBe('failed');
    expect(state.capped).toBe(true);
    expect(state.error).toMatch(/all its duels/);
  });
});

describe('nextDuelState — failures', () => {
  it('FAIL records the error; CONTINUE tries again from it', () => {
    const failed = run([START, { type: 'FAIL', error: 'network' }]);
    expect(failed).toEqual({ ...STARTED, phase: 'failed', error: 'network' });
    expect(statusLine(failed)).toBe('network');
    expect(run([{ type: 'CONTINUE' }], failed)).toEqual(STARTED);
  });

  it('a failed render arrives through SYNC', () => {
    const state = run(
      [{ type: 'SYNC', duel: detail('d1', { state: 'failed', error: 'ffmpeg exploded' }), session: null }],
      { ...STARTED, duelId: 'd1', round: 1, incumbentSide: 'a' }
    );
    expect(state.phase).toBe('failed');
    expect(state.error).toBe('ffmpeg exploded');
  });

  it('FAIL on an idle session is ignored (a late error after RESET)', () => {
    expect(run([{ type: 'FAIL', error: 'late' }])).toEqual(INITIAL_DUEL);
  });
});

describe('nextDuelState — a different mix is a different conversation', () => {
  it('RESET returns to INITIAL_DUEL from anywhere', () => {
    expect(run([{ type: 'RESET' }], READY_1)).toEqual(INITIAL_DUEL);
    expect(run([{ type: 'RESET' }], { ...READY_1, phase: 'picking' })).toEqual(INITIAL_DUEL);
  });

  it('a 202 for a session the user left is dropped', () => {
    // The POST for draft-1 resolves after the user switched to draft-2 and
    // started duelling there.
    const other: DuelEvent = { type: 'START', draftId: 'draft-2', sectionId: BLOCK, sectionLabel: 'B2' };
    const state = run([START, { type: 'RESET' }, other, { type: 'QUEUED', duel: detail('d1') }]);
    expect(state).toEqual({ ...STARTED, draftId: 'draft-2', sectionLabel: 'B2' });
  });

  it('a poll for a previous pair cannot move the current one', () => {
    const state = run(
      [{ type: 'SYNC', duel: detail('d1', { state: 'failed', error: 'old' }), session: null }],
      { ...READY_1, duelId: 'd2', round: 2 }
    );
    expect(state).toEqual({ ...READY_1, duelId: 'd2', round: 2 });
  });

  it('a second START on another section replaces the session outright', () => {
    const state = run(
      [{ type: 'START', draftId: DRAFT, sectionId: 'blk_04', sectionLabel: 'C1 · OUTRO' }],
      { ...READY_1, incumbentWins: 2 }
    );
    expect(state).toEqual({ ...STARTED, sectionId: 'blk_04', sectionLabel: 'C1 · OUTRO' });
  });
});

describe('nextDuelState — listening follows the elements', () => {
  it('play sets the side; only that side\'s pause clears it', () => {
    let state = run([{ type: 'LISTEN', side: 'a', playing: true }], READY_1);
    expect(state).toEqual({ ...READY_1, listening: 'a' });
    // Listen B: A's pause event and B's play event arrive in either order.
    state = run(
      [
        { type: 'LISTEN', side: 'b', playing: true },
        { type: 'LISTEN', side: 'a', playing: false },
      ],
      state
    );
    expect(state).toEqual({ ...READY_1, listening: 'b' });
    state = run([{ type: 'LISTEN', side: 'b', playing: false }], state);
    expect(state).toEqual(READY_1);
  });

  it('a pick stops the listening state along with the clips', () => {
    const state = run([{ type: 'PICK', winner: 'a' }], { ...READY_1, listening: 'a' });
    expect(state.listening).toBeNull();
  });
});

describe('statusLine', () => {
  it('says what each phase is doing', () => {
    expect(statusLine(INITIAL_DUEL)).toBe('');
    expect(statusLine(STARTED)).toBe('Asking for a pair…');
    expect(statusLine({ ...STARTED, duelId: 'd1' })).toMatch(/^Rendering the pair/);
    expect(statusLine(READY_1)).toBe('Round 1 · A is the standing version, B a full reroll');
    expect(statusLine({ ...READY_1, round: 2, incumbentWins: 1 })).toBe(
      'Round 2 · A has held 1 round — B changes one thing'
    );
    expect(statusLine({ ...READY_1, phase: 'picking' })).toBe('Recording your pick…');
  });
});
