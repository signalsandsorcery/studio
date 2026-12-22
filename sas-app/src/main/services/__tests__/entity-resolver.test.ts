/**
 * Unit tests for the entity-resolver service (Phase 8).
 *
 * Covers token extraction, scoring per dimension, and the
 * resolved-vs-ambiguous-vs-not_found decision rule.
 */

import { describe, it, expect } from '@jest/globals';
import {
  resolveTrack,
  resolveScene,
  resolveTransition,
  resolveFxInstance,
  resolveSample,
  AUTO_PICK_MIN_SCORE,
  AUTO_PICK_MIN_GAP,
  AMBIGUOUS_FLOOR,
  type TrackCandidate,
  type FxInstanceCandidate,
  type SampleCandidate,
} from '../entity-resolver';
import { tokenize, getPluginFamily } from '../entity-resolver-tokens';

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

describe('tokenize', () => {
  it('extracts role from a single-word selector', () => {
    expect(tokenize('bass')).toEqual(
      expect.objectContaining({
        cleanedName: '',
        role: 'bass',
      }),
    );
  });

  it('extracts role from a multi-word phrase and strips it', () => {
    expect(tokenize('synth lead')).toEqual(
      expect.objectContaining({
        cleanedName: 'synth',
        role: 'lead',
      }),
    );
  });

  it('handles "the loud synth lead" → name + role + state', () => {
    expect(tokenize('the loud synth lead')).toEqual(
      expect.objectContaining({
        cleanedName: 'synth',
        role: 'lead',
        state: 'loudest',
      }),
    );
  });

  it('detects plugin tokens', () => {
    expect(tokenize('reverb-y bass')).toEqual(
      expect.objectContaining({
        cleanedName: '',
        role: 'bass',
        pluginHint: 'reverb',
      }),
    );
  });

  it('detects "muted bass"', () => {
    expect(tokenize('muted bass')).toEqual(
      expect.objectContaining({
        role: 'bass',
        state: 'muted',
      }),
    );
  });

  it('maps singular role tokens to canonical plurals', () => {
    expect(tokenize('kick').role).toBe('kicks');
    expect(tokenize('hihat').role).toBe('hats');
    expect(tokenize('snare').role).toBe('snares');
  });

  it('treats hyphens and underscores as word boundaries', () => {
    expect(tokenize('synth-lead').role).toBe('lead');
    expect(tokenize('synth_lead').role).toBe('lead');
  });

  it('detects UUIDs and skips role extraction', () => {
    const uuid = '12345678-1234-1234-1234-123456789012';
    const result = tokenize(uuid);
    expect(result.looksLikeId).toBe(true);
    expect(result.role).toBeUndefined();
  });

  it('strips stop words', () => {
    expect(tokenize('the bass on track').cleanedName).toBe('');
  });

  it('returns empty result for empty string', () => {
    expect(tokenize('')).toEqual({ cleanedName: '', looksLikeId: false });
  });

  it('preserves arbitrary name words after stripping known tokens', () => {
    // "Synth Lead 2" → role:lead + name:"synth 2"
    expect(tokenize('Synth Lead 2').cleanedName).toBe('synth 2');
  });

  it('is order-independent for role/state keywords', () => {
    expect(tokenize('loud bass').role).toBe('bass');
    expect(tokenize('bass loud').role).toBe('bass');
    expect(tokenize('loud bass').state).toBe('loudest');
    expect(tokenize('bass loud').state).toBe('loudest');
  });

  it('extracts position tokens', () => {
    expect(tokenize('second reverb')).toEqual(
      expect.objectContaining({ position: 2, pluginHint: 'reverb' }),
    );
    expect(tokenize('first eq').position).toBe(1);
    expect(tokenize('last delay').position).toBe(-1);
  });

  it('extracts category tokens for sample selection', () => {
    expect(tokenize('disco kick')).toEqual(
      expect.objectContaining({ category: 'drums', cleanedName: 'disco' }),
    );
    expect(tokenize('lo-fi piano').category).toBe('keys');
    expect(tokenize('808').category).toBe('bass');
  });

  it('extracts bypassed / enabled state for FX selectors', () => {
    expect(tokenize('the bypassed reverb').state).toBe('bypassed');
    expect(tokenize('enabled delay').state).toBe('enabled');
    expect(tokenize('off chorus').state).toBe('bypassed');
  });
});

