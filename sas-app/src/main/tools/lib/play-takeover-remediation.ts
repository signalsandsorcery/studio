/**
 * S-264c — what an agent (and the `sas` CLI's Reason / Fix lines) is told when a Play lost the one
 * output to a newer Play (S-264): a deck Play the arrangement took over while it was starting
 * (ARRANGEMENT_TOOK_OUTPUT), or an arrangement Play a newer deck Play superseded (PLAY_SUPERSEDED).
 * Neither is broken; the newer Play holds the output. Retrying blindly would just take it back.
 */
import type { Remediation } from '../../../shared/types/tool-result';
import { mkRemediation } from '../../services/next-steps-engine';
import { ENGINE_BUSY_HANDOFF } from '../../../audio-engine/engine-busy';

export function playTakeoverRemediation(code: string | undefined): Remediation | undefined {
  if (code === 'ARRANGEMENT_TOOK_OUTPUT') {
    return mkRemediation('unknown', {
      reason: 'The arrangement started playing while this deck was starting, so the deck did not start (one output; the newer Play holds it).',
      fix: 'If the deck should play, stop the arrangement first (arrangement_stop), then play the deck again.',
      cli: 'sas run arrangement_stop',
      mcp: { tool: 'arrangement_stop', args: {} },
      retryable: false,
    });
  }
  if (code === 'PLAY_SUPERSEDED') {
    return mkRemediation('unknown', {
      reason: 'A deck started playing after this arrangement Play was asked for, so the arrangement did not take the output (the newer Play holds it).',
      fix: 'If the arrangement should play, stop the decks first (deck_stop_all), then call arrangement_play again.',
      cli: 'sas deck stop-all',
      mcp: { tool: 'deck_stop_all', args: {} },
      retryable: false,
    });
  }
  return undefined;
}

/** S-333: the codes a start refused because audio is rendering comes back with (deck, transport, arrangement). */
const RENDER_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'TRANSITION_RENDER_IN_PROGRESS',
  'RENDER_IN_PROGRESS',
  'ARRANGEMENT_RENDER_LOCKED',
]);

/**
 * S-333 (the app half of S-241) — every refused Play an agent can meet, as a remediation: the S-264c takeovers,
 * a render running (render_in_progress, retry later) and a plugin holding the engine (retry in a moment).
 * Anything else: undefined (the caller keeps its own).
 */
export function playRefusalRemediation(code: string | undefined): Remediation | undefined {
  const takeover = playTakeoverRemediation(code);
  if (takeover) return takeover;
  if (code && RENDER_REFUSAL_CODES.has(code)) return mkRemediation('render_in_progress', { retryable: true });
  if (code === 'ENGINE_BUSY_PLUGIN_LOADING') {
    return mkRemediation('unknown', {
      reason: 'A plugin is loading in the audio engine and holds it for a moment, so nothing started. Nothing was changed.',
      fix: 'Wait a few seconds, then make the same call again.',
      retryable: true,
    });
  }
  if (code === ENGINE_BUSY_HANDOFF) return handoffBusyRemediation();
  return undefined;
}

/**
 * S-675 (core S-672 / S-673, KI-75): a start the engine core refused while playback was being handed between the
 * arrangement and the scenes (`ENGINE_BUSY`, `details.why: "handoff"`): nothing started, nothing changed, the same
 * call works once the handoff settles (it is bounded: about 2 s on a stalled audio device).
 */
export function handoffBusyRemediation(): Remediation {
  return mkRemediation('unknown', {
    reason: 'Playback was being handed between the arrangement and the scenes at that moment, so nothing started. Nothing was changed.',
    fix: 'Wait a moment (about 2 seconds), then make the same call again.',
    retryable: true,
  });
}
