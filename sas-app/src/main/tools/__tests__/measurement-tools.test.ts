/**
 * S-389 — sas_measure and sas_verify_outcome through ToolRegistry.execute: the engine is mocked
 * (scene/track lists for the real selector gates, and scene.renderOnly for the honest render — the
 * test asserts the EXACT render options it receives), sas-audio-tool analyses are mocked at the
 * audio-feature-service seam, the DB is real in-memory SQLite with migration 097 and seed rows, the
 * thresholds are the shipped resources/mir/thresholds-v1.json.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type Database from 'better-sqlite3';

const mockSceneRenderOnly = jest.fn<(sceneId: string, options?: Record<string, unknown>) => Promise<unknown>>();
const mockEngine = {
  getSceneList: jest.fn(async () => ({ ok: true, data: [{ id: '1001', name: 'scene-chorus', trackIds: ['2001', '2002'] }] })),
  getTrackList: jest.fn(async () => ({
    ok: true,
    data: [
      { id: '2001', name: 'Bass', muted: false, solo: false },
      { id: '2002', name: 'Drums', muted: false, solo: false },
    ],
  })),
  sceneRenderOnly: (sceneId: string, options?: Record<string, unknown>) => mockSceneRenderOnly(sceneId, options),
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => mockEngine),
}));

const mockGetCurrentProject = jest.fn<() => unknown>();
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

let testDb: Database.Database;

const mockLoudness = jest.fn<(p: string) => Promise<unknown>>();
const mockTempo = jest.fn<(p: string) => Promise<unknown>>();
const mockKey = jest.fn<(p: string) => Promise<unknown>>();
jest.mock('../../services/audio-feature-service', () => ({
  measureLoudnessDetailed: (p: string) => mockLoudness(p),
  extractAudioFeatures: (p: string) => mockTempo(p),
  detectKey: (p: string) => mockKey(p),
  analyzeRhythm: jest.fn(async () => ({ success: false, error: 'not in this test' })),
}));
jest.mock('../../services/engine-sample-rate', () => ({
  getEngineSampleRate: jest.fn(async () => 48000),
  getCachedEngineSampleRate: jest.fn(() => 48000),
}));
jest.mock('../../services/content-hash-service', () => ({
  computeSceneContentHash: jest.fn(async () => ({ success: true, hash: 'ch-now' })),
}));
const mockAltTrackRenderOptions = jest.fn(async (): Promise<Record<string, unknown>> => ({}));
jest.mock('../../services/alt-track-render-filter', () => ({
  altTrackRenderOptions: () => mockAltTrackRenderOptions(),
}));

import { ToolRegistry } from '../../services/tool-registry';
import { measurementTools, sas_measure, sas_verify_outcome } from '../measurement-tools';
import { setGoalOutcomeResolver } from '../../services/mir/goal-outcome-seam';
import { _resetThresholdsCacheForTesting } from '../../services/mir/thresholds';
import { createMirTestDb, seedProject, seedScene, seedTrack } from '../../services/mir/__tests__/mir-test-db';

const PROJECT = { id: 'p1', name: 'Song', activeSceneId: 'scene-chorus', tempo: 128 };
let dir: string;
let wav: string;
let registry: ToolRegistry;

function renderReply(peakDb: number, appliedTrimDb: number): unknown {
  return {
    ok: true,
    data: { success: true, outputPath: wav, durationSeconds: 30, fileSizeBytes: 1, peakDb, appliedTrimDb, missingSourceFiles: [] },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  _resetThresholdsCacheForTesting();
  setGoalOutcomeResolver(null);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's389-tools-'));
  wav = path.join(dir, 'honest.wav');
  fs.writeFileSync(wav, Buffer.from('fake honest render bytes'));
  testDb = createMirTestDb();
  seedProject(testDb, 'p1', 128);
  seedProject(testDb, 'p2', 90);
  seedScene(testDb, { projectId: 'p1', sceneId: 'scene-chorus', name: 'Chorus', bars: 16, key: { tonic: 'C', mode: 'minor' } });
  seedTrack(testDb, { projectId: 'p1', sceneId: 'scene-chorus', id: 't-bass', name: 'Bass', role: 'bass', engineTrackId: '2001', pluginId: '@signalsandsorcery/bass-generator' });
  seedTrack(testDb, { projectId: 'p1', sceneId: 'scene-chorus', id: 't-drums', name: 'Drums', role: 'drums', engineTrackId: '2002' });
  // Another project reusing an engine id: never resolves for p1.
  seedTrack(testDb, { projectId: 'p2', sceneId: 'scene-chorus', id: 't-foreign', name: 'Bass', role: 'vocals', engineTrackId: '2009' });
  mockGetCurrentProject.mockReturnValue(PROJECT);
  mockSceneRenderOnly.mockResolvedValue(renderReply(-1.5, 0));
  mockLoudness.mockResolvedValue({ success: true, measurement: { lufs: -13.8, peakDb: -1.5, truePeakDbtp: -1.2, lra: 3 } });
  mockTempo.mockResolvedValue({ success: true, features: { bpm: 127.6, durationSeconds: 30, sampleRate: 48000, channels: 2 } });
  mockKey.mockResolvedValue({ success: true, estimate: { key: 'C', mode: 'minor', keyLabel: 'C minor', confidence: 0.77 } });
  registry = ToolRegistry.getInstance();
  registry.clear();
  registry.registerAll(measurementTools, { scope: 'project' });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the definitions', () => {
  it('two project-scoped, non-deferred, not read-only (they render + persist), not irreversible; sas measure / sas verify-outcome', () => {
    expect(measurementTools.map((t) => t.name)).toEqual(['sas_measure', 'sas_verify_outcome']);
    for (const tool of measurementTools) {
      expect(tool).toMatchObject({ scope: 'project' });
      expect(tool.readOnly).toBeUndefined();
      expect(tool.irreversible).toBeUndefined();
      expect(tool.deferLoading).toBeUndefined();
    }
    expect(sas_measure.cli?.command).toBe('measure');
    expect(sas_verify_outcome.cli?.command).toBe('verify-outcome');
    const listed = registry.listTools().map((t) => t.name);
    expect(listed).toEqual(expect.arrayContaining(['sas_measure', 'sas_verify_outcome']));
  });
});

describe('sas_measure', () => {

  // A core project takes core/core-render-handlers (core-render-handlers.s643.test.ts); the verdict logic is
  // outcome-verifier.test.ts's. The legacy route's scope and facts were the retired music DB's (D-672).
  it('the legacy route (no core project): a resolved scope answers the retired music DB refusal, nothing renders', async () => {
    const r = await registry.execute('sas_measure', {}, { provenance: 'agent' });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).toContain('music database is not used');
    expect(mockSceneRenderOnly).not.toHaveBeenCalled();
  });

  it('refuses unknown ids, an unknown track, and no project', async () => {
    expect(await registry.execute('sas_measure', { ids: ['bpm-9'] }, { provenance: 'agent' })).toMatchObject({
      success: false,
      remediation: { category: 'validation_failed' },
    });
    const noTrack = await registry.execute('sas_measure', { trackId: 'Theremin' }, { provenance: 'agent' });
    expect(noTrack.success).toBe(false);
    mockGetCurrentProject.mockReturnValue(null);
    expect(await registry.execute('sas_measure', {}, { provenance: 'agent' })).toMatchObject({ success: false, remediation: { category: 'no_project_bound' } });
  });
});

describe('sas_verify_outcome', () => {
  const OUTCOME = {
    version: 'outcome-1',
    sentence: 'a 16-bar loop at 128 in C minor that does not clip',
    clauses: [
      { kind: 'bars', mode: 'required', evidence: [{ id: 'structural-1', field: 'bars', op: 'eq', value: 16 }] },
      { kind: 'tempo', mode: 'required', evidence: [{ id: 'tempo-1', field: 'bpm', op: 'approx', value: 128 }] },
      { kind: 'key', mode: 'required', evidence: [{ id: 'key-1', field: 'key', op: 'key_eq', value: 'C minor' }] },
      { kind: 'no_clipping', mode: 'required', evidence: [{ id: 'lufs-1', field: 'preTrimPeakDb', op: 'lte', ref: 'thresholds-v1:clipping.max_pre_trim_peak_db' }] },
      { kind: 'role_present', mode: 'required', evidence: [{ id: 'structural-1', field: 'roles', op: 'contains', value: 'bass' }] },
    ],
  };

  it('refuses an invalid spec with every error, and both / neither of outcome and goalId', async () => {
    const bad = await registry.execute('sas_verify_outcome', { outcome: { version: 'outcome-1', clauses: [{ kind: 'vibe' }] } }, { provenance: 'agent' });
    expect(bad).toMatchObject({ success: false, remediation: { category: 'validation_failed' } });
    expect((bad.changes as { errors: string[] }).errors.length).toBeGreaterThan(1);
    expect((await registry.execute('sas_verify_outcome', {}, { provenance: 'agent' })).success).toBe(false);
    expect((await registry.execute('sas_verify_outcome', { outcome: OUTCOME, goalId: 'g1' }, { provenance: 'agent' })).success).toBe(false);
  });

});
