import {
  matchEngineTrackByAppId,
  matchEngineTrackByName,
  type EngineTrackLike,
} from '../engine-track-match';

// The real bug: a 92-char sample display_name truncated by the legacy engine to 64.
const FULL_NAME =
  'section_three-drum-1-778f543f-a141-4154-a00a-02bc5d15ec21_stretched_105bpm_fit_4b_105bpm.wav';
const TRUNCATED_NAME = FULL_NAME.slice(0, 64); // what the engine actually reports

describe('matchEngineTrackByAppId', () => {
  const tracks: EngineTrackLike[] = [
    { id: '1091', name: 'synth-1', sasTrackId: 'uuid-synth' },
    { id: '1110', name: TRUNCATED_NAME, sasTrackId: 'uuid-loop' },
    { id: '1120', name: 'perf_synth-1', sasTrackId: '' }, // ephemeral clone, no id
  ];

  it('matches a unique sasTrackId regardless of name truncation', () => {
    expect(matchEngineTrackByAppId(tracks, 'uuid-loop')).toBe('1110');
    expect(matchEngineTrackByAppId(tracks, 'uuid-synth')).toBe('1091');
  });

  it('returns null for empty/undefined appId', () => {
    expect(matchEngineTrackByAppId(tracks, '')).toBeNull();
    expect(matchEngineTrackByAppId(tracks, null)).toBeNull();
    expect(matchEngineTrackByAppId(tracks, undefined)).toBeNull();
  });

  it('never matches against tracks whose sasTrackId is empty', () => {
    // A query for '' must not match the perf_ clone (sasTrackId === '').
    expect(matchEngineTrackByAppId(tracks, '')).toBeNull();
  });

  it('returns null when the id is absent', () => {
    expect(matchEngineTrackByAppId(tracks, 'uuid-missing')).toBeNull();
  });

  it('refuses to guess when two engine tracks share the id (ambiguous)', () => {
    const dup: EngineTrackLike[] = [
      { id: 'a', name: 'x', sasTrackId: 'dup' },
      { id: 'b', name: 'y', sasTrackId: 'dup' },
    ];
    expect(matchEngineTrackByAppId(dup, 'dup')).toBeNull();
  });

  it('honors the exclude set', () => {
    expect(matchEngineTrackByAppId(tracks, 'uuid-loop', new Set(['1110']))).toBeNull();
    expect(matchEngineTrackByAppId(tracks, 'uuid-loop', new Set(['9999']))).toBe('1110');
  });
});

describe('matchEngineTrackByName', () => {
  it('matches exactly when the name was not truncated (short names)', () => {
    const tracks: EngineTrackLike[] = [
      { id: '1091', name: 'synth-1779993546776' },
      { id: '1095', name: 'drum-1779993558402' },
    ];
    expect(matchEngineTrackByName(tracks, 'synth-1779993546776')).toBe('1091');
  });

  it('matches a truncated engine name as a unique prefix of the stored name (the bug)', () => {
    const tracks: EngineTrackLike[] = [
      { id: '1091', name: 'synth-1779993546776' },
      { id: '1110', name: TRUNCATED_NAME },
    ];
    // The stored DB display_name is the full 92-char string; the engine reports 64.
    expect(matchEngineTrackByName(tracks, FULL_NAME)).toBe('1110');
  });

  it('returns null for empty/undefined displayName', () => {
    const tracks: EngineTrackLike[] = [{ id: '1', name: 'a' }];
    expect(matchEngineTrackByName(tracks, '')).toBeNull();
    expect(matchEngineTrackByName(tracks, null)).toBeNull();
    expect(matchEngineTrackByName(tracks, undefined)).toBeNull();
  });

  it('returns null when nothing matches', () => {
    const tracks: EngineTrackLike[] = [{ id: '1', name: 'totally-different' }];
    expect(matchEngineTrackByName(tracks, FULL_NAME)).toBeNull();
  });

  it('refuses to guess when two engine tracks carry the SAME exact name (duplicated scenes)', () => {
    // Scene duplication copies display_name verbatim — the clone and the source
    // both report "Bass". First-match-wins here used to stamp this row's UUID
    // onto whichever scene's track happened to come first in the engine list.
    const tracks: EngineTrackLike[] = [
      { id: 'scene1-bass', name: 'Bass' },
      { id: 'scene2-bass', name: 'Bass' },
    ];
    expect(matchEngineTrackByName(tracks, 'Bass')).toBeNull();
  });

  it('duplicate exact names do NOT fall through to the prefix branch', () => {
    // Ambiguity at the exact tier is final: a shorter same-prefix track must not
    // win just because the exact tier was contested.
    const tracks: EngineTrackLike[] = [
      { id: 'a', name: 'Bass-long-name' },
      { id: 'b', name: 'Bass-long-name' },
      { id: 'c', name: 'Bass-long' }, // strict prefix of the stored name
    ];
    expect(matchEngineTrackByName(tracks, 'Bass-long-name')).toBeNull();
  });

  it('still matches exactly when the duplicate is excluded (already claimed)', () => {
    // The adoption pass claims ids as it binds rows; once one duplicate is
    // claimed, the remaining exact hit is unambiguous again.
    const tracks: EngineTrackLike[] = [
      { id: 'scene1-bass', name: 'Bass' },
      { id: 'scene2-bass', name: 'Bass' },
    ];
    expect(matchEngineTrackByName(tracks, 'Bass', new Set(['scene1-bass']))).toBe('scene2-bass');
  });

  it('refuses to guess when two engine names are both prefixes of the stored name', () => {
    const tracks: EngineTrackLike[] = [
      { id: 'a', name: FULL_NAME.slice(0, 50) },
      { id: 'b', name: FULL_NAME.slice(0, 64) },
    ];
    expect(matchEngineTrackByName(tracks, FULL_NAME)).toBeNull();
  });

  it('does not treat a longer or equal-length engine name as a truncation match', () => {
    // engine name longer than the stored name → not a truncation, no prefix match
    const tracks: EngineTrackLike[] = [{ id: '1', name: `${FULL_NAME}-extra` }];
    expect(matchEngineTrackByName(tracks, FULL_NAME)).toBeNull();
  });

  it('honors the exclude set', () => {
    const tracks: EngineTrackLike[] = [{ id: '1110', name: TRUNCATED_NAME }];
    expect(matchEngineTrackByName(tracks, FULL_NAME, new Set(['1110']))).toBeNull();
  });
});
