/**
 * Pure-math + rendering tests for the Scene Groove Digest (groove-digest.ts).
 * No DB, no engine — computeGrooveDigest/renderGrooveDigest are pure; the
 * deriveSceneGrooveDigestText wrapper is driven with a prepare() stub (the
 * structural GenCtxDb surface).
 */

import type { PluginMidiNote } from '../../../shared/types/plugin-sdk.types';
import {
  computeGrooveDigest,
  deriveSceneGrooveDigestText,
  renderGrooveDigest,
  type GrooveTrackInput,
} from '../groove-digest';
import type { GenCtxDb } from '../generation-context-service';

function note(startBeat: number, opts: Partial<PluginMidiNote> = {}): PluginMidiNote {
  return { pitch: 60, startBeat, durationBeats: 0.25, velocity: 100, ...opts };
}

function track(notes: PluginMidiNote[], role: string | null = null): GrooveTrackInput {
  return { role, notes };
}

describe('computeGrooveDigest — shared accents', () => {
  test('two tracks in unison on beats 1 and 3 name both accents (K=2)', () => {
    const digest = computeGrooveDigest(
      [track([note(0), note(2)]), track([note(0), note(2)])],
      '4/4',
      1,
    );
    expect(digest).not.toBeNull();
    expect(digest!.accents.map((a) => a.slotInBar)).toEqual([0, 8]);
    expect(digest!.accents.every((a) => a.agree === 2)).toBe(true);
  });

  test('unquantized onsets land in the same slot as quantized ones', () => {
    // Drum micro-timing is deliberate feel (drums generate unquantized) — the
    // rounding window must treat 1.98 and 2.0 as the same 16th.
    const digest = computeGrooveDigest(
      [
        track([note(0.02), note(1.98), note(4.03)], 'kicks'),
        track([note(0), note(2), note(4)], 'bass'),
      ],
      '4/4',
      2,
    );
    expect(digest).not.toBeNull();
    // Slot 0 recurs in both bars (slots 0 and 16) → one recurring entry;
    // slot 8 (beat 3, bar 1) stays bar-specific.
    const recurring = digest!.accents.filter((a) => a.barIndex === null);
    expect(recurring.map((a) => a.slotInBar)).toEqual([0]);
    const barSpecific = digest!.accents.filter((a) => a.barIndex !== null);
    expect(barSpecific).toEqual([
      { slotInBar: 8, barIndex: 0, agree: 2, isPush: false },
    ]);
  });

  test('an off-beat accent in the last two 16ths is a push into the next bar', () => {
    const digest = computeGrooveDigest(
      [track([note(0), note(3.5)]), track([note(0), note(3.5)])],
      '4/4',
      2,
    );
    expect(digest).not.toBeNull();
    const push = digest!.accents.find((a) => a.isPush);
    expect(push).toEqual({ slotInBar: 14, barIndex: 0, agree: 2, isPush: true });
    expect(renderGrooveDigest(digest!)).toContain('the push into bar 2');
  });

  test('a slot qualifying in most bars collapses to one recurring entry', () => {
    const beatsOneOfFourBars = [note(0), note(4), note(8), note(12)];
    const digest = computeGrooveDigest(
      [track(beatsOneOfFourBars), track(beatsOneOfFourBars)],
      '4/4',
      4,
    );
    expect(digest).not.toBeNull();
    expect(digest!.accents).toEqual([
      { slotInBar: 0, barIndex: null, agree: 2, isPush: false },
    ]);
    expect(renderGrooveDigest(digest!)).toContain('beat 1 every bar');
  });

  test('ghost notes never register as accents', () => {
    const digest = computeGrooveDigest(
      [
        track([note(0, { velocity: 110 }), note(2, { velocity: 30 })]),
        track([note(0, { velocity: 100 }), note(2, { velocity: 100 })]),
      ],
      '4/4',
      1,
    );
    expect(digest).not.toBeNull();
    expect(digest!.accents.map((a) => a.slotInBar)).toEqual([0]);
  });

  test('agreement threshold scales with track count (K = max(2, ceil(0.6N)))', () => {
    const hit = (qn: number): PluginMidiNote[] => [note(qn, { durationBeats: 4 })];
    // N=3 → K=2: two agreeing tracks qualify.
    const n3 = computeGrooveDigest(
      [track(hit(0)), track(hit(0)), track(hit(2))],
      '4/4',
      1,
    );
    expect(n3?.accents.map((a) => a.slotInBar)).toEqual([0]);
    // N=4 → K=3: two-vs-two agreement is not enough (long notes → no rests either).
    const n4 = computeGrooveDigest(
      [track(hit(0)), track(hit(0)), track(hit(1)), track(hit(1))],
      '4/4',
      1,
    );
    expect(n4).toBeNull();
    // N=5 → K=3: three agreeing tracks qualify.
    const n5 = computeGrooveDigest(
      [track(hit(0)), track(hit(0)), track(hit(0)), track(hit(1)), track(hit(2))],
      '4/4',
      1,
    );
    expect(n5?.accents.map((a) => a.slotInBar)).toEqual([0]);
  });
});

