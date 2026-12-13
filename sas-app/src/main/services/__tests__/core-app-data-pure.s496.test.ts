/**
 * @jest-environment node
 *
 * S-496 (L5 S6; ADR 0006 D23-D25, D32): the pure halves: the chord/key conversion both ways, the meta rules, and the
 * identity rows (the five states and every why, S-493) with the push decision.
 */
import { describe, it, expect } from '@jest/globals';
import { chordIntents, coreChordsFromLegacy, coreKeyFromLegacy, kindIntent, legacyFromCore, sameChords, EMPTY_CHORDS } from '../core-chords';
import { checkMetaKey, isMetaLimit, metaPatchIntent, metaPatchIsNoop, withoutMeta } from '../core-meta';
import { identityRow, parseCoreIdentity, pushDecision, IDENTITY_STATES, type CoreIdentity } from '../core-identity';
import { collapseStoredChords } from '../../../shared/utils/chord-grid';

const M44 = { num: 4, den: 4 };
const M34 = { num: 3, den: 4 };
const M68 = { num: 6, den: 8 };

function dense(roots: string[], slotsPerBar: number): Array<{ root: string; quality: string; position: number }> {
  return roots.flatMap((r, bar) => Array.from({ length: slotsPerBar }, (_, i) => ({ root: r, quality: '', position: bar * slotsPerBar + i })));
}

