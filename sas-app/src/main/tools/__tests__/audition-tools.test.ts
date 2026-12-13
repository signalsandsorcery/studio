/**
 * sas_audition — verify-leg tool (Phase 3a).
 *
 * Service boundaries (render, analysis, engine, binding) are mocked; the
 * verdict math (enharmonic key compare, half/double-time BPM, clipping) is
 * tested through the pure `_internals` plus the full handler.
 */

const mockGetOrRender = jest.fn();
jest.mock('../../services/audio-preview-service', () => ({
  getOrRender: (...args: unknown[]) => mockGetOrRender(...args),
}));

const mockExtractFeatures = jest.fn();
const mockDetectKey = jest.fn();
const mockMeasureLoudness = jest.fn();
jest.mock('../../services/audio-feature-service', () => ({
  extractAudioFeatures: (...args: unknown[]) => mockExtractFeatures(...args),
  detectKey: (...args: unknown[]) => mockDetectKey(...args),
  measureLoudness: (...args: unknown[]) => mockMeasureLoudness(...args),
}));

const mockTransportGetBPM = jest.fn();
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => ({
    transportGetBPM: mockTransportGetBPM,
  })),
}));

const mockGetSceneMusicalContext = jest.fn();
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
  },
}));

const mockFindSceneBySelector = jest.fn();
jest.mock('../lib/prerequisites', () => ({
  requireProjectAsync: jest.fn(async () => ({ ok: true })),
  requireActiveScene: jest.fn(() => ({ ok: true, sceneId: 'scene-1' })),
  findSceneBySelector: (...args: unknown[]) => mockFindSceneBySelector(...args),
}));

import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { sas_audition, _internals } from '../audition-tools';

// A host-native absolute path, so the file:// round-trip matches on every OS
// (a literal 'file:///tmp/render.wav' converts to '\tmp\render.wav' on win32).
const RENDER_WAV = path.join(os.tmpdir(), 'render.wav');

