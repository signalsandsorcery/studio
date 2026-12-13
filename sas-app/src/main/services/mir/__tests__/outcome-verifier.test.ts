/**
 * S-389 — the outcome verifier's truth tables: for every M0 clause kind, achieved / partial / failed /
 * unknown; every op; satisfy all | any | k_of_n; forbidden and preferred; structural-only evidence;
 * min_confidence; unsupported kinds; misplaced evidence; scope matching; refs and tolerances from the
 * real thresholds-v1.json.
 */
import { describe, it, expect } from '@jest/globals';

import type { Measurement, MeasurementId, MeasurementStatus, MeasurementValues } from '../../../../shared/types/measurement.types';
import type { OutcomeClause, OutcomeEvidence, OutcomeSpec } from '../../../../shared/types/outcome.types';
import { buildMeasurement } from '../measurement-envelope';
import { combineEvidence, readField, verifyOutcome } from '../outcome-verifier';
import { loadThresholdsFile } from '../thresholds';

const T = loadThresholdsFile();

function m(
  id: MeasurementId,
  values: MeasurementValues | null,
  opts: { status?: MeasurementStatus; confidence?: number | null; trackId?: string | null; sceneId?: string; reason?: string; at?: string } = {}
): Measurement {
  return buildMeasurement({
    id,
    subject: {
      kind: 'render',
      sha256: `${id}-sha`,
      contentHash: null,
      recipe: null,
      grid: null,
      sceneId: opts.sceneId ?? 's1',
      trackId: opts.trackId ?? null,
    },
    producedBy: { tool: 'sas-app', command: id },
    params: {},
    status: opts.status ?? 'ok',
    values,
    confidence: opts.confidence ?? null,
    ...(opts.reason ? { reason: opts.reason } : {}),
    measuredAt: opts.at ?? '2026-10-25T10:00:00.000Z',
  });
}

const STRUCTURAL = m('structural-1', {
  bars: 16,
  timeSignature: '4/4',
  bpm: 128,
  key: { tonic: 'C', mode: 'minor' },
  genre: 'Breakbeat',
  roles: ['bass', 'drums'],
  tracks: [
    { id: 't1', role: 'drums', pluginId: '@signalsandsorcery/drum-generator', sampleOrigin: null, presetName: null },
    { id: 't2', role: 'bass', pluginId: '@signalsandsorcery/bass-generator', sampleOrigin: null, presetName: 'Alto Sax Lead' },
    { id: 't3', role: 'synth', pluginId: null, sampleOrigin: 'pack', sampleTags: ['sax', 'riff'] },
  ],
});
const TEMPO = m('tempo-1', { bpm: 64.2 }); // half-time lock of 128
const KEY = m('key-1', { key: { tonic: 'C', mode: 'minor' } }, { confidence: 0.8 });
const LUFS = m('lufs-1', { integratedLufs: -14.4, preTrimPeakDb: -1.2, truePeakDbtp: -1.0 });
const SILENCE = m('silence-1', { peakDb: -3, integratedLufs: -14.4 });
const ALL = [STRUCTURAL, TEMPO, KEY, LUFS, SILENCE];

function ev(id: MeasurementId, field: string, op: OutcomeEvidence['op'], value?: OutcomeEvidence['value'], ref?: string): OutcomeEvidence {
  return { id, field, op, ...(value !== undefined ? { value } : {}), ...(ref !== undefined ? { ref } : {}) };
}

function spec(...clauses: OutcomeClause[]): OutcomeSpec {
  return { version: 'outcome-1', clauses };
}

function verdictOf(clause: OutcomeClause, measurements: readonly Measurement[] = ALL): { verdict: string; status: string; evidence: string[] } {
  const v = verifyOutcome({ spec: spec(clause), measurements, thresholds: T });
  return { verdict: v.verdict, status: v.clauses[0].status, evidence: v.clauses[0].evidence.map((e) => e.status) };
}