describe('chords: legacy grid -> typed segments (D24)', () => {
  it('a dense 4/4 grid becomes one merged segment per run, in ticks', () => {
    const r = coreChordsFromLegacy({ key: { tonic: 'C', mode: 'major' }, chords: dense(['C', 'F', 'G', 'G'], 4), locked: false, seed: 0 }, { lengthBars: 4, meter: M44 });
    expect(r).toEqual({
      ok: true,
      key: { tonic: 'C', mode: 'major' },
      dropped: [],
      chords: {
        locked: false,
        seed: 0, // a seed of 0 stays 0 (the app's `seed || null` is not copied)
        segments: [
          { start: 0, end: 192_000, root: 'C', quality: '' },
          { start: 192_000, end: 384_000, root: 'F', quality: '' },
          { start: 384_000, end: 768_000, root: 'G', quality: '' },
        ],
      },
    });
  });

  it('a slot is 192,000 / den ticks (6/8: 24,000); a sparse legacy row keeps its gaps', () => {
    const r = coreChordsFromLegacy({ key: null, chords: [{ root: 'D', quality: 'm', position: 0 }, { root: 'A', quality: '7', position: 6 }] }, { lengthBars: 2, meter: M68 });
    expect(r.ok && r.chords.segments).toEqual([
      { start: 0, end: 24_000, root: 'D', quality: 'm' },
      { start: 144_000, end: 168_000, root: 'A', quality: '7' },
    ]);
  });

  it('duplicates and positions past the length are dropped and reported; non-integer or negative positions are refused', () => {
    const r = coreChordsFromLegacy(
      { key: { tonic: 'A', mode: 'minor' }, chords: [{ root: 'A', quality: 'm', position: 0 }, { root: 'C', quality: '', position: 0 }, { root: 'E', quality: '', position: 24 }] },
      { lengthBars: 2, meter: M34 }
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.chords.segments).toEqual([{ start: 0, end: 48_000, root: 'A', quality: 'm' }]);
      expect(r.dropped).toHaveLength(2);
    }
    expect(coreChordsFromLegacy({ key: null, chords: [{ root: 'A', quality: '', position: 1.5 }] }, { lengthBars: 2, meter: M44 })).toMatchObject({ ok: false, pointer: '/chords/0/position' });
    expect(coreChordsFromLegacy({ key: null, chords: [{ root: 'A', quality: '', position: -1 }] }, { lengthBars: 2, meter: M44 })).toMatchObject({ ok: false });
    expect(coreChordsFromLegacy({ key: null, chords: [{ root: 'H', quality: '', position: 0 }] }, { lengthBars: 2, meter: M44 })).toMatchObject({ ok: false, pointer: '/chords/0/root' });
    expect(coreChordsFromLegacy({ key: null, chords: [{ root: 'A', quality: 'x'.repeat(17), position: 0 }] }, { lengthBars: 2, meter: M44 })).toMatchObject({ ok: false, pointer: '/chords/0/quality' });
    expect(coreChordsFromLegacy({ key: null, chords: [], seed: 1.5 }, { lengthBars: 2, meter: M44 })).toMatchObject({ ok: false, pointer: '/seed' });
  });

  it('the key: none -> null, a null or empty mode -> major, a bad tonic refused; one encoding of "no key"', () => {
    expect(coreKeyFromLegacy({ tonic: 'C', mode: 'none' })).toEqual({ ok: true, key: null });
    expect(coreKeyFromLegacy({ tonic: 'F#', mode: null })).toEqual({ ok: true, key: { tonic: 'F#', mode: 'major' } });
    expect(coreKeyFromLegacy({ tonic: 'Eb', mode: '' })).toEqual({ ok: true, key: { tonic: 'Eb', mode: 'major' } });
    expect(coreKeyFromLegacy({ tonic: 'D', mode: 'Dorian' })).toEqual({ ok: true, key: { tonic: 'D', mode: 'dorian' } });
    expect(coreKeyFromLegacy(null)).toEqual({ ok: true, key: null });
    expect(coreKeyFromLegacy({ tonic: 'X', mode: 'major' }).ok).toBe(false);
  });

  it('typed -> legacy reconstitutes the slot JSON exactly (round trip of a valid grid, in 4/4 and 3/4)', () => {
    for (const [meter, bars] of [[M44, 4], [M34, 8]] as const) {
      const grid = dense(['A', 'F', 'C', 'G'].slice(0, Math.min(4, bars)), meter.num);
      const conv = coreChordsFromLegacy({ key: { tonic: 'A', mode: 'minor' }, chords: grid, locked: true, seed: 42 }, { lengthBars: bars, meter });
      expect(conv.ok).toBe(true);
      if (!conv.ok) continue;
      const back = legacyFromCore({ chords: conv.chords, key: conv.key, meter });
      expect(back).toEqual({ key: { tonic: 'A', mode: 'minor' }, chords: grid, barsPerChord: 1, locked: true, seed: 42 });
      // The legacy readers' collapse is unchanged by the round trip.
      expect(collapseStoredChords(back?.chords)).toEqual(collapseStoredChords(grid));
    }
    expect(legacyFromCore({ chords: EMPTY_CHORDS, key: null, meter: M44 })).toBeNull();
  });

  it('intents skip what already holds the value; a transition never names itself', () => {
    const now = { chords: { locked: false, seed: null, segments: [{ start: 0, end: 192_000, root: 'C', quality: '' }] }, key: { tonic: 'C', mode: 'major' } };
    expect(chordIntents('s', now, now)).toEqual([]);
    expect(chordIntents('s', now, { ...now, key: null })).toEqual([{ command: 'scene.setKey', params: { sceneId: 's', key: null } }]);
    expect(sameChords(now.chords, { ...now.chords, locked: true })).toBe(false);
    expect(kindIntent('t', { type: 'transition', from: 'a', to: 'b' })).toEqual({ ok: true, intent: { command: 'scene.setKind', params: { sceneId: 't', kind: { type: 'transition', from: 'a', to: 'b' } } } });
    expect(kindIntent('t', { type: 'transition', from: 't', to: 'b' }).ok).toBe(false);
    expect(kindIntent('t', { type: 'scene' })).toMatchObject({ ok: true, intent: { params: { kind: { type: 'scene' } } } });
  });
});