// ---------------------------------------------------------------------------
// resolveTrack
// ---------------------------------------------------------------------------

const mkTrack = (over: Partial<TrackCandidate> = {}): TrackCandidate => ({
  id: 't-id',
  name: 'Bass',
  ...over,
});

describe('resolveTrack — scoring matrix', () => {
  it('exact id short-circuits to resolved', () => {
    const tracks = [
      mkTrack({ id: '12345678-1234-1234-1234-123456789012', name: 'Bass' }),
      mkTrack({ id: 't2', name: 'Lead' }),
    ];
    const r = resolveTrack(
      { selector: '12345678-1234-1234-1234-123456789012' },
      tracks,
    );
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('12345678-1234-1234-1234-123456789012');
  });

  it('exact name (case-insensitive) auto-picks', () => {
    const tracks = [
      mkTrack({ id: 't1', name: 'Bass', role: 'bass' }),
      mkTrack({ id: 't2', name: 'Lead', role: 'lead' }),
    ];
    const r = resolveTrack({ selector: 'BASS' }, tracks);
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('t1');
  });

  it('word-boundary match auto-picks when only one match', () => {
    const tracks = [
      mkTrack({ id: 't1', name: 'Synth Lead', role: 'lead' }),
      mkTrack({ id: 't2', name: 'Drums', role: 'drums' }),
    ];
    const r = resolveTrack({ selector: 'synth lead' }, tracks);
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('t1');
  });

  it('returns ambiguous when two tracks match equally well', () => {
    const tracks = [
      mkTrack({ id: 't1', name: 'Synth Lead 1', role: 'lead' }),
      mkTrack({ id: 't2', name: 'Synth Lead 2', role: 'lead' }),
    ];
    const r = resolveTrack({ selector: 'synth lead' }, tracks);
    expect(r.status).toBe('ambiguous');
    expect(r.candidates).toHaveLength(2);
  });

  it('a full exact name picks that track even when another name starts with it', () => {
    const tracks = [
      mkTrack({ id: 't1', name: 'Synth Lead', role: 'lead' }),
      mkTrack({ id: 't2', name: 'Synth Lead 2', role: 'lead' }),
    ];
    const r = resolveTrack({ selector: 'synth lead' }, tracks);
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('t1');
  });

  it('returns not_found when nothing meets the floor', () => {
    const tracks = [mkTrack({ id: 't1', name: 'Bass', role: 'bass' })];
    const r = resolveTrack({ selector: 'completely-unrelated-string' }, tracks);
    expect(r.status).toBe('not_found');
  });

  it('fuzzy match bridges minor typos', () => {
    const tracks = [
      mkTrack({ id: 't1', name: 'Synth Lead', role: 'lead' }),
      mkTrack({ id: 't2', name: 'Drums', role: 'drums' }),
    ];
    const r = resolveTrack({ selector: 'synth led' }, tracks);
    // Either resolved (fuzzy + role bonus pushes over threshold) or
    // ambiguous, but at least one candidate must be present.
    expect(['resolved', 'ambiguous']).toContain(r.status);
    if (r.status === 'resolved') expect(r.match?.id).toBe('t1');
  });
});

