/**
 * @jest-environment node
 *
 * S-391 at the ToolRegistry.execute() chokepoint, on a real SQLite with the frozen v1 schema (applyV1Schema: every
 * legacy migration, the amended 095 included) and a mocked engine. Stand-in handlers carry the REAL tool names and mimic the real handlers' state change and
 * result shape, so the undo builders run exactly as in the app:
 * - inverse round trips: apply → read the recorded inverse → execute it → the state is restored;
 * - the checkpoint path: apply → read checkpoint_id → restore the scoped checkpoint → the rows are restored;
 * - async jobs record at their terminal state; capture off / failing / slow records `unavailable`, never breaks a call;
 * - door refusals (taxonomy gate, S-242 project-transition gate) are logged 'refused' with the reason.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import { ToolRegistry } from '../tool-registry';
import { IntentLog, SqliteIntentStore, type IntentRecord } from '../intent-log';
import {
  UNDO_CAPTURE_TIMEOUT_MS,
  flushIntentUndoForTests,
  setIntentUndoCapture,
  trackCandidates,
  wireIntentUndo,
  intentInverseEnabled,
  isIntentUndoCaptureEnabled,
} from '../intent-undo';
import { JobManager } from '../job-manager';
import * as transitionGuard from '../project-transition-guard';
import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';
import { sliderToDb, engineFaderPositionToDb } from '../../../shared/utils/volume-conversion';
import type { Actor } from '../../../shared/types/actor';
import { applyV1Schema } from '../convert/__tests__/helpers/v1-schema/apply-v1-schema';

// ─── mocks: the DB getter, the engine, the bound project ───────────────────────────────────────────────────────────

let mockDb: Database.Database;

interface FakeTrack {
  id: string;
  name: string;
  muted: boolean;
  solo: boolean;
  volume: number;
  pan: number;
}
const mockEngineState: { tracks: FakeTrack[]; scenes: Array<{ id: string; name: string }>; failReads: boolean; hangReads: boolean } = {
  tracks: [],
  scenes: [],
  failReads: false,
  hangReads: false,
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async (): Promise<unknown> => ({
    getTrackList: async (): Promise<unknown> => {
      if (mockEngineState.hangReads) return new Promise(() => undefined);
      if (mockEngineState.failReads) throw new Error('engine unreachable');
      return { ok: true, data: mockEngineState.tracks.map((t: FakeTrack) => ({ ...t })) };
    },
    getSceneList: async (): Promise<unknown> => ({ ok: true, data: mockEngineState.scenes.map((s) => ({ ...s })) }),
  }),
}));

const mockProject: { id: string; activeSceneId: string | null } = { id: 'p1', activeSceneId: 's1' };
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: (): unknown => mockProject },
}));

jest.mock('../approval-gate', () => ({ requireToolApproval: jest.fn(async () => ({ approved: true })) }));

// ─── fixtures ───────────────────────────────────────────────────────────────────────────────────────────────────────

const DOOR: Actor = { participantId: 'local:cli-door', kind: 'agent', surface: 'http', verified: true };
let tmpDir: string;

function seed(d: Database.Database): void {
  d.exec(`
    INSERT INTO projects (id, name, tempo) VALUES ('p1', 'one', 120), ('p2', 'two', 90);
    INSERT INTO chord_progressions (id, project_id, chords) VALUES ('c1', 'p1', '["C:maj"]');
    INSERT INTO loop_sections (id, project_id, name, display_name, length_bars, chord_progression_id)
      VALUES ('s1', 'p1', 's1', 'Verse', 4, 'c1'), ('s2', 'p1', 's2', 'Chorus', 8, NULL);
    INSERT INTO tracks (id, project_id, scene_id, engine_track_id, display_name, role, midi_data)
      VALUES ('t1', 'p1', 's1', '1001', 'Bass', 'bass', '[1,2]'),
             ('t2', 'p1', 's1', '1002', 'Keys', 'keys', '[3]'),
             ('t9', 'p2', NULL, '1001', 'Bass', 'bass', '[9]');
  `);
  mockEngineState.tracks = [
    { id: '1001', name: 'Bass', muted: false, solo: false, volume: 0.8, pan: -0.25 },
    { id: '1002', name: 'Keys', muted: true, solo: false, volume: 1, pan: 0 },
  ];
  mockEngineState.scenes = [
    { id: '2001', name: 's1' },
    { id: '2002', name: 's2' },
  ];
}

const sceneLevels = new Map<string, number>();
const q = <T>(sql: string, ...args: unknown[]): T => mockDb.prepare(sql).get(...args) as T;
const engineTrack = (id: string): FakeTrack => mockEngineState.tracks.find((t: FakeTrack) => t.id === id) as FakeTrack;
const ok = (action: string, changes: Record<string, unknown>): OperationResult => ({ success: true, action, message: 'ok', changes });
const schema = (props: Record<string, unknown> = {}): ToolDefinition['inputSchema'] => ({ type: 'object' as const, properties: props, required: [] });

/** A scene selector (engine id, DB id or display name) → its ids, the way findSceneBySelector answers. */
function sceneOf(selector: string): { engineId: string; dbId: string } {
  const row = q<{ id: string } | undefined>('SELECT id FROM loop_sections WHERE (id = ? OR display_name = ?) AND project_id = ?', selector, selector, 'p1');
  const s = mockEngineState.scenes.find((x) => x.id === selector || x.name === row?.id);
  return { engineId: s?.id ?? selector, dbId: s?.name ?? row?.id ?? selector };
}

