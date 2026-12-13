/**
 * Sample origin + import time through the whole host chain (S-015 / D-011).
 *
 * Steve: "a user who uploads a single file most likely wants to use it
 * imediately. can we maybe show a section in the library like recently
 * imported". The panel reads `PluginSampleInfo.importedAt` / `.origin` (SDK
 * 3.18.0); the host fills them from `samples.created_at` and the Migration-085
 * `origin` column, which the pack installs write as 'pack' and every user path
 * leaves at its default 'import'.
 *
 * Real ingestion + real library service over an in-memory SQLite DB with real
 * temp files; only MIR, the user-data root and the DB accessor are redirected.
 */
import { describe, it, expect, beforeEach, afterAll, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';

import type { PluginHostImplCore } from '../plugin-host-impl';
import { SampleMethods, TIME_STRETCH_SAMPLE_RETIRED_CODE, TIME_STRETCH_SAMPLE_RETIRED_MESSAGE } from '../plugin-host-mixins/samples';
import { resetSampleIngestionService } from '../sample-ingestion-service';
import { applySampleOrigin085 as migrate085 } from '../../../test/helpers/v1-partial/sample-origin-085';

const mockRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-origin-'));
const mockDbRef: { db: Database.Database | null } = { db: null };

jest.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
  BrowserWindow: { getAllWindows: () => [] },
}));

jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: () => `${mockRoot}/user-data`,
  getSamplePacksDir: () => `${mockRoot}/user-data/sample-packs`,
  toPosixPath: (p: string) => p.replace(/\\/g, '/'),
}));

jest.mock('../audio-feature-service', () => ({
  extractAudioFeatures: async () => ({ success: false, error: 'no MIR in this test' }),
}));

/**
 * The fit / stretch services write a COPY row whose original_path is the
 * source row's file (what sample-bars-fit-service and time-stretch-service
 * do); the audio work itself is out of scope here. `mockFitReturnsOriginal`
 * models an unfitted / exact result that hands back the source row itself.
 */
const mockFit = { returnsOriginal: false };

function mockWriteCopy(source: { filePath: string; filename: string }, tag: string): unknown {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { getSampleLibraryService: lib } = require('../sample-library-service');
  return lib().createSample({
    filename: `${source.filename}_${tag}.wav`,
    filePath: `${source.filePath}.${tag}.wav`,
    originalPath: source.filePath,
    md5Hash: `md5-${tag}-${source.filePath}`,
  });
}

jest.mock('../sample-bars-fit-service', () => ({
  fitSampleToBars: async (original: { filePath: string; filename: string }) => ({
    success: true,
    operation: mockFit.returnsOriginal ? 'unfitted' : 'pad',
    sample: mockFit.returnsOriginal ? original : mockWriteCopy(original, 'fit_v6'),
  }),
}));

jest.mock('../time-stretch-service', () => ({
  timeStretchAndIngest: async (original: { filePath: string; filename: string }) => ({
    success: true,
    sample: mockWriteCopy(original, 'stretched_v2'),
  }),
}));

/** The PluginHostImplCore members the sample mixin reaches for. */
class FakeCore {
  pluginId = '@signalsandsorcery/loops';
  projectId = 'p1';
  ownedTrackIds = new Set<string>();
  engineIdToDbId = new Map<string, string>();
  assertActiveScene(): string {
    return 'scene-1';
  }
  async assertSceneMeterSupported(): Promise<void> {
    return undefined;
  }
  async getMusicalContext(): Promise<{ bpm: number; bars: number }> {
    return { bpm: 124, bars: 4 };
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyCtor = new (...args: any[]) => PluginHostImplCore;
const Host = SampleMethods(FakeCore as unknown as AnyCtor);

function freshDb(): Database.Database {
  const db = new Database(':memory:');
  // The post-027 samples schema (the columns createSample writes), then 085.
  db.exec(`CREATE TABLE samples (
    id TEXT PRIMARY KEY, filename TEXT NOT NULL, storage_filename TEXT, file_path TEXT NOT NULL,
    original_path TEXT, file_size_bytes INTEGER, duration_seconds REAL, duration_bars REAL,
    bpm INTEGER, key_tonic TEXT, key_mode TEXT, chords TEXT, bars_per_chord INTEGER,
    time_signature_num INTEGER DEFAULT 4, time_signature_den INTEGER DEFAULT 4,
    category TEXT, tags TEXT, md5_hash TEXT UNIQUE NOT NULL,
    created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
  )`);
  db.exec(`CREATE TABLE sample_tracks (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, scene_id TEXT, transition_id TEXT,
    sample_id TEXT NOT NULL, engine_track_id TEXT, display_name TEXT NOT NULL, color TEXT,
    volume REAL DEFAULT 0.75, pan REAL DEFAULT 0, muted INTEGER DEFAULT 0, soloed INTEGER DEFAULT 0,
    binding_status TEXT DEFAULT 'bound',
    created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
  )`);
  migrate085(db);
  return db;
}

function file(rel: string, bytes: string): string {
  const p = path.join(mockRoot, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, bytes);
  return p;
}

describe('sample origin + importedAt (SDK 3.18.0)', () => {
  beforeEach(() => {
    mockDbRef.db = freshDb();
    mockFit.returnsOriginal = false;
    resetSampleIngestionService();
  });

  afterAll(() => {
    fs.rmSync(mockRoot, { recursive: true, force: true });
  });

  it('D-686: timeStretchSample is retired: a named RETIRED refusal, and no library row is written', async () => {
    const host = new Host();
    const imported = await host.importSamples([file('Desktop/stretch_120bpm.wav', 'stretch')]);
    const id = imported.samples?.[0]?.id as string;
    const before = (await host.getSamples()).length;
    await expect(host.timeStretchSample(id, 130)).rejects.toMatchObject({
      name: 'PluginError',
      code: 'NOT_IMPLEMENTED',
      message: TIME_STRETCH_SAMPLE_RETIRED_MESSAGE,
      details: { reason: TIME_STRETCH_SAMPLE_RETIRED_CODE, decision: 'D-686' },
    });
    expect((await host.getSamples()).length).toBe(before);
  });

});