describe('computeGrooveDigest — shared rests', () => {
  test('an interior all-silent beat is a rest; trailing silence is not', () => {
    // Both tracks: a 16th at beat 1 and a 16th at beat 1 of bar 2, in a
    // 2-bar scene. Interior gap (slots 2..15) reported; the long tail after
    // the last note (slots 18..31) must NOT be — the pattern just stops.
    const notes = [note(0, { durationBeats: 0.5 }), note(4, { durationBeats: 0.5 })];
    const digest = computeGrooveDigest([track(notes), track(notes)], '4/4', 2);
    expect(digest).not.toBeNull();
    expect(digest!.rests).toEqual([{ startSlot: 2, endSlot: 15 }]);
  });

  test('a rest shorter than two 16ths is ignored', () => {
    const notes = [note(0, { durationBeats: 1.75 }), note(2, { durationBeats: 2 })];
    const digest = computeGrooveDigest([track(notes), track(notes)], '4/4', 1);
    // Gap is a single slot (1.75→2.0) → no rest; accents still present.
    expect(digest).not.toBeNull();
    expect(digest!.rests).toEqual([]);
  });
});

describe('computeGrooveDigest — null cases', () => {
  test('fewer than two sounding tracks → null', () => {
    expect(computeGrooveDigest([track([note(0)])], '4/4', 4)).toBeNull();
    expect(computeGrooveDigest([track([note(0)]), track([])], '4/4', 4)).toBeNull();
    expect(computeGrooveDigest([], '4/4', 4)).toBeNull();
  });

  test('no shared accents and no shared rests → null', () => {
    const digest = computeGrooveDigest(
      [
        track([note(0, { durationBeats: 4 }), note(1, { durationBeats: 3 })]),
        track([note(0.5, { durationBeats: 3.5 }), note(1.5, { durationBeats: 2.5 })]),
      ],
      '4/4',
      1,
    );
    expect(digest).toBeNull();
  });

  test('invalid bars → null', () => {
    expect(computeGrooveDigest([track([note(0)]), track([note(0)])], '4/4', 0)).toBeNull();
  });
});

describe('computeGrooveDigest — meters', () => {
  test('7/8 uses a 14-slot bar and eighth-based naming with strong-slot prefixes', () => {
    // Accents on eighths 1 and 3 (qn 0 and 1.0) — both accent-group starts in
    // 7/8's [2,2,3] grouping. An onset past the 3.5-qn bar (slot 14) in a
    // 1-bar scene is out of range and must be ignored, not crash.
    const notes = [note(0), note(1), note(3.6)];
    const digest = computeGrooveDigest([track(notes), track(notes)], '7/8', 1);
    expect(digest).not.toBeNull();
    expect(digest!.meter).toBe('7/8');
    expect(digest!.accents.map((a) => a.slotInBar)).toEqual([0, 4]);
    const text = renderGrooveDigest(digest!);
    expect(text).toContain('the strong 1st eighth');
    expect(text).toContain('the strong 3rd eighth');
  });

  test('off-eighth accents in 7/8 are named "just after"', () => {
    const notes = [note(0), note(0.75)]; // slot 3 = just after the 2nd eighth
    const digest = computeGrooveDigest([track(notes), track(notes)], '7/8', 1);
    expect(digest).not.toBeNull();
    expect(renderGrooveDigest(digest!)).toContain('just after the 2nd eighth');
  });
});

