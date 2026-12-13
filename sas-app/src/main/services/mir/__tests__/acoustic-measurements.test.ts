/**
 * S-389 — lufs-1 / silence-1 / tempo-1 / key-1 of an honest render and rf-1 of a track's honest
 * stem. The sas-audio-tool wrappers are mocked at their module seam (audio-feature-service), as the
 * existing analysis tests do; no native binary is needed. Real in-memory SQLite for the cache.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type Database from 'better-sqlite3';

const mockLoudness = jest.fn<(p: string) => Promise<unknown>>();
const mockTempo = jest.fn<(p: string) => Promise<unknown>>();
const mockKey = jest.fn<(p: string) => Promise<unknown>>();
const mockRhythm = jest.fn<(p: string, g: unknown) => Promise<unknown>>();
jest.mock('../../audio-feature-service', () => ({
  measureLoudnessDetailed: (p: string) => mockLoudness(p),
  extractAudioFeatures: (p: string) => mockTempo(p),
  detectKey: (p: string) => mockKey(p),
  analyzeRhythm: (p: string, g: unknown) => mockRhythm(p, g),
}));

import { measureHonestRender, measureTrackRhythm, RENDER_MEASUREMENT_IDS } from '../acoustic-measurements';
import type { HonestRenderSuccess } from '../eval-render';
import { loadThresholdsFile } from '../thresholds';
import { ARRANGER_STEM_RECIPE } from '../../arranger/arranger-stem-recipe';
import { RHYTHM_FEATURE_KEYS } from '@signalsandsorcery/arranger-contract';
import { createMirTestDb, seedProject } from './mir-test-db';

const THRESHOLDS = loadThresholdsFile();
let dir: string;
let wav: string;
let db: Database.Database;

function render(over: Partial<HonestRenderSuccess> = {}): HonestRenderSuccess {
  return {
    ok: true,
    recipe: 'eval/mix-honest-v1',
    outputPath: wav,
    preTrimPeakDb: 2.2,
    appliedTrimDb: -2.5,
    durationSeconds: 15.48,
    warnings: [],
    options: {},
    ...over,
  };
}

function ctx(over: Record<string, unknown> = {}): Parameters<typeof measureHonestRender>[1] {
  return {
    projectId: 'p1',
    sceneId: 's1',
    trackId: null,
    contentHash: 'ch-1',
    grid: { bpm: 124, bars: 8, timeSignature: '4/4' },
    ids: RENDER_MEASUREMENT_IDS,
    thresholds: THRESHOLDS,
    db,
    ...over,
  } as Parameters<typeof measureHonestRender>[1];
}

beforeEach(() => {
  jest.clearAllMocks();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's389-acoustic-'));
  wav = path.join(dir, 'render.wav');
  fs.writeFileSync(wav, Buffer.from('RIFF-fake-honest-render'));
  db = createMirTestDb();
  seedProject(db, 'p1', 124);
  seedProject(db, 'p2', 124);
  mockLoudness.mockResolvedValue({ success: true, measurement: { lufs: -16.5, peakDb: -0.3, truePeakDbtp: -0.1, lra: 4.2 } });
  mockTempo.mockResolvedValue({ success: true, features: { bpm: 62.1, durationSeconds: 15.48, sampleRate: 48000, channels: 2 } });
  mockKey.mockResolvedValue({ success: true, estimate: { key: 'C', mode: 'minor', keyLabel: 'C minor', confidence: 0.81 } });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('measureHonestRender', () => {
  it('un-trims every level read from the file by the engine-reported trim; the engine peak is the clipping reading', async () => {
    const out = await measureHonestRender(render(), ctx());
    expect(out.map((m) => [m.id, m.status])).toEqual([
      ['lufs-1', 'ok'],
      ['silence-1', 'ok'],
      ['tempo-1', 'ok'],
      ['key-1', 'ok'],
    ]);
    const [lufs, silence, tempo, key] = out;
    expect(lufs.values).toEqual({
      integratedLufs: -14,
      samplePeakDb: 2.2,
      truePeakDbtp: 2.4,
      lra: 4.2,
      preTrimPeakDb: 2.2,
      appliedTrimDb: -2.5,
    });
    expect(lufs.subject).toMatchObject({ kind: 'render', recipe: 'eval/mix-honest-v1', contentHash: 'ch-1', sceneId: 's1', trackId: null });
    expect(lufs.subject.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(lufs.params).toEqual({ recipe: 'eval/mix-honest-v1', subcommand: 'loudness', appliedTrimDb: -2.5 });
    expect(silence).toMatchObject({ producedBy: { tool: 'sas-audio-engine' }, values: { peakDb: 2.2, integratedLufs: -14, durationSeconds: 15.48 } });
    expect(tempo.values).toEqual({ bpm: 62.1, durationSeconds: 15.48 });
    expect(key).toMatchObject({ values: { key: { tonic: 'C', mode: 'minor' }, label: 'C minor', correlation: 0.81 }, confidence: 0.81 });
    expect(mockLoudness).toHaveBeenCalledTimes(1); // lufs-1 and silence-1 share one loudness pass
    expect(mockLoudness).toHaveBeenCalledWith(wav);
  });

  it('a silent render: tempo/key are insufficient_signal without running; LUFS below the gate → insufficient_signal', async () => {
    mockLoudness.mockResolvedValue({ success: true, measurement: { lufs: null, peakDb: null, truePeakDbtp: null, lra: null } });
    const out = await measureHonestRender(render({ preTrimPeakDb: -100, appliedTrimDb: 0 }), ctx());
    expect(out.map((m) => [m.id, m.status])).toEqual([
      ['lufs-1', 'insufficient_signal'],
      ['silence-1', 'ok'],
      ['tempo-1', 'insufficient_signal'],
      ['key-1', 'insufficient_signal'],
    ]);
    expect(out[1].values).toMatchObject({ peakDb: -100, integratedLufs: null });
    expect(mockTempo).not.toHaveBeenCalled();
    expect(mockKey).not.toHaveBeenCalled();
  });

  it('a failed analysis is an error measurement; silence-1 still reads the engine peak', async () => {
    mockLoudness.mockResolvedValue({ success: false, error: 'Audio processor binary not found.' });
    mockTempo.mockResolvedValue({ success: false, error: 'analyze exited with code 1' });
    const out = await measureHonestRender(render(), ctx({ ids: ['lufs-1', 'silence-1', 'tempo-1'] }));
    expect(out[0]).toMatchObject({ id: 'lufs-1', status: 'error', reason: 'Audio processor binary not found.' });
    expect(out[1]).toMatchObject({ id: 'silence-1', status: 'ok', values: { peakDb: 2.2, integratedLufs: null } });
    expect(out[2]).toMatchObject({ id: 'tempo-1', status: 'error' });
  });

  it('key-1 confidence is the template correlation clamped to [0, 1]', async () => {
    mockKey.mockResolvedValue({ success: true, estimate: { key: 'F#', mode: 'major', keyLabel: 'F# major', confidence: -0.2 } });
    const [key] = await measureHonestRender(render(), ctx({ ids: ['key-1'] }));
    expect(key).toMatchObject({ confidence: 0, values: { correlation: -0.2 } });
  });

  it('caches by the file bytes: the same render is never analysed twice; errors are not cached; other projects never hit', async () => {
    await measureHonestRender(render(), ctx());
    expect(mockTempo).toHaveBeenCalledTimes(1);
    const again = await measureHonestRender(render(), ctx());
    expect(mockTempo).toHaveBeenCalledTimes(1);
    expect(mockLoudness).toHaveBeenCalledTimes(1);
    expect(again.map((m) => m.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
    await measureHonestRender(render(), ctx({ projectId: 'p2' }));
    expect(mockTempo).toHaveBeenCalledTimes(2);

    mockKey.mockResolvedValue({ success: false, error: 'boom' });
    fs.writeFileSync(wav, Buffer.from('another render'));
    await measureHonestRender(render(), ctx({ ids: ['key-1'] }));
    mockKey.mockResolvedValue({ success: true, estimate: { key: 'D', mode: 'minor', keyLabel: 'D minor', confidence: 0.7 } });
    const [retried] = await measureHonestRender(render(), ctx({ ids: ['key-1'] }));
    expect(retried.status).toBe('ok');
  });

  it('an unreadable render file → every id is an error (never a throw)', async () => {
    const out = await measureHonestRender(render({ outputPath: path.join(dir, 'gone.wav') }), ctx({ ids: ['lufs-1', 'tempo-1'] }));
    expect(out.map((m) => m.status)).toEqual(['error', 'error']);
  });

  it('only the requested ids', async () => {
    const out = await measureHonestRender(render(), ctx({ ids: ['tempo-1', 'structural-1'] }));
    expect(out.map((m) => m.id)).toEqual(['tempo-1']);
    expect(mockLoudness).not.toHaveBeenCalled();
  });
});

describe('measureTrackRhythm (rf-1 of eval/stems-honest-v1)', () => {
  const FULL: Record<string, unknown> = { v: 'rf-1', ...Object.fromEntries(RHYTHM_FEATURE_KEYS.map((k, i) => [k, i / 10])) };

  function seedStem(over: Record<string, unknown> = {}): void {
    const row = {
      id: 'stem-1',
      project_id: 'p1',
      scene_id: 's1',
      track_id: 't-drums',
      content_hash: 'c1',
      file_path: wav,
      bars: 8,
      bpm: 124,
      is_stale: 0,
      render_recipe: ARRANGER_STEM_RECIPE,
      time_signature: '4/4',
      file_sha256: null,
      rhythm_json: null,
      rhythm_v: null,
      ...over,
    };
    db.prepare(
      `INSERT INTO layer_stems (id, project_id, scene_id, track_id, content_hash, file_path, bars, bpm, is_stale, render_recipe,
                                time_signature, file_sha256, rhythm_json, rhythm_v)
       VALUES (@id, @project_id, @scene_id, @track_id, @content_hash, @file_path, @bars, @bpm, @is_stale, @render_recipe,
               @time_signature, @file_sha256, @rhythm_json, @rhythm_v)`
    ).run(row);
  }

  it('no fresh honest stem → unsupported (M0 renders no stems of its own)', async () => {
    seedStem({ is_stale: 1 });
    seedStem({ id: 'stem-2', render_recipe: 'export/normalized' });
    seedStem({ id: 'stem-3', project_id: 'p2' });
    const m = await measureTrackRhythm({ db, projectId: 'p1', sceneId: 's1', trackId: 't-drums' });
    expect(m).toMatchObject({ id: 'rf-1', status: 'unsupported', subject: { kind: 'stem', recipe: 'eval/stems-honest-v1' } });
    expect(mockRhythm).not.toHaveBeenCalled();
  });

  it('runs sas-audio-tool rhythm on the stem with its known grid', async () => {
    seedStem();
    const full = FULL;
    mockRhythm.mockResolvedValue({ success: true, features: full });
    const m = await measureTrackRhythm({ db, projectId: 'p1', sceneId: 's1', trackId: 't-drums' });
    expect(mockRhythm).toHaveBeenCalledWith(wav, { bpm: 124, qnPerBar: 4, bars: 8 });
    expect(m).toMatchObject({ status: 'ok', values: full, params: { subcommand: 'rhythm', bpm: 124, bars: 8, qnPerBar: 4 } });
    expect(m.subject).toMatchObject({ kind: 'stem', contentHash: 'c1', grid: { bpm: 124, bars: 8, timeSignature: '4/4' }, trackId: 't-drums' });
  });

  it('reuses the rf-1 the arranger push cached on the stem row (trusted sha) without re-running', async () => {
    seedStem({ file_sha256: 'f'.repeat(64), rhythm_json: JSON.stringify(FULL), rhythm_v: 'rf-1' });
    const m = await measureTrackRhythm({ db, projectId: 'p1', sceneId: 's1', trackId: 't-drums' });
    expect(m).toMatchObject({ status: 'ok', values: FULL, subject: { sha256: 'f'.repeat(64) } });
    expect(mockRhythm).not.toHaveBeenCalled();
  });

  it('a binary without the rhythm subcommand → unsupported; a meter with fractional quarter notes → unsupported', async () => {
    seedStem();
    mockRhythm.mockResolvedValue({ success: false, unsupported: true, error: 'sas-audio-tool has no rhythm subcommand' });
    expect(await measureTrackRhythm({ db, projectId: 'p1', sceneId: 's1', trackId: 't-drums' })).toMatchObject({ status: 'unsupported' });
    db.prepare(`UPDATE layer_stems SET time_signature = '7/8'`).run();
    expect(await measureTrackRhythm({ db, projectId: 'p1', sceneId: 's1', trackId: 't-drums' })).toMatchObject({
      status: 'unsupported',
      reason: expect.stringContaining('7/8'),
    });
  });
});
