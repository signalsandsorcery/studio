/**
 * @jest-environment node
 *
 * S-675 (red team LOW): the core `deck_play` tool handler carries the play refusal remediation the legacy tool has
 * (S-264c, S-333), including the engine core's playback handoff (ENGINE_BUSY_HANDOFF): retry in a moment, never "a
 * plugin is loading". runDeckPlay is a fake: no engine, no DB.
 */
const mockRunDeckPlay = jest.fn();
jest.mock('../../../ipc-handlers/deck', () => ({ runDeckPlay: (...a: unknown[]) => mockRunDeckPlay(...a) }));

import { CORE_DECK_TOOL_HANDLERS } from '../core-deck-handlers';
import { ENGINE_BUSY_HANDOFF, HANDOFF_BUSY_REFUSED_MESSAGE, START_WAITS } from '../../../../audio-engine/engine-busy';
import { startWaitRemediation } from '../../lib/play-takeover-remediation';

const deckPlay = CORE_DECK_TOOL_HANDLERS.deck_play;

beforeEach(() => mockRunDeckPlay.mockReset());

describe('S-675: core deck_play remediation at the handler', () => {
  it('a playback handoff: the handoff words, ENGINE_BUSY_HANDOFF and its retryable remediation', async () => {
    mockRunDeckPlay.mockResolvedValueOnce({ success: false, error: HANDOFF_BUSY_REFUSED_MESSAGE, code: ENGINE_BUSY_HANDOFF });
    const r = await deckPlay({ deckId: 'loop-a' });
    expect(mockRunDeckPlay).toHaveBeenCalledWith({ deckId: 'loop-a' });
    expect(r).toEqual({
      success: false,
      action: 'deck_play',
      message: `Failed to play deck 'loop-a': ${HANDOFF_BUSY_REFUSED_MESSAGE}`,
      error: ENGINE_BUSY_HANDOFF,
      remediation: startWaitRemediation(START_WAITS[0]),
    });
    expect(r.remediation?.retryable).toBe(true);
    expect(r.remediation?.reason).not.toMatch(/plugin/i);
  });

  it('a render running: render_in_progress, as the legacy tool says', async () => {
    mockRunDeckPlay.mockResolvedValueOnce({ success: false, error: 'Audio is rendering right now', code: 'TRANSITION_RENDER_IN_PROGRESS' });
    const r = await deckPlay({ deckId: 'loop-a' });
    expect(r.remediation).toMatchObject({ category: 'render_in_progress', retryable: true });
  });

  it('a refusal with no known code: no remediation invented; a start: success', async () => {
    mockRunDeckPlay.mockResolvedValueOnce({ success: false, error: 'Select a scene first' });
    const r = await deckPlay({ deckId: 'loop-a' });
    expect(r).toEqual({ success: false, action: 'deck_play', message: "Failed to play deck 'loop-a': Select a scene first", error: 'Select a scene first' });
    mockRunDeckPlay.mockResolvedValueOnce({ success: true });
    expect(await deckPlay({ deckId: 'loop-a' })).toMatchObject({ success: true, changes: { deckId: 'loop-a', playing: true } });
  });
});