describe('renderGrooveDigest — full block', () => {
  test('renders the canonical accents + rest block byte-for-byte', () => {
    // Two tracks in sustained unison: beat 1 + the 2-and of every bar, a push
    // into bar 3, and an all-silent beat 4 of bar 3. Durations chosen so
    // occupancy is continuous except that one interior beat.
    const voice: PluginMidiNote[] = [
      note(0, { durationBeats: 1.5 }),
      note(1.5, { durationBeats: 2.5 }),
      note(4, { durationBeats: 1.5 }),
      note(5.5, { durationBeats: 2 }),
      note(7.5, { durationBeats: 0.5 }),
      note(8, { durationBeats: 1.5 }),
      note(9.5, { durationBeats: 1.5 }),
      note(12, { durationBeats: 1.5 }),
      note(13.5, { durationBeats: 2.5 }),
    ];
    const digest = computeGrooveDigest([track(voice), track(voice)], '4/4', 4);
    expect(digest).not.toBeNull();
    expect(renderGrooveDigest(digest!)).toBe(
      [
        "BAND GROOVE (derived from the scene's current tracks):",
        '- Shared accents (tracks hit within the same 16th): beat 1 every bar; the 2-and every bar; the push into bar 3.',
        '- Shared rest: bar 3, beat 4 for 1 beat — nobody plays.',
        'Land your accents on these shared hits — stabs together — and respect the shared rest. Elsewhere keep your own rhythm and interlock rather than double. The kick/sub anchors are exempt: locking onto their onsets is not doubling, it is the groove.',
      ].join('\n'),
    );
  });

  // 2026-08-10: "interlock rather than double" read to bass/sub parts as
  // "stay off the kick grid", and combined with the auto-pinned kick under a
  // counterpoint header it produced basslines displaced off every kick onset.
  // The carve-out rides EVERY closing variant — accents-only and rests-only
  // included — so no digest shape can reintroduce the unqualified rule.
  test('every closing variant carries the rhythm-anchor carve-out', () => {
    const carveOut =
      'The kick/sub anchors are exempt: locking onto their onsets is not doubling, it is the groove.';
    const accentsOnly = computeGrooveDigest(
      [track([note(0, { durationBeats: 4 })]), track([note(0, { durationBeats: 4 })])],
      '4/4',
      4,
    );
    expect(accentsOnly).not.toBeNull();
    expect(renderGrooveDigest(accentsOnly!)).toContain(carveOut);
  });

  test('accents-only and rests-only blocks adapt the closing line', () => {
    const unison = computeGrooveDigest(
      [track([note(0, { durationBeats: 4 })]), track([note(0, { durationBeats: 4 })])],
      '4/4',
      1,
    );
    expect(renderGrooveDigest(unison!)).toContain(
      'stabs together. Elsewhere keep your own rhythm',
    );
    expect(renderGrooveDigest(unison!)).not.toContain('respect the shared rest');

    const restsOnly = computeGrooveDigest(
      [
        track([note(0, { velocity: 100, durationBeats: 1 }), note(2, { velocity: 20, durationBeats: 2 })]),
        track([note(0.5, { velocity: 100, durationBeats: 0.5 }), note(2.5, { velocity: 20, durationBeats: 1.5 })]),
      ],
      '4/4',
      1,
    );
    // No shared accent slot, but slots 4..7 (beat 2) are silent in both.
    expect(restsOnly).not.toBeNull();
    expect(restsOnly!.accents).toEqual([]);
    const text = renderGrooveDigest(restsOnly!);
    expect(text).toContain('Respect the shared rest.');
    expect(text).not.toContain('Shared accents');
  });

  test('deterministic: identical input renders an identical string', () => {
    const build = (): string => {
      const d = computeGrooveDigest(
        [track([note(0.02), note(1.98)]), track([note(0), note(2)])],
        '4/4',
        1,
      );
      return d ? renderGrooveDigest(d) : '';
    };
    expect(build()).not.toBe('');
    expect(build()).toBe(build());
  });
});

describe('deriveSceneGrooveDigestText — DB wrapper', () => {
  const midi = (starts: number[]): string =>
    JSON.stringify(starts.map((s) => ({ startTime: s, duration: 0.25, pitch: 60, velocity: 100 })));

  /** prepare() stub covering the two queries the wrapper path issues. */
  function stubDb(trackRows: Array<Record<string, unknown>>): GenCtxDb {
    return {
      prepare(sql: string) {
        return {
          get: (): unknown => {
            if (sql.includes('FROM projects')) {
              return { tempo: 120, time_signature_num: 4, time_signature_den: 4, active_scene_id: 'scene-1' };
            }
            return undefined;
          },
          all: (): unknown[] => (sql.includes('FROM tracks') ? trackRows : []),
        };
      },
    };
  }

  const twoRhythmTracks = [
    { id: 't1', engine_track_id: 'e1', display_name: 'Kick', role: 'kicks', prompt: null, plugin_id: null, midi_data: midi([0, 2]) },
    { id: 't2', engine_track_id: 'e2', display_name: 'Bass', role: 'bass', prompt: null, plugin_id: null, midi_data: midi([0, 2]) },
  ];

  test('renders a digest for two agreeing tracks', () => {
    const text = deriveSceneGrooveDigestText(stubDb(twoRhythmTracks), 'p1', 'scene-1', {
      timeSignature: '4/4',
      bars: 1,
    });
    expect(text).toContain('BAND GROOVE');
    expect(text).toContain('beat 1');
  });

  test('excludeEngineTrackId removes the regenerated track (→ under two tracks → null)', () => {
    const text = deriveSceneGrooveDigestText(stubDb(twoRhythmTracks), 'p1', 'scene-1', {
      excludeEngineTrackId: 'e2',
      timeSignature: '4/4',
      bars: 1,
    });
    expect(text).toBeNull();
  });

  test('SAS_GROOVE_DIGEST=0 disables the digest', () => {
    process.env.SAS_GROOVE_DIGEST = '0';
    try {
      const text = deriveSceneGrooveDigestText(stubDb(twoRhythmTracks), 'p1', 'scene-1', {
        timeSignature: '4/4',
        bars: 1,
      });
      expect(text).toBeNull();
    } finally {
      delete process.env.SAS_GROOVE_DIGEST;
    }
  });

  test('a throwing DB yields null, never an exception', () => {
    const throwing: GenCtxDb = {
      prepare() {
        throw new Error('boom');
      },
    };
    expect(deriveSceneGrooveDigestText(throwing, 'p1', 'scene-1')).toBeNull();
  });
});