describe('truth tables per M0 clause kind', () => {
  it('bars (structural-1)', () => {
    expect(verdictOf({ kind: 'bars', mode: 'required', evidence: [ev('structural-1', 'bars', 'eq', 16)] })).toEqual({ verdict: 'achieved', status: 'satisfied', evidence: ['pass'] });
    expect(verdictOf({ kind: 'bars', mode: 'required', evidence: [ev('structural-1', 'bars', 'eq', 8)] })).toEqual({ verdict: 'failed', status: 'unsatisfied', evidence: ['fail'] });
    expect(verdictOf({ kind: 'bars', mode: 'required', evidence: [ev('structural-1', 'bars', 'eq', 16)] }, [])).toEqual({ verdict: 'partial', status: 'unknown', evidence: ['unknown'] });
  });

  it('meter (structural-1)', () => {
    expect(verdictOf({ kind: 'meter', mode: 'required', evidence: [ev('structural-1', 'timeSignature', 'eq', '4/4')] }).verdict).toBe('achieved');
    expect(verdictOf({ kind: 'meter', mode: 'required', evidence: [ev('structural-1', 'timeSignature', 'eq', '3/4')] }).verdict).toBe('failed');
    expect(verdictOf({ kind: 'meter', mode: 'required', evidence: [ev('structural-1', 'meter', 'eq', '4/4')] }).status).toBe('unknown'); // no such field
  });

  it('tempo: tempo-1 approx uses the thresholds tolerance incl. half/double-time; structural alone is unknown', () => {
    const both: OutcomeClause = {
      kind: 'tempo',
      mode: 'required',
      evidence: [ev('tempo-1', 'bpm', 'approx', 128), ev('structural-1', 'bpm', 'eq', 128)],
    };
    expect(verdictOf(both)).toEqual({ verdict: 'achieved', status: 'satisfied', evidence: ['pass', 'pass'] });
    const v = verifyOutcome({ spec: spec(both), measurements: ALL, thresholds: T });
    expect(v.clauses[0].evidence[0]).toMatchObject({
      measured: 64.2,
      expected: 128,
      tolerance: { abs: 1.5, multiples: [1, 2, 0.5] },
      thresholdRef: 'thresholds-v1:tolerances.tempo-1.bpm.abs',
      measurementStatus: 'ok',
    });
    expect(verdictOf({ kind: 'tempo', mode: 'required', evidence: [ev('tempo-1', 'bpm', 'approx', 140)] }).verdict).toBe('failed');
    // structural evidence alone cannot SATISFY a tempo clause…
    expect(verdictOf({ kind: 'tempo', mode: 'required', evidence: [ev('structural-1', 'bpm', 'eq', 128)] })).toMatchObject({ verdict: 'partial', status: 'unknown' });
    // …unless the clause says so; and it can always FAIL one.
    expect(verdictOf({ kind: 'tempo', mode: 'required', structural_only_ok: true, evidence: [ev('structural-1', 'bpm', 'eq', 128)] }).verdict).toBe('achieved');
    expect(verdictOf({ kind: 'tempo', mode: 'required', evidence: [ev('structural-1', 'bpm', 'eq', 100)] }).verdict).toBe('failed');
    // tempo-1 unsupported (no binary) + structural pass → unknown, never failed
    const noTool = [STRUCTURAL, m('tempo-1', null, { status: 'unsupported', reason: 'no binary' })];
    expect(verdictOf(both, noTool)).toEqual({ verdict: 'partial', status: 'unknown', evidence: ['unknown', 'pass'] });
    // approx on a field the thresholds file gives no tolerance for → unknown (never an invented number)
    const r = verifyOutcome({ spec: spec({ kind: 'tempo', mode: 'required', structural_only_ok: true, evidence: [ev('structural-1', 'bpm', 'approx', 128)] }), measurements: ALL, thresholds: T });
    expect(r.clauses[0].evidence[0]).toMatchObject({ status: 'unknown', reason: expect.stringContaining('no tolerance') });
  });

  it('key: key_eq is enharmonic; low confidence is unknown; midi-1 / structural-1 alone are structural', () => {
    expect(verdictOf({ kind: 'key', mode: 'required', evidence: [ev('key-1', 'key', 'key_eq', 'C minor')] }).verdict).toBe('achieved');
    expect(verdictOf({ kind: 'key', mode: 'required', evidence: [ev('key-1', 'key', 'key_eq', 'B# min')] }).verdict).toBe('achieved');
    expect(verdictOf({ kind: 'key', mode: 'required', evidence: [ev('key-1', 'key', 'key_eq', 'Eb major')] }).verdict).toBe('failed');
    const lowConfidence = [m('key-1', { key: { tonic: 'C', mode: 'minor' } }, { confidence: 0.3 })];
    // thresholds-v1 confidence.key-1.min = 0.4 is the default floor
    expect(verdictOf({ kind: 'key', mode: 'required', evidence: [ev('key-1', 'key', 'key_eq', 'C minor')] }, lowConfidence)).toMatchObject({ verdict: 'partial', evidence: ['unknown'] });
    // the clause's own min_confidence wins
    expect(verdictOf({ kind: 'key', mode: 'required', min_confidence: 0.2, evidence: [ev('key-1', 'key', 'key_eq', 'C minor')] }, lowConfidence).verdict).toBe('achieved');
    const midi = m('midi-1', { chordKey: { tonic: 'C', mode: 'aeolian' } });
    expect(verdictOf({ kind: 'key', mode: 'required', evidence: [ev('midi-1', 'chordKey', 'key_eq', 'C minor')] }, [midi])).toMatchObject({ verdict: 'partial', status: 'unknown', evidence: ['pass'] });
  });

  it('loudness (lufs-1)', () => {
    expect(verdictOf({ kind: 'loudness', mode: 'required', evidence: [ev('lufs-1', 'integratedLufs', 'approx', -14)] }).verdict).toBe('achieved');
    expect(verdictOf({ kind: 'loudness', mode: 'required', evidence: [ev('lufs-1', 'integratedLufs', 'approx', -9)] }).verdict).toBe('failed');
    expect(verdictOf({ kind: 'loudness', mode: 'required', evidence: [ev('lufs-1', 'integratedLufs', 'lte', -12)] }).verdict).toBe('achieved');
    const silent = [m('lufs-1', { integratedLufs: null }, { status: 'insufficient_signal' })];
    expect(verdictOf({ kind: 'loudness', mode: 'required', evidence: [ev('lufs-1', 'integratedLufs', 'lte', -12)] }, silent).verdict).toBe('partial');
  });

  it('no_clipping (lufs-1 pre-trim peak vs thresholds-v1 clipping.max_pre_trim_peak_db) — clipping can fire', () => {
    const clause: OutcomeClause = {
      kind: 'no_clipping',
      mode: 'required',
      evidence: [ev('lufs-1', 'preTrimPeakDb', 'lte', undefined, 'thresholds-v1:clipping.max_pre_trim_peak_db')],
    };
    expect(verdictOf(clause).verdict).toBe('achieved');
    const hot = [m('lufs-1', { integratedLufs: -8, preTrimPeakDb: 2.3 })];
    const v = verifyOutcome({ spec: spec(clause), measurements: hot, thresholds: T });
    expect(v.verdict).toBe('failed');
    expect(v.clauses[0].evidence[0]).toMatchObject({ measured: 2.3, expected: -0.1, thresholdRef: 'thresholds-v1:clipping.max_pre_trim_peak_db' });
    expect(verdictOf(clause, [m('lufs-1', null, { status: 'error', reason: 'binary missing' })]).verdict).toBe('partial');
  });

  it('no_silence (silence-1 peak vs thresholds-v1 silence.max_peak_db)', () => {
    const clause: OutcomeClause = { kind: 'no_silence', mode: 'required', evidence: [ev('silence-1', 'peakDb', 'gt', undefined, 'thresholds-v1:silence.max_peak_db')] };
    expect(verdictOf(clause).verdict).toBe('achieved');
    expect(verdictOf(clause, [m('silence-1', { peakDb: -100, integratedLufs: null })]).verdict).toBe('failed');
    expect(verdictOf(clause, []).verdict).toBe('partial');
  });

  it('role_present (structural-1 roles)', () => {
    expect(verdictOf({ kind: 'role_present', mode: 'required', evidence: [ev('structural-1', 'roles', 'contains', 'bass')] }).verdict).toBe('achieved');
    expect(verdictOf({ kind: 'role_present', mode: 'required', evidence: [ev('structural-1', 'roles', 'contains', 'vocals')] }).verdict).toBe('failed');
    expect(verdictOf({ kind: 'role_present', mode: 'forbidden', evidence: [ev('structural-1', 'roles', 'contains', 'vocals')] }).verdict).toBe('achieved');
    expect(verdictOf({ kind: 'role_present', mode: 'forbidden', evidence: [ev('structural-1', 'roles', 'contains', 'drums')] }).verdict).toBe('failed');
  });

  it('provenance (structural-1 tracks[] projections, matches over arrays)', () => {
    expect(verdictOf({ kind: 'provenance', mode: 'required', evidence: [ev('structural-1', 'tracks[].pluginId', 'contains', '@signalsandsorcery/drum-generator')] }).verdict).toBe('achieved');
    expect(verdictOf({ kind: 'provenance', mode: 'required', evidence: [ev('structural-1', 'tracks[].sampleOrigin', 'contains', 'import')] }).verdict).toBe('failed');
    expect(verdictOf({ kind: 'provenance', mode: 'required', evidence: [ev('structural-1', 'tracks[].presetName', 'matches', 'sax')] }).verdict).toBe('achieved');
    expect(verdictOf({ kind: 'provenance', mode: 'required', evidence: [ev('structural-1', 'tracks[].sampleTags', 'contains', 'sax')] }).verdict).toBe('achieved');
  });
});

