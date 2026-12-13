/**
 * The inherited-feedback line: what a child mix kept from its parent's
 * ratings, and why the rest was dropped. One sentence, layer names capped.
 */
import { describe, expect, it } from 'vitest';

import { carrySummary, type FeedbackCarry } from '../feedbackCarryCopy';

const carry = (over: Partial<FeedbackCarry>): FeedbackCarry => ({
  parent_draft_id: 'p1',
  carried: 0,
  pending: false,
  dropped: [],
  ...over,
});

describe('carrySummary', () => {
  it('says nothing for a root mix, a pending child, or an unrated parent', () => {
    expect(carrySummary(null)).toBeNull();
    expect(carrySummary(undefined)).toBeNull();
    expect(carrySummary(carry({ pending: true, carried: 0 }))).toBeNull();
    expect(carrySummary(carry({ carried: 0, dropped: [] }))).toBeNull();
    // Pending wins even if stale numbers ride along.
    expect(carrySummary(carry({ pending: true, carried: 3 }))).toBeNull();
  });

  it('counts carried ratings, singular and plural', () => {
    expect(carrySummary(carry({ carried: 1 }))).toBe('1 rating carried from the previous version');
    expect(carrySummary(carry({ carried: 3 }))).toBe('3 ratings carried from the previous version');
  });

  it('explains each drop by reason, naming changed layers', () => {
    const text = carrySummary(
      carry({
        carried: 2,
        dropped: [
          { target: 'blk_03', label: 'A2', reason: 'audio_changed', changed_layers: ['bass', 'pads'] },
          { target: 'seam_01', label: 'A2→B1', reason: 'block_gone', changed_layers: [] },
          { target: 'blk_05', label: 'B1', reason: 'consumed', changed_layers: [] },
        ],
      })
    );
    expect(text).toBe(
      '2 ratings carried from the previous version · 3 dropped (A2: bass, pads changed, A2→B1: no longer in the mix, B1: already acted on)'
    );
  });

  it('caps named layers and named drops at three', () => {
    const text = carrySummary(
      carry({
        dropped: [
          {
            target: 'blk_01', label: 'A1', reason: 'audio_changed',
            changed_layers: ['kick', 'snare', 'bass', 'pads', 'keys'],
          },
          { target: 'blk_02', label: 'A2', reason: 'consumed', changed_layers: [] },
          { target: 'blk_03', label: 'B1', reason: 'consumed', changed_layers: [] },
          { target: 'blk_04', label: 'B2', reason: 'consumed', changed_layers: [] },
        ],
      })
    );
    expect(text).toBe(
      '4 dropped (A1: kick, snare, bass… changed, A2: already acted on, B1: already acted on…)'
    );
  });

  it('never leaves a bare colon when an audio_changed drop names no layers', () => {
    expect(
      carrySummary(carry({ dropped: [{ target: 'x', label: 'A1', reason: 'audio_changed', changed_layers: [] }] }))
    ).toBe('1 dropped (A1: layers changed)');
  });
});