describe('meta (D23)', () => {
  it('the key grammar and the reserved ids', () => {
    expect(checkMetaKey('app.color').ok).toBe(true);
    expect(checkMetaKey('plugin.@signalsandsorcery/drum.kit').ok).toBe(true);
    expect(checkMetaKey('app.a.b').ok).toBe(false);
    expect(checkMetaKey('color').ok).toBe(false);
    expect(checkMetaKey('plugin.App.x').ok).toBe(false);
    expect(checkMetaKey('plugin.SAS:host.x').ok).toBe(false);
    expect(checkMetaKey('app.has space').ok).toBe(false);
  });

  it('a patch: null removes, undefined is ignored, numbers are checked, 1 KiB a value', () => {
    const r = metaPatchIntent({ kind: 'scene', id: 's1' }, { 'app.color': '#ff0000', 'app.genre': null, 'app.seed': undefined });
    expect(r).toEqual({
      ok: true,
      intent: { command: 'meta.patch', params: { target: { kind: 'scene', id: 's1' }, set: { 'app.color': '#ff0000' }, remove: ['app.genre'] } },
      patch: { target: { kind: 'scene', id: 's1' }, set: { 'app.color': '#ff0000' }, remove: ['app.genre'] },
    });
    expect(metaPatchIntent({ kind: 'track', id: 't' }, { 'app.seed': 2 ** 54 }).ok).toBe(false);
    expect(metaPatchIntent({ kind: 'track', id: 't' }, { 'app.x': 1e-7 }).ok).toBe(false);
    expect(metaPatchIntent({ kind: 'track', id: 't' }, { 'app.x': 0.5, 'app.y': 0 }).ok).toBe(true);
    expect(metaPatchIntent({ kind: 'track', id: 't' }, { 'app.x': 'y'.repeat(1100) }).ok).toBe(false);
    expect(metaPatchIntent({ kind: 'track', id: 't' }, { 'app.x': { a: null } }).ok).toBe(true); // nested null is fine
    expect(metaPatchIntent({ kind: 'track', id: 't' }, { 'app.x': 1 }, ['app.x']).ok).toBe(false);
    expect(metaPatchIntent({ kind: 'scene' }, { 'app.x': 1 }).ok).toBe(false);
    expect(metaPatchIntent({ kind: 'project' }, { 'app.x': 1 })).toMatchObject({ ok: true, intent: { params: { target: { kind: 'project' } } } });
  });

  it('a no-op patch is detected; a meta-limit refusal drops only the meta members', () => {
    const p = metaPatchIntent({ kind: 'scene', id: 's' }, { 'app.genre': 'x' });
    expect(p.ok && metaPatchIsNoop({ 'app.genre': 'x' }, p.patch)).toBe(true);
    expect(p.ok && metaPatchIsNoop({}, p.patch)).toBe(false);
    expect(isMetaLimit({ errorCode: 'MODEL_LIMIT_EXCEEDED', details: { kind: 'meta' } })).toBe(true);
    expect(isMetaLimit({ errorCode: 'MODEL_LIMIT_EXCEEDED', details: { kind: 'chords' } })).toBe(false);
    const w = withoutMeta([{ command: 'scene.setKey', params: {} }, { command: 'meta.patch', params: { set: { 'app.genre': 'x' } } }]);
    expect(w).toEqual({ kept: [{ command: 'scene.setKey', params: {} }], droppedKeys: ['app.genre'] });
  });
});