function engineIdOf(selector: string): string {
  const row = q<{ engine_track_id: string } | undefined>(
    'SELECT engine_track_id FROM tracks WHERE (engine_track_id = ? OR display_name = ? OR id = ?) AND project_id = ?',
    selector,
    selector,
    selector,
    'p1'
  );
  return row?.engine_track_id ?? selector;
}

/** Stand-ins: real names, the real handlers' state change and result shape (no engine, no gates). */
function standIns(): ToolDefinition[] {
  // Ids are declared strings, as on the real tools (an undeclared '1002' would be coerced to a number).
  const ids = schema({ trackId: { type: 'string' }, sceneId: { type: 'string' }, track: { type: 'string' }, scene: { type: 'string' } });
  const def = (name: string, handler: (p: Record<string, unknown>) => Promise<OperationResult>, inputSchema = ids): ToolDefinition => ({
    name,
    description: name,
    inputSchema,
    handler,
  });
  return [
    def('dsl_track_mute', async (p) => {
      engineTrack(String(p.trackId)).muted = p.mute === true;
      return ok('track_mute', { trackId: String(p.trackId), muted: p.mute });
    }),
    def('dsl_track_volume', async (p) => {
      // The legacy engine fader position for the dB the UI slider maps to (inverse of engineFaderPositionToDb).
      engineTrack(String(p.trackId)).volume = Math.exp((sliderToDb(Number(p.volume)) - 6) / 20);
      return ok('track_volume', { trackId: String(p.trackId), volume: p.volume });
    }),
    def('dsl_track_pan', async (p) => {
      engineTrack(String(p.trackId)).pan = Number(p.pan);
      return ok('track_pan', { trackId: String(p.trackId), pan: p.pan });
    }),
    def('dsl_track_rename', async (p) => {
      mockDb.prepare('UPDATE tracks SET display_name = ? WHERE engine_track_id = ? AND project_id = ?').run(String(p.name), String(p.trackId), 'p1');
      return ok('track_rename', { trackId: String(p.trackId), displayName: p.name });
    }),
    def('dsl_set_tempo', async (p) => {
      const old = q<{ tempo: number }>('SELECT tempo FROM projects WHERE id = ?', 'p1').tempo;
      mockDb.prepare('UPDATE projects SET tempo = ? WHERE id = ?').run(Number(p.bpm), 'p1');
      return ok('transport_set_tempo', { old_tempo: old, new_tempo: p.bpm });
    }),
    def('scene_set_level', async (p) => {
      const scene = String(p.scene);
      const previousDb = sceneLevels.get(scene) ?? 0;
      sceneLevels.set(scene, Number(p.levelDb));
      return ok('scene_set_level', { sceneId: scene, levelDb: p.levelDb, previousDb });
    }),
    def('scene_activate', async (p) => {
      const s = mockEngineState.scenes.find((x) => x.id === p.sceneId);
      mockProject.activeSceneId = s?.name ?? null;
      return ok('scene_activate', { activatedId: p.sceneId });
    }),
    def('dsl_track_create', async (p) => {
      mockDb.prepare(`INSERT INTO tracks (id, project_id, scene_id, engine_track_id, display_name) VALUES ('t5', 'p1', 's1', '1005', ?)`).run(String(p.name));
      mockEngineState.tracks.push({ id: '1005', name: String(p.name), muted: false, solo: false, volume: 0.75, pan: 0 });
      return ok('track_create', { trackId: '1005', trackGuid: '1005', name: p.name, sceneId: '2001' });
    }, schema({ name: { type: 'string' }, role: { type: 'string', canonical: 'instrument_type' } })),
    def('dsl_track_delete', async (p) => {
      const engineId = engineIdOf(String(p.trackId));
      mockDb.prepare('DELETE FROM tracks WHERE engine_track_id = ? AND project_id = ?').run(engineId, 'p1');
      mockEngineState.tracks = mockEngineState.tracks.filter((t: FakeTrack) => t.id !== engineId);
      return ok('track_delete', { trackId: engineId });
    }),
    def('midi_write_notes', async (p) => {
      const engineId = engineIdOf(String(p.track));
      mockDb.prepare(`UPDATE tracks SET midi_data = '[]' WHERE engine_track_id = ? AND project_id = ?`).run(engineId, 'p1');
      return ok('midi_write_notes', { track: p.track, trackId: engineId, notesWritten: 0, bars: 4 });
    }),
    def('scene_delete', async (p) => {
      const { engineId, dbId } = sceneOf(String(p.sceneId));
      mockDb.prepare('DELETE FROM tracks WHERE scene_id = ? AND project_id = ?').run(dbId, 'p1');
      mockDb.prepare('DELETE FROM loop_sections WHERE id = ? AND project_id = ?').run(dbId, 'p1');
      return ok('scene_delete', { sceneId: engineId });
    }),
    def('scene_set_bars', async (p) => {
      const { engineId, dbId } = sceneOf(String(p.sceneId));
      mockDb.prepare('UPDATE loop_sections SET chord_progression_id = NULL, length_bars = ? WHERE id = ? AND project_id = ?').run(Number(p.barLength), dbId, 'p1');
      mockDb.prepare(`DELETE FROM chord_progressions WHERE id = 'c1' AND project_id = 'p1'`).run();
      return ok('scene_set_bars', { sceneId: engineId, barLength: p.barLength, chordProgressionCleared: true });
    }),
    def('scene_create', async () => {
      const jobId = JobManager.getInstance().createJob({ operation: 'scene_create' });
      return ok('scene_create', { jobId, status: 'running', operation: 'scene_create' });
    }),
    def('sas_apply_plan', async () => ok('sas_apply_plan', { plan: {}, apply: { checkpoint: 'auto-pre-apply-1', applied_steps: 2 } })),
  ];
}