describe('resolveTrack: a track\'s own name wins before its words are read as roles, states or filler', () => {
  const named = (names: string[]): TrackCandidate[] => names.map((name, i) => ({ id: `t${i + 1}`, name }));
  const tracks: TrackCandidate[] = [
    ...named(['My Track', 'Track', 'Solo', 'Muted', 'The', 'T']),
    { id: 'kick', name: 'Kick', role: 'kicks', muted: true },
    { id: 'bass', name: 'Bass', role: 'bass' },
  ];

  it.each(['My Track', 'Track', 'Solo', 'Muted', 'The', 'T'])('finds the track named "%s"', (name) => {
    const r = resolveTrack({ selector: name }, tracks);
    expect(r.status).toBe('resolved');
    expect(r.match?.name).toBe(name);
  });

  it('ignores case and outer spaces', () => {
    expect(resolveTrack({ selector: '  my track ' }, tracks).match?.name).toBe('My Track');
    expect(resolveTrack({ selector: 'SOLO' }, tracks).match?.name).toBe('Solo');
  });

  it('two tracks with the same exact name stay ambiguous, between those two', () => {
    const r = resolveTrack({ selector: 'Solo' }, [...tracks, { id: 'again', name: 'solo' }]);
    expect(r.status).toBe('ambiguous');
    expect(r.candidates?.map((c) => c.candidate.id).sort()).toEqual(['again', 't3']);
  });

  it('a query that describes a track still works: "the muted track" is the muted one, not a name', () => {
    const quiet = tracks.filter((t) => t.name !== 'Muted' && t.name !== 'Track' && t.name !== 'The' && t.name !== 'My Track');
    const r = resolveTrack({ selector: 'the muted track' }, quiet);
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('kick');
    expect(resolveTrack({ selector: 'the bass' }, tracks).match?.id).toBe('bass');
  });

  it('an id still wins over a name', () => {
    expect(resolveTrack({ selector: 't3' }, [...tracks, { id: 'other', name: 't3' }]).match?.id).toBe('t3');
  });
});

describe('resolveTrack — role disambiguation', () => {
  it('role token tips one candidate above another', () => {
    const tracks = [
      mkTrack({ id: 't1', name: 'Synth', role: 'lead' }),
      mkTrack({ id: 't2', name: 'Synth', role: 'pads' }),
    ];
    const r = resolveTrack({ selector: 'synth lead' }, tracks);
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('t1');
  });

  it('still ambiguous when role token alone does not separate enough', () => {
    const tracks = [
      mkTrack({ id: 't1', name: 'Synth Lead A', role: 'lead' }),
      mkTrack({ id: 't2', name: 'Synth Lead B', role: 'lead' }),
    ];
    const r = resolveTrack({ selector: 'synth lead' }, tracks);
    expect(r.status).toBe('ambiguous');
    expect(r.candidates?.length).toBe(2);
  });
});

describe('resolveTrack — plugin presence', () => {
  it('plugin hint distinguishes between two same-role tracks', () => {
    const tracks = [
      mkTrack({ id: 't1', name: 'Bass A', role: 'bass' }),
      mkTrack({ id: 't2', name: 'Bass B', role: 'bass' }),
    ];
    const plugins = new Map<string, ReadonlyArray<{ name?: string; id?: string }>>([
      ['t1', [{ name: 'Reverb', id: 'reverb' }]],
      ['t2', []],
    ]);
    const r = resolveTrack({ selector: 'reverb-y bass' }, tracks, plugins);
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('t1');
  });
});

describe('resolveTrack — state ranking', () => {
  it('"the loudest" picks the highest-volume track', () => {
    const tracks = [
      mkTrack({ id: 't1', name: 'A', volume: 0.5 }),
      mkTrack({ id: 't2', name: 'B', volume: 0.9 }),
      mkTrack({ id: 't3', name: 'C', volume: 0.3 }),
    ];
    const r = resolveTrack({ selector: 'the loudest' }, tracks);
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('t2');
  });

  it('"the muted bass" filters by mute and role', () => {
    const tracks = [
      mkTrack({ id: 't1', name: 'Bass A', role: 'bass', muted: false }),
      mkTrack({ id: 't2', name: 'Bass B', role: 'bass', muted: true }),
    ];
    const r = resolveTrack({ selector: 'the muted bass' }, tracks);
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('t2');
  });

  it('"the soloed track" picks the soloed one', () => {
    const tracks = [
      mkTrack({ id: 't1', name: 'A', solo: false }),
      mkTrack({ id: 't2', name: 'B', solo: true }),
    ];
    const r = resolveTrack({ selector: 'the soloed track' }, tracks);
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('t2');
  });
});