describe('identity rows (S-493: every state and why) and the push decision', () => {
  const base = { readOnly: false, songName: 'Song' };
  const id = (state: string, why: string | null = null, extra: Partial<CoreIdentity> = {}): CoreIdentity =>
    parseCoreIdentity({ state, copiedFrom: null, ...(why ? { why } : {}), ...extra }) as CoreIdentity;

  it('parses the block; a state this app does not know is unverified + unknownState (never pushed)', () => {
    expect(parseCoreIdentity({ state: 'conflict', why: 'unverifiedPeer', copiedFrom: null, otherPath: '/x/Other.sasproject' })).toEqual({
      state: 'conflict', why: 'unverifiedPeer', copiedFrom: null, retryable: false, otherPath: '/x/Other.sasproject', errno: null,
    });
    const odd = parseCoreIdentity({ state: 'quantum' });
    expect(odd).toMatchObject({ state: 'unverified', unknownState: 'quantum' });
    expect(identityRow(odd, base)).toMatchObject({ pushBlocked: true });
    expect(parseCoreIdentity(undefined)).toBeNull();
  });

  it('ok shows nothing and pushes', () => {
    expect(identityRow(id('ok'), base)).toBeNull();
    expect(pushDecision(id('ok'), base)).toEqual({ kind: 'push' });
  });

  it('duplicate: each why has its own words and action; never pushed', () => {
    const rows = [
      [id('duplicate', 'readOnly'), 'saveAs', /read-only location/],
      [id('duplicate', 'commitFailed', { errno: 'ENOSPC' }), 'freeSpace', /disk is full/],
      [id('duplicate', 'commitFailed', { errno: 'EROFS' }), 'saveAs', /read-only/],
      [id('duplicate', 'commitFailed', { errno: 'EACCES' }), 'saveAs', /read-only/],
      [id('duplicate', 'commitFailed', { errno: 'io' }), 'reopen', /write failed/],
      [id('duplicate', 'volumeAmbiguous'), 'saveAs', /Copy of another project/],
      [id('duplicate', 'originalUnreachable'), 'saveAs', /Copy of another project/],
    ] as const;
    for (const [identity, action, words] of rows) {
      const row = identityRow(identity, base);
      expect(row).toMatchObject({ action, pushBlocked: true });
      expect(row?.message).toMatch(words);
      expect(pushDecision(identity, base).kind).toBe('refuse');
    }
  });

  it('busy: "Reopening..." while the automatic reopens run, then the read-only row with Reopen; never called a copy', () => {
    const b = id('busy', 'registryBusy', { retryable: true });
    expect(identityRow(b, base)).toMatchObject({ title: 'Reopening...', pushBlocked: true });
    const spent = identityRow(b, { ...base, afterRetries: true });
    expect(spent).toMatchObject({ action: 'reopen', pushBlocked: true });
    expect(spent?.message).not.toMatch(/copy/i);
  });

  it('unverified: registryRecovered / registryWriteFailed ask at the first push; readOnly, volumeUnknown and noRegistry never push and never ask', () => {
    for (const why of ['registryRecovered', 'registryWriteFailed']) {
      expect(identityRow(id('unverified', why), base)).toMatchObject({ action: 'confirmAtPush', pushBlocked: false });
      expect(pushDecision(id('unverified', why), base)).toEqual({ kind: 'confirmOriginal' });
    }
    expect(identityRow(id('unverified', 'readOnly'), base)).toMatchObject({ action: 'openWritable', pushBlocked: true });
    expect(identityRow(id('unverified', 'registryRecovered'), { ...base, readOnly: true })).toMatchObject({ message: 'Open from a writable location to sync.', pushBlocked: true });
    expect(identityRow(id('unverified', 'volumeUnknown'), base)?.message).toMatch(/disk cannot be identified/);
    expect(identityRow(id('unverified', 'noRegistry'), base)?.message).toMatch(/registry/);
    for (const why of ['readOnly', 'volumeUnknown', 'noRegistry']) expect(pushDecision(id('unverified', why), base).kind).toBe('refuse');
  });

  it('conflict: the D-354 question before any push', () => {
    const c = id('conflict', 'unverifiedPeer', { otherPath: '/a/B.sasproject' });
    expect(identityRow(c, base)).toMatchObject({ action: 'resolve', pushBlocked: false });
    expect(pushDecision(c, base)).toEqual({ kind: 'chooseCopy', otherPath: '/a/B.sasproject' });
  });

  it('identityUnavailable (the core runs without a registry) blocks every push, even an ok one, with no confirm', () => {
    for (const s of IDENTITY_STATES) {
      expect(pushDecision(id(s), { ...base, identityUnavailable: 'no registry' }).kind).toBe('refuse');
      expect(identityRow(id(s), { ...base, identityUnavailable: 'no registry' })).toMatchObject({ pushBlocked: true });
    }
  });

  it('no identity block (a core before D32) is never pushed', () => {
    expect(pushDecision(null, base).kind).toBe('refuse');
  });
});