function happyPathMocks(): void {
  mockGetOrRender.mockResolvedValue({
    ok: true,
    preview: {
      url: pathToFileURL(RENDER_WAV).href,
      contentHash: 'hash-1',
      durationSeconds: 8,
      sampleRate: 44100,
      summary: '8s render',
      cacheHit: true,
    },
  });
  mockExtractFeatures.mockResolvedValue({
    success: true,
    features: { bpm: 124, durationSeconds: 8 },
  });
  mockDetectKey.mockResolvedValue({
    success: true,
    estimate: { key: 'C#', mode: 'minor', keyLabel: 'C# minor', confidence: 0.8 },
  });
  mockMeasureLoudness.mockResolvedValue({
    success: true,
    measurement: { lufs: -14.2, peakDb: -1.2, peakLinear: 0.87 },
  });
  mockTransportGetBPM.mockResolvedValue({ ok: true, data: 124 });
  mockGetSceneMusicalContext.mockResolvedValue({
    key: 'Db',
    mode: 'min',
    genre: 'house',
    chords: null,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  happyPathMocks();
});

describe('verdict helpers', () => {
  const { compareKeys, computeBpmVerdict } = _internals;

  it('compareKeys is enharmonic-aware (C# minor === Db min)', () => {
    expect(compareKeys('C#', 'minor', 'Db', 'min')).toBe(true);
    expect(compareKeys('A', 'major', 'A', 'maj')).toBe(true);
    expect(compareKeys('A', 'minor', 'A', 'major')).toBe(false);
    expect(compareKeys('A', 'minor', 'B', 'minor')).toBe(false);
  });

  it('compareKeys returns null when either side is unknown', () => {
    expect(compareKeys(null, null, 'A', 'minor')).toBeNull();
    expect(compareKeys('A', 'minor', null, null)).toBeNull();
    expect(compareKeys('H', 'minor', 'A', 'minor')).toBeNull(); // unparseable
  });

  it('same tonic with unknown mode counts as a match', () => {
    expect(compareKeys('A', null, 'A', 'minor')).toBe(true);
  });

  it('computeBpmVerdict matches within tolerance', () => {
    expect(computeBpmVerdict(124, 124)).toEqual({ bpmDelta: 0, bpmMatches: true });
    expect(computeBpmVerdict(125, 124)).toEqual({ bpmDelta: 1, bpmMatches: true });
    const off = computeBpmVerdict(130, 124);
    expect(off.bpmMatches).toBe(false);
    expect(off.bpmDelta).toBe(6);
  });

  it('computeBpmVerdict accepts half/double-time detection', () => {
    const half = computeBpmVerdict(62, 124);
    expect(half.bpmMatches).toBe(true);
    expect(half.matchedMultiple).toBe(2);
    const double = computeBpmVerdict(248, 124);
    expect(double.bpmMatches).toBe(true);
    expect(double.matchedMultiple).toBe(0.5);
  });

  it('computeBpmVerdict returns nulls when either side is unknown', () => {
    expect(computeBpmVerdict(null, 124)).toEqual({ bpmDelta: null, bpmMatches: null });
    expect(computeBpmVerdict(124, null)).toEqual({ bpmDelta: null, bpmMatches: null });
  });
});

describe('sas_audition handler', () => {

  it('loudness analysis drives the clipping verdict', async () => {
    mockMeasureLoudness.mockResolvedValue({
      success: true,
      measurement: { lufs: -3, peakDb: 0.2, peakLinear: 1.02 },
    });
    const result = await sas_audition.handler({ analyses: ['bpm', 'loudness'] });
    const verdict = (result.changes as Record<string, unknown>).verdict as Record<string, unknown>;
    expect(verdict.clipping).toBe(true);
    expect(result.message).toContain('clipping');
  });

  it('a silent render reads silent: no clipping, levels null in JSON, never 0 LUFS (S-389 follow-up)', async () => {
    mockMeasureLoudness.mockResolvedValue({
      success: true,
      measurement: { lufs: Number.NEGATIVE_INFINITY, peakDb: Number.NEGATIVE_INFINITY, peakLinear: 0 },
    });
    const result = await sas_audition.handler({ analyses: ['bpm', 'loudness'] });
    const changes = JSON.parse(JSON.stringify(result.changes)) as { measured: Record<string, unknown>; verdict: Record<string, unknown> };
    expect(changes.measured).toMatchObject({ silent: true, lufs: null, peakDb: null });
    expect(changes.verdict.clipping).toBe(false);
  });

  it('render failure returns structured remediation (engine_unreachable retryable)', async () => {
    mockGetOrRender.mockResolvedValue({
      ok: false,
      error: 'engine not running',
      code: 'engine_unreachable',
    });
    const result = await sas_audition.handler({});
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('engine_unreachable');
    expect(result.remediation?.retryable).toBe(true);
  });

  it('analysis failures degrade gracefully (success with analysesFailed + null verdicts)', async () => {
    mockExtractFeatures.mockResolvedValue({ success: false, error: 'binary missing' });
    mockDetectKey.mockResolvedValue({ success: false, error: 'binary missing' });
    const result = await sas_audition.handler({});
    expect(result.success).toBe(true);
    const changes = result.changes as Record<string, unknown>;
    expect(changes.analysesFailed).toEqual([
      { analysis: 'bpm', reason: 'binary missing' },
      { analysis: 'key', reason: 'binary missing' },
    ]);
    const verdict = changes.verdict as Record<string, unknown>;
    expect(verdict.bpmMatches).toBeNull();
    expect(verdict.keyMatches).toBeNull();
  });

  it('missing contract reads as null verdicts, not mismatches', async () => {
    mockGetSceneMusicalContext.mockResolvedValue({
      key: null,
      mode: null,
      genre: null,
      chords: null,
    });
    mockTransportGetBPM.mockResolvedValue({ ok: false });
    const result = await sas_audition.handler({});
    expect(result.success).toBe(true);
    const verdict = (result.changes as Record<string, unknown>).verdict as Record<string, unknown>;
    expect(verdict.bpmMatches).toBeNull();
    expect(verdict.keyMatches).toBeNull();
    expect(result.message).toContain('Audition OK');
  });

  it('trackId audition bounces the track, not the scene', async () => {
    await sas_audition.handler({ trackId: 't-9' });
    expect(mockGetOrRender).toHaveBeenCalledWith({
      sceneId: undefined,
      trackId: 't-9',
      refresh: undefined,
    });
  });

  // S-346: an explicit scene selector resolves to one of this project's
  // scenes before anything renders (a deck clone's id rendered the clone).
  it('a scene selector that resolves to no project scene returns the selector envelope — nothing renders', async () => {
    const notFound = { success: false, action: 'sas_audition', message: "Scene not found: 'perf_x'", error: 'Scene not found' };
    mockFindSceneBySelector.mockResolvedValueOnce({ ok: false, errorResult: notFound });
    const result = await sas_audition.handler({ sceneId: 'perf_x' });
    expect(mockFindSceneBySelector).toHaveBeenCalledWith('perf_x', 'sas_audition');
    expect(result).toBe(notFound);
    expect(mockGetOrRender).not.toHaveBeenCalled();
  });

  it('a resolved scene selector auditions the scene by its DB id', async () => {
    mockFindSceneBySelector.mockResolvedValueOnce({
      ok: true,
      sceneId: '1035',
      sceneName: 'db-chorus',
      displayName: 'Chorus',
      dbSceneId: 'db-chorus',
    });
    await sas_audition.handler({ sceneId: 'Chorus' });
    expect(mockGetOrRender).toHaveBeenCalledWith({ sceneId: 'db-chorus', trackId: undefined, refresh: undefined });
  });
});
