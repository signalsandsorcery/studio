/**
 * @jest-environment node
 *
 * S-264c — the two S-264 refusals read sensibly to agents and in the `sas` CLI (its Error / Reason /
 * Fix / Try lines come from these fields): ARRANGEMENT_TOOK_OUTPUT on a deck Play, PLAY_SUPERSEDED on
 * an arrangement Play. Each says why (the newer Play holds the one output) and what to do — never a
 * reason that repeats the message with "check the error message for details" as the fix.
 */
import { playTakeoverRemediation } from '../lib/play-takeover-remediation';

describe('playTakeoverRemediation', () => {
  it('ARRANGEMENT_TOOK_OUTPUT: stop the arrangement, then play the deck (the CLI line works)', () => {
    const r = playTakeoverRemediation('ARRANGEMENT_TOOK_OUTPUT');
    expect(r).toMatchObject({ retryable: false, cli: 'sas run arrangement_stop', mcp: { tool: 'arrangement_stop' } });
    expect(r?.reason).toMatch(/arrangement started playing/);
    expect(r?.fix).toMatch(/arrangement_stop/);
  });

  it('PLAY_SUPERSEDED: stop the decks, then arrangement_play again', () => {
    const r = playTakeoverRemediation('PLAY_SUPERSEDED');
    expect(r).toMatchObject({ retryable: false, cli: 'sas deck stop-all', mcp: { tool: 'deck_stop_all' } });
    expect(r?.reason).toMatch(/newer Play holds it/);
    expect(r?.fix).not.toMatch(/Check the error message/);
  });

  it('any other code: nothing (the callers keep their own envelope)', () => {
    expect(playTakeoverRemediation('PLAYBACK_TIMEOUT')).toBeUndefined();
    expect(playTakeoverRemediation(undefined)).toBeUndefined();
  });
});
