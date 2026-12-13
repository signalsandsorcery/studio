/**
 * Mute / solo per row (S-166, D-071, contract 0.8.0): doc-level trackStates,
 * set_track_mute / set_track_solo with exact inverses, the audible rule (mute
 * wins; any solo silences the unsoloed; catalog-aware), and the lowering — a
 * MIX state: the blocks are identical, silentStems / mix.stem_muted name what
 * a host silences live.
 */
import { describe, expect, it } from 'vitest';

import { applyOps, isTrackAudible, silentTracks, validateDoc } from '../apply';
import { canonicalJson } from '../canonical';
import { lowerLiteral, toContract } from '../lower';
import { seedDoc } from '../seed';
import { asArrangementId, type ArrangementDoc, type Op, type TrackId } from '../types';
import { CATALOG, SCENARIOS } from './scenarios';

const T = (s: string) => s as TrackId;
const ctx = { catalog: CATALOG };
const seeded = (): ArrangementDoc => seedDoc(CATALOG, null, { arrangementId: asArrangementId('arr'), projectId: 'p' });
const run = (doc: ArrangementDoc, ops: Op[]) => {
  const r = applyOps(doc, ops, ctx);
  expect(r.dropped).toEqual([]);
  return r;
};

describe('set_track_mute / set_track_solo', () => {
  it('only true flags are stored; exact inverses; clearing the last one removes the map', () => {
    const d = seeded();
    const r = run(d, [
      { op: 'set_track_mute', trackId: T('t_a_kick'), muted: true },
      { op: 'set_track_solo', trackId: T('t_a_kick'), soloed: true },
      { op: 'set_track_solo', trackId: T('t_b_lead'), soloed: true },
    ]);
    expect(r.doc!.trackStates).toEqual({ t_a_kick: { muted: true, soloed: true }, t_b_lead: { soloed: true } });
    expect(r.inverse).toEqual([
      { op: 'set_track_solo', trackId: 't_b_lead', soloed: false },
      { op: 'set_track_solo', trackId: 't_a_kick', soloed: false },
      { op: 'set_track_mute', trackId: 't_a_kick', muted: false },
    ]);
    expect(canonicalJson(applyOps(r.doc, r.inverse, ctx).doc)).toBe(canonicalJson(d));
    expect('trackStates' in applyOps(r.doc, r.inverse, ctx).doc!).toBe(false);
  });

  it('setting what is already set is a no-op (no inverse); bad values are invalid; turning ON needs a known track', () => {
    const d = run(seeded(), [{ op: 'set_track_mute', trackId: T('t_a_kick'), muted: true }]).doc!;
    const same = applyOps(d, [{ op: 'set_track_mute', trackId: T('t_a_kick'), muted: true }], ctx);
    expect([same.doc, same.inverse]).toEqual([d, []]);
    expect(applyOps(d, [{ op: 'set_track_mute', trackId: T('t_a_kick'), muted: 'yes' } as unknown as Op], ctx).dropped[0].reason).toBe('invalid');
    expect(applyOps(d, [{ op: 'set_track_solo', trackId: T('nope'), soloed: true }], ctx).dropped[0].reason).toBe('unknown_track');
    expect(applyOps(d, [{ op: 'set_track_solo', trackId: T('nope'), soloed: false }], ctx).dropped).toEqual([]);
  });

  it('survive every other edit, and an undone delete_arrangement brings them back', () => {
    const d = run(seeded(), [{ op: 'set_track_solo', trackId: T('t_a_bass'), soloed: true }]).doc!;
    const edited = run(d, [{ op: 'set_layer_gain', variantId: 'arr:v1' as never, trackId: T('t_a_kick'), gainDb: -3 }]).doc!;
    expect(edited.trackStates).toEqual({ t_a_bass: { soloed: true } });
    const del = run(d, [{ op: 'delete_arrangement', arrangementId: d.id }]);
    expect(canonicalJson(applyOps(null, del.inverse, ctx).doc)).toBe(canonicalJson(d));
  });

  it("forward compatible: a newer peer's keys in a row's state are carried through edits and undo", () => {
    const raw = JSON.parse(JSON.stringify(seeded()));
    raw.trackStates = { t_a_kick: { muted: true, armed: 'later' } };
    expect(validateDoc(raw)).toEqual([]);
    const r = run(raw, [{ op: 'set_track_mute', trackId: T('t_a_kick'), muted: false }]);
    expect(r.doc!.trackStates).toEqual({ t_a_kick: { armed: 'later' } });
    expect(canonicalJson(applyOps(r.doc, r.inverse, ctx).doc)).toBe(canonicalJson(raw));
    raw.trackStates = { t_a_kick: { muted: 'yes' } };
    expect(validateDoc(raw)).toEqual(['trackStates: muted must be true or false']);
  });
});