describe('verdict rules', () => {
  it('unsupported kinds (genre, groove, taste, …) are unknown: never fail, cap at partial', () => {
    const v = verifyOutcome({
      spec: spec(
        { kind: 'bars', mode: 'required', evidence: [ev('structural-1', 'bars', 'eq', 16)] },
        { kind: 'genre', mode: 'required', evidence: [ev('structural-1', 'genre', 'eq', 'polka')] }
      ),
      measurements: ALL,
      thresholds: T,
    });
    expect(v.verdict).toBe('partial');
    expect(v.clauses[1]).toMatchObject({ status: 'unknown', reason: expect.stringContaining('not verifiable yet') });
    expect(v.clauses[1].evidence[0]).toMatchObject({ status: 'unknown', measurementStatus: 'unsupported' });
    expect(v.summary).toEqual({ satisfied: 1, unsatisfied: 0, unknown: 1, preferredMet: 0, preferredUnmet: 0 });
  });

  it('a failed clause fails the outcome even beside unknowns; unknown alone never fails', () => {
    const v = verifyOutcome({
      spec: spec(
        { kind: 'bars', mode: 'required', evidence: [ev('structural-1', 'bars', 'eq', 8)] },
        { kind: 'groove', mode: 'required', evidence: [ev('rf-1', 'swing', 'gt', 0.1)] }
      ),
      measurements: ALL,
      thresholds: T,
    });
    expect(v.verdict).toBe('failed');
    expect(v.reason).toContain('0:bars');
  });

  it('preferred clauses are reported and never move the verdict; only-preferred is partial', () => {
    const v = verifyOutcome({
      spec: spec(
        { kind: 'bars', mode: 'required', evidence: [ev('structural-1', 'bars', 'eq', 16)] },
        { id: 'loud', kind: 'loudness', mode: 'preferred', evidence: [ev('lufs-1', 'integratedLufs', 'gte', -6)] }
      ),
      measurements: ALL,
      thresholds: T,
    });
    expect(v.verdict).toBe('achieved');
    expect(v.summary).toMatchObject({ preferredUnmet: 1 });
    expect(v.clauses[1].label).toBe('loud');
    const only = verifyOutcome({ spec: spec({ kind: 'bars', mode: 'preferred', evidence: [ev('structural-1', 'bars', 'eq', 16)] }), measurements: ALL, thresholds: T });
    expect(only.verdict).toBe('partial');
  });

  it('evidence from a measurement that cannot speak to the kind is unknown', () => {
    const r = verifyOutcome({ spec: spec({ kind: 'bars', mode: 'required', evidence: [ev('lufs-1', 'integratedLufs', 'lte', 0)] }), measurements: ALL, thresholds: T });
    expect(r.clauses[0].evidence[0]).toMatchObject({ status: 'unknown', reason: 'lufs-1 is not evidence for a bars clause' });
  });

  it('an unresolvable ref is unknown with the reason', () => {
    const r = verifyOutcome({
      spec: spec({ kind: 'no_silence', mode: 'required', evidence: [ev('silence-1', 'peakDb', 'gt', undefined, 'thresholds-v1:silence.nope')] }),
      measurements: ALL,
      thresholds: T,
    });
    expect(r.clauses[0].evidence[0]).toMatchObject({ status: 'unknown', reason: expect.stringContaining('no such leaf') });
  });

  it('forbidden + structural-only: a structural detection fails it; a structural absence alone does not satisfy a tempo clause', () => {
    expect(verdictOf({ kind: 'tempo', mode: 'forbidden', evidence: [ev('structural-1', 'bpm', 'eq', 128)] }).verdict).toBe('failed');
    expect(verdictOf({ kind: 'tempo', mode: 'forbidden', evidence: [ev('structural-1', 'bpm', 'eq', 90)] })).toMatchObject({ verdict: 'partial', status: 'unknown' });
    expect(verdictOf({ kind: 'tempo', mode: 'forbidden', evidence: [ev('tempo-1', 'bpm', 'approx', 90)] }).verdict).toBe('achieved');
  });

  it('scopes: evidence comes only from the clause scope (scene / track)', () => {
    const bassStructural = m('structural-1', { roles: ['bass'] }, { trackId: 't-bass' });
    const sceneStructural = m('structural-1', { roles: ['drums'] });
    const clause: OutcomeClause = { kind: 'role_present', mode: 'required', evidence: [ev('structural-1', 'roles', 'contains', 'bass')] };
    const onTrack = verifyOutcome({ spec: spec(clause), measurements: [sceneStructural, bassStructural], thresholds: T, scopes: [{ sceneId: 's1', trackId: 't-bass' }] });
    expect(onTrack.verdict).toBe('achieved');
    const onScene = verifyOutcome({ spec: spec(clause), measurements: [sceneStructural, bassStructural], thresholds: T, scopes: [{ sceneId: 's1', trackId: null }] });
    expect(onScene.verdict).toBe('failed');
    const otherScene = verifyOutcome({ spec: spec(clause), measurements: [sceneStructural], thresholds: T, scopes: [{ sceneId: 's2', trackId: null }] });
    expect(otherScene.verdict).toBe('partial');
  });

  it('prefers an ok measurement over a failed one of the same id, then the newest', () => {
    const failed = m('tempo-1', null, { status: 'error', at: '2026-10-25T12:00:00.000Z' });
    const older = m('tempo-1', { bpm: 128 }, { at: '2026-10-25T09:00:00.000Z' });
    const newer = m('tempo-1', { bpm: 140 }, { at: '2026-10-25T11:00:00.000Z' });
    expect(verdictOf({ kind: 'tempo', mode: 'required', evidence: [ev('tempo-1', 'bpm', 'approx', 140)] }, [failed, older, newer]).verdict).toBe('achieved');
  });

  it('reports the thresholds version it judged against', () => {
    expect(verifyOutcome({ spec: spec({ kind: 'bars', mode: 'required', evidence: [ev('structural-1', 'bars', 'eq', 16)] }), measurements: ALL, thresholds: T }).thresholdsVersion).toBe('thresholds-v1');
  });
});