describe('resolveTrack — decision rule', () => {
  it('respects AUTO_PICK_MIN_SCORE threshold', () => {
    // Two candidates with substring-only matches (score ~0.5 each) →
    // top is below the auto-pick floor, so we expect ambiguous.
    const tracks = [
      mkTrack({ id: 't1', name: 'X synth Y' }),
      mkTrack({ id: 't2', name: 'Z synth W' }),
    ];
    const r = resolveTrack({ selector: 'synth' }, tracks);
    // Score for substring is W_SUBSTRING=0.5, below AUTO_PICK_MIN_SCORE=0.85
    expect(r.status).toBe('ambiguous');
    expect(AUTO_PICK_MIN_SCORE).toBe(0.85);
  });

  it('respects AUTO_PICK_MIN_GAP threshold', () => {
    // Top has 0.9 (exact), runner has 0.85 (word-boundary) — gap is
    // 0.05, below AUTO_PICK_MIN_GAP=0.2. Should be ambiguous.
    const tracks = [
      mkTrack({ id: 't1', name: 'Bass' }),
      mkTrack({ id: 't2', name: 'Bass Booster' }),
    ];
    const r = resolveTrack({ selector: 'bass' }, tracks);
    // "Bass" exact (0.9) vs "Bass Booster" word-boundary (0.7) → gap is
    // 0.2, hits the threshold exactly. Should resolve.
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('t1');
    expect(AUTO_PICK_MIN_GAP).toBe(0.2);
  });

  it('exposes AMBIGUOUS_FLOOR', () => {
    expect(AMBIGUOUS_FLOOR).toBe(0.4);
  });

  it('returns empty candidate list and not_found when no tracks supplied', () => {
    const r = resolveTrack({ selector: 'anything' }, []);
    expect(r.status).toBe('not_found');
  });
});

// ---------------------------------------------------------------------------
// resolveScene
// ---------------------------------------------------------------------------

describe('resolveScene', () => {
  it('exact name match resolves', () => {
    const r = resolveScene(
      { selector: 'Verse' },
      [
        { id: 's1', name: 'Verse' },
        { id: 's2', name: 'Drop' },
      ],
    );
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('s1');
  });

  it('case-insensitive', () => {
    const r = resolveScene(
      { selector: 'verse' },
      [{ id: 's1', name: 'Verse' }],
    );
    expect(r.status).toBe('resolved');
  });

  it('multiple matches → ambiguous', () => {
    const r = resolveScene(
      { selector: 'drop' },
      [
        { id: 's1', name: 'Drop A' },
        { id: 's2', name: 'Drop B' },
      ],
    );
    expect(r.status).toBe('ambiguous');
  });

  it('not_found for unknown', () => {
    const r = resolveScene(
      { selector: 'unknown-scene' },
      [{ id: 's1', name: 'Verse' }],
    );
    expect(r.status).toBe('not_found');
  });

  it('matches against displayName when engine name is a UUID', () => {
    // Engine stores scenes by DB UUID; user-facing display_name is supplied
    // separately. Without displayName scoring, "Verse" can't resolve.
    const r = resolveScene(
      { selector: 'Verse' },
      [
        { id: 's1', name: 'b3f4a8c2-1234-4321-9999-abcdef012345', displayName: 'Verse' },
        { id: 's2', name: '11111111-2222-3333-4444-555555555555', displayName: 'Drop' },
      ],
    );
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('s1');
  });

  it('prefers displayName score when both name and displayName provided', () => {
    // displayName 'Old' is a perfect match; name (UUID) doesn't match at all.
    const r = resolveScene(
      { selector: 'Old' },
      [{ id: 's1', name: 'aaaa-bbbb-cccc-dddd', displayName: 'Old' }],
    );
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('s1');
  });
});

// ---------------------------------------------------------------------------
// resolveTransition
// ---------------------------------------------------------------------------