describe('who is audible', () => {
  const with_ = (ops: Op[]) => run(seeded(), ops).doc!;

  it('nothing set: everyone; a mute silences its row', () => {
    expect(isTrackAudible(seeded(), T('t_a_kick'))).toBe(true);
    const d = with_([{ op: 'set_track_mute', trackId: T('t_a_kick'), muted: true }]);
    expect([isTrackAudible(d, T('t_a_kick')), isTrackAudible(d, T('t_a_bass'))]).toEqual([false, true]);
  });

  it('any solo: only soloed rows; mute wins over solo', () => {
    const d = with_([
      { op: 'set_track_solo', trackId: T('t_a_kick'), soloed: true },
      { op: 'set_track_solo', trackId: T('t_a_bass'), soloed: true },
      { op: 'set_track_mute', trackId: T('t_a_bass'), muted: true },
    ]);
    expect(silentTracks(d, CATALOG)).toEqual(CATALOG.tracks.map((t) => t.id).filter((id) => id !== 't_a_kick'));
  });

  it("a solo on a row the catalog no longer has doesn't silence the rest (with the catalog)", () => {
    const raw = JSON.parse(JSON.stringify(seeded()));
    raw.trackStates = { gone: { soloed: true } };
    expect(isTrackAudible(raw, T('t_a_kick'), CATALOG)).toBe(true);
    expect(isTrackAudible(raw, T('t_a_kick'))).toBe(false); // without it, the solo counts
  });
});

describe('the lowering: a mix state, the blocks unchanged', () => {
  it('silentStems names what to silence; the blocks are byte-identical; the contract mix carries it', () => {
    const d = seeded();
    const muted = run(d, [
      { op: 'set_track_solo', trackId: T('t_b_lead'), soloed: true },
      { op: 'set_track_solo', trackId: T('t_a_kick'), soloed: true },
    ]).doc!;
    const plain = lowerLiteral(d, CATALOG);
    const lowered = lowerLiteral(muted, CATALOG);
    expect(canonicalJson(lowered.blocks)).toBe(canonicalJson(plain.blocks));
    expect('silentStems' in plain).toBe(false);
    expect(lowered.silentStems).toEqual(['t_a_bass', 't_a_pad', 't_b_chords', 't_b_kick', 't_c_bell', 't_c_perc']);
    const stems = Object.fromEntries(Object.keys(lowered.stems).map((ref) => [ref, { content_hash: `h-${ref}` }]));
    const opts = { bpm: 120, sampleRate: 48000, bundleHash: 'b', stems };
    expect(toContract(lowered, CATALOG, opts).mix.stem_muted).toEqual(lowered.silentStems);
    expect('stem_muted' in toContract(plain, CATALOG, opts).mix).toBe(false);
  });

  it.each(SCENARIOS.map((make) => make()))('$name: muting every row changes only silentStems', (s) => {
    const ops: Op[] = s.lowerCatalog.tracks.map((t) => ({ op: 'set_track_mute', trackId: t.id, muted: true }));
    const muted = applyOps(s.doc, ops, { catalog: s.lowerCatalog }).doc!;
    const plain = lowerLiteral(s.doc, s.lowerCatalog);
    const lowered = lowerLiteral(muted, s.lowerCatalog);
    const { silentStems, ...rest } = lowered;
    expect(canonicalJson(rest)).toBe(canonicalJson(plain));
    expect(silentStems).toEqual(Object.keys(plain.stems).sort());
  });
});