const registry = ToolRegistry.getInstance();

function lastIntent(): IntentRecord {
  const rows = IntentLog.getInstance().query({});
  return rows[rows.length - 1];
}

/** Apply a recorded inverse through the registry (as the system, like a later undo would). */
async function applyInverse(rec: IntentRecord): Promise<void> {
  const inverse = rec.inverse as { calls?: Array<{ tool: string; params: Record<string, unknown> }> };
  expect(Array.isArray(inverse.calls)).toBe(true);
  for (const step of inverse.calls ?? []) {
    const r = await registry.execute(step.tool, step.params);
    expect(r.success).toBe(true);
  }
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's391-undo-'));
  mockDb = new Database(path.join(tmpDir, 'test.db'));
  mockDb.pragma('foreign_keys = ON');
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  applyV1Schema(mockDb);
  seed(mockDb);
  sceneLevels.clear();
  mockProject.activeSceneId = 's1';
  mockEngineState.failReads = false;
  mockEngineState.hangReads = false;
  IntentLog.resetForTests(new SqliteIntentStore(mockDb));
  expect(wireIntentUndo(mockDb, { SAS_INTENT_INVERSE: '1' })).toBe(true); // scoped checkpoints on the DB, capture on
  registry.clear();
  registry.registerAll(standIns());
});
afterEach(async () => {
  await flushIntentUndoForTests();
  setIntentUndoCapture(false);
  mockDb.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('the capture flag (mgmt: default OFF)', () => {
  it('wiring leaves before-state capture off unless SAS_INTENT_INVERSE=1', () => {
    expect(intentInverseEnabled({})).toBe(false);
    expect(intentInverseEnabled({ SAS_INTENT_INVERSE: '0' })).toBe(false);
    expect(intentInverseEnabled({ SAS_INTENT_INVERSE: '1' })).toBe(true);
    wireIntentUndo(mockDb, {});
    expect(isIntentUndoCaptureEnabled()).toBe(false);
    wireIntentUndo(mockDb, { SAS_INTENT_INVERSE: '1' });
    expect(isIntentUndoCaptureEnabled()).toBe(true);
  });
});

describe('inverse round trips (S-391)', () => {

  it('volume: the inverse maps the legacy engine fader position back to the UI slider (within 0.01 dB)', async () => {
    const before = engineTrack('1001').volume;
    await registry.execute('dsl_track_volume', { trackId: '1001', volume: 0.3 }, { actor: DOOR });
    await flushIntentUndoForTests();
    expect(engineTrack('1001').volume).not.toBeCloseTo(before, 3);
    await applyInverse(lastIntent());
    expect(Math.abs(engineFaderPositionToDb(engineTrack('1001').volume) - engineFaderPositionToDb(before))).toBeLessThan(0.01);
  });

  it('scene level uses the prior value the handler read before writing (previousDb)', async () => {
    sceneLevels.set('s2', -2);
    await registry.execute('scene_set_level', { scene: 's2', levelDb: -6 }, { actor: DOOR });
    await flushIntentUndoForTests();
    expect(lastIntent().fieldKeys?.keys).toEqual(['scene:s2:levelDb']);
    await applyInverse(lastIntent());
    expect(sceneLevels.get('s2')).toBe(-2);
  });

  it('scene_activate returns to the scene that was active before', async () => {
    await registry.execute('scene_activate', { sceneId: '2002' }, { actor: DOOR });
    await flushIntentUndoForTests();
    expect(mockProject.activeSceneId).toBe('s2');
    expect(lastIntent().inverse).toEqual({ calls: [{ tool: 'scene_activate', params: { sceneId: '2001' } }] });
    await applyInverse(lastIntent());
    expect(mockProject.activeSceneId).toBe('s1');
  });

});

describe('the checkpoint path (S-391)', () => {

  it('sas_apply_plan records the plan executor\'s own whole-project checkpoint', async () => {
    await registry.execute('sas_apply_plan', { plan: {} }, { actor: DOOR });
    await flushIntentUndoForTests();
    expect(lastIntent()).toMatchObject({ checkpointId: 'history:auto-pre-apply-1', fieldKeys: { keys: ['project:p1'] } });
  });

  it('trackCandidates never reads another project, and resolves names through the EntityResolver', () => {
    expect(trackCandidates(mockDb, 'p1', '1001').map((r) => r.id)).toEqual(['t1']);
    expect(trackCandidates(mockDb, 'p1', 'keys').map((r) => r.id)).toEqual(['t2']);
    expect(trackCandidates(mockDb, 'p1', 'nothing-like-it')).toEqual([]);
  });
});

describe('async jobs, failures and capture limits (S-391)', () => {
  it('an async job records its inverse when the job completes', async () => {
    const r = await registry.execute('scene_create', { name: 'Bridge' }, { actor: DOOR });
    const jobId = String((r.changes as Record<string, unknown>).jobId);
    expect(lastIntent().inverse).toBeUndefined();
    JobManager.getInstance().complete(jobId, ok('scene_create', { sceneId: '2003', dbSceneId: 's3', created: true }));
    await flushIntentUndoForTests();
    expect(lastIntent()).toMatchObject({ jobId, inverse: { calls: [{ tool: 'scene_delete', params: { sceneId: '2003' } }] }, fieldKeys: { keys: ['scene:s3'] } });
  });

  it('a failed job records unavailable with the reason', async () => {
    const r = await registry.execute('scene_create', { name: 'Bridge' }, { actor: DOOR });
    JobManager.getInstance().fail(String((r.changes as Record<string, unknown>).jobId), 'engine busy');
    await flushIntentUndoForTests();
    expect(lastIntent().inverse).toEqual({ unavailable: 'job failed: engine busy' });
  });

  it('a failed call records its field keys only', async () => {
    registry.register({ name: 'dsl_track_solo', description: 'x', inputSchema: schema(), handler: async () => ({ success: false, action: 'track_solo', message: 'no', error: 'TRACK_NOT_FOUND' }) });
    await registry.execute('dsl_track_solo', { trackId: 'zzz', solo: true }, { actor: DOOR });
    await flushIntentUndoForTests();
    expect(lastIntent()).toMatchObject({ status: 'failed', fieldKeys: { fields: ['track.solo'], scope: [], keys: [] } });
    expect(lastIntent().inverse).toBeUndefined();
  });

  it('capture off: the call runs and the intent says why there is no inverse', async () => {
    setIntentUndoCapture(false);
    await registry.execute('dsl_track_mute', { trackId: '1001', mute: true }, { actor: DOOR });
    await flushIntentUndoForTests();
    expect(engineTrack('1001').muted).toBe(true);
    expect(lastIntent().inverse).toEqual({ unavailable: 'before-state capture is off' });
  });

  it('a failing capture never breaks the call', async () => {
    mockEngineState.failReads = true;
    const r = await registry.execute('dsl_track_mute', { trackId: '1001', mute: true }, { actor: DOOR });
    await flushIntentUndoForTests();
    expect(r.success).toBe(true);
    expect(lastIntent().inverse).toEqual({ unavailable: 'before-state capture failed: engine unreachable' });
  });

  it('a capture slower than the bound is abandoned and recorded', async () => {
    jest.useFakeTimers();
    try {
      mockEngineState.hangReads = true;
      const pending = registry.execute('dsl_track_mute', { trackId: '1001', mute: true }, { actor: DOOR });
      await jest.advanceTimersByTimeAsync(UNDO_CAPTURE_TIMEOUT_MS + 1);
      expect((await pending).success).toBe(true);
    } finally {
      jest.useRealTimers();
    }
    await flushIntentUndoForTests();
    expect(lastIntent().inverse).toEqual({ unavailable: `before-state capture failed: capture timed out after ${UNDO_CAPTURE_TIMEOUT_MS} ms` });
  });

  it('undeclared tools record no field keys and no inverse (unchanged S-387 behaviour)', async () => {
    registry.register({ name: 'some_new_tool', description: 'x', inputSchema: schema(), handler: async () => ok('x', {}) });
    await registry.execute('some_new_tool', {}, { actor: DOOR });
    await flushIntentUndoForTests();
    expect(lastIntent()).toMatchObject({ tool: 'some_new_tool', status: 'applied' });
    expect(lastIntent().fieldKeys).toBeUndefined();
    expect(lastIntent().inverse).toBeUndefined();
  });
});

describe('door refusals are logged (S-391, mgmt ruling on S-387 item 3)', () => {
  it('the taxonomy gate: a refused intent with the reason and the declared field keys; the handler never runs', async () => {
    const r = await registry.execute('dsl_track_create', { name: 'X', role: 'synthy' }, { actor: DOOR });
    expect(r.success).toBe(false);
    expect(q<{ n: number }>(`SELECT COUNT(*) AS n FROM tracks WHERE id = 't5' AND project_id = 'p1'`).n).toBe(0);
    expect(lastIntent()).toMatchObject({ tool: 'dsl_track_create', status: 'refused', actor: DOOR, projectId: 'p1', fieldKeys: { fields: ['track.create'] } });
    expect(lastIntent().error).toEqual(expect.any(String));
    expect(lastIntent().error).not.toBe('');
  });

  it('the S-242 project-transition gate: a refused intent with the code and reason', async () => {
    jest.spyOn(transitionGuard, 'isProjectTransitionInProgress').mockReturnValue(true);
    jest.spyOn(transitionGuard, 'gateProjectWrite').mockResolvedValue({
      success: false,
      busy: true,
      code: 'PROJECT_STILL_LOADING',
      error: 'a project is still opening',
      inProgress: { kind: 'open', label: 'Other', startedAt: 0 },
    });
    const r = await registry.execute('dsl_track_mute', { trackId: '1001', mute: true }, { provenance: 'agent' });
    expect(r.success).toBe(false);
    expect(engineTrack('1001').muted).toBe(false);
    expect(lastIntent()).toMatchObject({ tool: 'dsl_track_mute', status: 'refused', error: 'PROJECT_STILL_LOADING: a project is still opening' });
  });

  it('read-only tools and unknown tools are never logged as refusals', async () => {
    registry.register({ name: 'peek', description: 'x', readOnly: true, inputSchema: schema({ role: { type: 'string', canonical: 'instrument_type' } }), handler: async () => ok('peek', {}) });
    const before = IntentLog.getInstance().query({}).length;
    await registry.execute('peek', { role: 'synthy' });
    await registry.execute('no_such_tool', {});
    expect(IntentLog.getInstance().query({})).toHaveLength(before);
  });
});