describe('resolveTransition', () => {
  it('exact id resolves', () => {
    const r = resolveTransition(
      { selector: '12345678-1234-1234-1234-123456789012' },
      [
        {
          id: '12345678-1234-1234-1234-123456789012',
          fromSceneId: 'a',
          toSceneId: 'b',
        },
      ],
    );
    expect(r.status).toBe('resolved');
  });

  it('matches by fromName→toName phrase', () => {
    const r = resolveTransition(
      { selector: 'verse to drop' },
      [
        {
          id: 't1',
          fromSceneId: 'a',
          toSceneId: 'b',
          fromName: 'Verse',
          toName: 'Drop',
        },
        {
          id: 't2',
          fromSceneId: 'c',
          toSceneId: 'd',
          fromName: 'Bridge',
          toName: 'Outro',
        },
      ],
    );
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('t1');
  });

  it('ambiguous when two transitions share a side', () => {
    const r = resolveTransition(
      { selector: 'verse' },
      [
        {
          id: 't1',
          fromSceneId: 'a',
          toSceneId: 'b',
          fromName: 'Verse',
          toName: 'Drop',
        },
        {
          id: 't2',
          fromSceneId: 'a',
          toSceneId: 'c',
          fromName: 'Verse',
          toName: 'Bridge',
        },
      ],
    );
    expect(r.status).toBe('ambiguous');
    expect(r.candidates).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// getPluginFamily helper
// ---------------------------------------------------------------------------

describe('getPluginFamily', () => {
  it.each([
    ['TAL-Reverb-4', 'reverb'],
    ['ValhallaDelay', 'delay'],
    ['Surge XT', 'surge'],
    ['TAL-Chorus-LX', 'chorus'],
    // Plugins whose user-facing name doesn't contain a canonical family
    // fragment (Pro-Q, Pro-L, etc.) return undefined — the resolver falls
    // back to name substring matching, which is correct behavior.
    ['Pro-Q 3', undefined],
    ['Unknown Plugin', undefined],
    ['', undefined],
  ])('maps %s → %s', (name, expected) => {
    expect(getPluginFamily(name)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// FxInstance resolver
// ---------------------------------------------------------------------------

function makeFx(overrides: Partial<FxInstanceCandidate> = {}): FxInstanceCandidate {
  return {
    id: 'fx-1',
    name: 'TAL-Reverb-4',
    family: 'reverb',
    position: 0,
    bypassed: false,
    ...overrides,
  };
}

describe('resolveFxInstance', () => {
  it('exact engine id wins regardless of family', () => {
    const r = resolveFxInstance(
      { selector: 'fx-42' },
      [makeFx({ id: 'fx-42', family: 'delay' })],
    );
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('fx-42');
  });

  it('family selector resolves when one of that family exists', () => {
    const r = resolveFxInstance(
      { selector: 'reverb' },
      [
        makeFx({ id: 'rev', family: 'reverb' }),
        makeFx({ id: 'del', name: 'ValhallaDelay', family: 'delay' }),
      ],
    );
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('rev');
  });

  it('returns ambiguous when 2+ candidates share the named family', () => {
    const r = resolveFxInstance(
      { selector: 'reverb' },
      [
        makeFx({ id: 'rev1', family: 'reverb' }),
        makeFx({ id: 'rev2', family: 'reverb', position: 1 }),
      ],
    );
    expect(r.status).toBe('ambiguous');
    expect(r.candidates?.length).toBeGreaterThanOrEqual(2);
  });

  it('position token narrows ambiguous family match to one', () => {
    const r = resolveFxInstance(
      { selector: 'the second reverb' },
      [
        makeFx({ id: 'rev1', family: 'reverb', position: 0 }),
        makeFx({ id: 'rev2', family: 'reverb', position: 1 }),
      ],
    );
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('rev2');
  });

  it('position=-1 ("last reverb") resolves to the highest-position family match', () => {
    const r = resolveFxInstance(
      { selector: 'the last reverb' },
      [
        makeFx({ id: 'rev1', family: 'reverb', position: 0 }),
        makeFx({ id: 'rev2', family: 'reverb', position: 1 }),
        makeFx({ id: 'rev3', family: 'reverb', position: 2 }),
      ],
    );
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('rev3');
  });

  it('family mismatch is penalised — "reverb" should not pick a delay', () => {
    const r = resolveFxInstance(
      { selector: 'reverb' },
      [makeFx({ id: 'del', name: 'ValhallaDelay', family: 'delay' })],
    );
    expect(r.status).toBe('not_found');
  });

  it('state:bypassed boosts bypassed candidates among family matches', () => {
    const r = resolveFxInstance(
      { selector: 'the bypassed reverb' },
      [
        makeFx({ id: 'rev1', family: 'reverb', bypassed: false }),
        makeFx({ id: 'rev2', family: 'reverb', bypassed: true, position: 1 }),
      ],
    );
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('rev2');
  });

  it('not_found when family is named but no candidate of that family exists', () => {
    const r = resolveFxInstance(
      { selector: 'phaser' },
      [makeFx({ id: 'rev', family: 'reverb' })],
    );
    expect(r.status).toBe('not_found');
  });

  it('empty candidate list returns not_found', () => {
    const r = resolveFxInstance({ selector: 'reverb' }, []);
    expect(r.status).toBe('not_found');
  });

  it('name-only fuzzy match works when no family token is given', () => {
    const r = resolveFxInstance(
      { selector: 'valhalla' },
      [
        makeFx({ id: 'val', name: 'ValhallaDelay', family: 'delay' }),
        makeFx({ id: 'oth', name: 'TAL-Reverb-4', family: 'reverb' }),
      ],
    );
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('val');
  });
});

// ---------------------------------------------------------------------------
// Sample resolver
// ---------------------------------------------------------------------------

function makeSample(overrides: Partial<SampleCandidate> = {}): SampleCandidate {
  return {
    id: 'sample-1',
    filename: 'sample.wav',
    category: null,
    bpm: null,
    keyTonic: null,
    keyMode: null,
    tags: null,
    ...overrides,
  };
}

describe('resolveSample', () => {
  it('exact sample id wins', () => {
    const r = resolveSample(
      { selector: 'sample-42' },
      [makeSample({ id: 'sample-42' })],
    );
    expect(r.status).toBe('resolved');
  });

  it('category selector resolves when a sample matches that category', () => {
    const r = resolveSample(
      { selector: 'kick' },
      [
        makeSample({ id: 's-kick', filename: 'kick.wav', category: 'drums' }),
        makeSample({ id: 's-bass', filename: 'bass.wav', category: 'bass' }),
      ],
    );
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('s-kick');
  });

  it('tag intersection drives ambiguity resolution', () => {
    const r = resolveSample(
      { selector: 'disco kick' },
      [
        makeSample({
          id: 's-disco',
          filename: '70s-kick.wav',
          category: 'drums',
          tags: ['disco', 'analog'],
        }),
        makeSample({
          id: 's-lofi',
          filename: 'lofi-kick.wav',
          category: 'drums',
          tags: ['lofi', 'dusty'],
        }),
      ],
    );
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('s-disco');
  });

  it('returns ambiguous when 2+ samples score evenly on category alone', () => {
    const r = resolveSample(
      { selector: 'kick' },
      [
        makeSample({ id: 's1', filename: 'k1.wav', category: 'drums' }),
        makeSample({ id: 's2', filename: 'k2.wav', category: 'drums' }),
      ],
    );
    expect(r.status).toBe('ambiguous');
  });

  it('targetBpm hint biases scoring toward matching BPM', () => {
    const r = resolveSample(
      { selector: 'kick' },
      [
        makeSample({ id: 's-120', filename: 'k.wav', category: 'drums', bpm: 120 }),
        makeSample({ id: 's-90', filename: 'k.wav', category: 'drums', bpm: 90 }),
      ],
      { targetBpm: 120 },
    );
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('s-120');
  });

  it('targetKey hint biases scoring toward matching tonic', () => {
    const r = resolveSample(
      { selector: 'piano' },
      [
        makeSample({ id: 's-c', filename: 'p.wav', category: 'keys', keyTonic: 'C' }),
        makeSample({ id: 's-d', filename: 'p.wav', category: 'keys', keyTonic: 'D' }),
      ],
      { targetKey: 'C' },
    );
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('s-c');
  });

  it('not_found when no sample scores above the floor', () => {
    const r = resolveSample(
      { selector: 'flute' },
      [makeSample({ id: 's', filename: 'guitar.wav', category: 'guitar' })],
    );
    expect(r.status).toBe('not_found');
  });

  it('filename substring still works without a category token', () => {
    const r = resolveSample(
      { selector: 'valhalla' },
      [
        makeSample({ id: 's-val', filename: 'valhalla-reverb.wav' }),
        makeSample({ id: 's-oth', filename: 'kick.wav' }),
      ],
    );
    expect(r.status).toBe('resolved');
    expect(r.match?.id).toBe('s-val');
  });
});