describe('ops', () => {
  const values = { n: 5, s: 'Deep House', a: ['x', 'Y'], k: 'F# minor', z: null, o: { p: 1 } };
  const M = [m('structural-1', values)];
  const run = (e: OutcomeEvidence): string => verdictOf({ kind: 'bars', mode: 'required', evidence: [e] }, M).evidence[0];

  it.each([
    [ev('structural-1', 'n', 'eq', 5), 'pass'],
    [ev('structural-1', 's', 'eq', 'deep house'), 'pass'],
    [ev('structural-1', 'n', 'ne', 4), 'pass'],
    [ev('structural-1', 'n', 'lt', 5), 'fail'],
    [ev('structural-1', 'n', 'lte', 5), 'pass'],
    [ev('structural-1', 'n', 'gt', 4), 'pass'],
    [ev('structural-1', 'n', 'gte', 6), 'fail'],
    [ev('structural-1', 's', 'gt', 1), 'unknown'],
    [ev('structural-1', 'n', 'in', [1, 5]), 'pass'],
    [ev('structural-1', 'n', 'not_in', [1, 5]), 'fail'],
    [ev('structural-1', 'a', 'in', ['x']), 'unknown'],
    [ev('structural-1', 'n', 'in', 5), 'unknown'],
    [ev('structural-1', 'a', 'contains', 'y'), 'pass'],
    [ev('structural-1', 'a', 'not_contains', 'q'), 'pass'],
    [ev('structural-1', 's', 'contains', 'house'), 'pass'],
    [ev('structural-1', 'n', 'contains', 5), 'unknown'],
    [ev('structural-1', 's', 'matches', '^deep'), 'pass'],
    [ev('structural-1', 's', 'matches', '('), 'unknown'],
    [ev('structural-1', 'k', 'key_eq', { tonic: 'Gb', mode: 'min' }), 'pass'],
    [ev('structural-1', 'k', 'key_eq', 'H minor'), 'unknown'],
    [ev('structural-1', 'a', 'exists'), 'pass'],
    [ev('structural-1', 'z', 'exists'), 'fail'],
    [ev('structural-1', 'z', 'eq', null), 'pass'],
    [ev('structural-1', 'z', 'lt', 1), 'unknown'],
    [ev('structural-1', 'o', 'eq', { p: 1 }), 'pass'],
    [ev('structural-1', 'o.p', 'eq', 1), 'pass'],
    [ev('structural-1', 'missing', 'eq', 1), 'unknown'],
  ] as Array<[OutcomeEvidence, string]>)('%j → %s', (e, expected) => {
    expect(run(e)).toBe(expected);
  });
});

describe('combineEvidence (satisfy)', () => {
  it.each([
    [['pass', 'pass'], 'all', undefined, 'pass'],
    [['pass', 'unknown'], 'all', undefined, 'unknown'],
    [['pass', 'unknown', 'fail'], 'all', undefined, 'fail'],
    [['fail', 'unknown'], 'any', undefined, 'unknown'],
    [['fail', 'fail'], 'any', undefined, 'fail'],
    [['fail', 'pass'], 'any', undefined, 'pass'],
    [['pass', 'unknown', 'fail'], 'k_of_n', 2, 'unknown'],
    [['pass', 'pass', 'fail'], 'k_of_n', 2, 'pass'],
    [['pass', 'fail', 'fail'], 'k_of_n', 2, 'fail'],
  ] as Array<[Array<'pass' | 'fail' | 'unknown'>, 'all' | 'any' | 'k_of_n', number | undefined, string]>)('%j %s k=%s → %s', (statuses, satisfy, k, expected) => {
    expect(combineEvidence(statuses, satisfy, k)).toBe(expected);
  });
});

describe('readField', () => {
  it('dotted paths and [] projections (flattened)', () => {
    const v: MeasurementValues = { a: { b: 2 }, list: [{ c: 1, t: ['x', 'y'] }, { c: 3, t: ['z'] }, { d: 9 }] };
    expect(readField(v, 'a.b')).toEqual({ found: true, value: 2 });
    expect(readField(v, 'list[].c')).toEqual({ found: true, value: [1, 3] });
    expect(readField(v, 'list[].t')).toEqual({ found: true, value: ['x', 'y', 'z'] });
    expect(readField(v, 'a.x')).toEqual({ found: false, value: null });
    expect(readField(v, 'a[].b')).toEqual({ found: false, value: null });
  });
});
