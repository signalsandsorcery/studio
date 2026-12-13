/**
 * S-389 — the Measurement envelope (paramsHash stability, constructors) and the `measurements` table:
 * the 097 table (frozen fixture, v1-partial/measurements-097) on real in-memory SQLite, upsert caching keyed (subject_sha256, id,
 * params_hash) inside a project, project scoping, newest-per-id reads, and a DB without the table.
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import Database from 'better-sqlite3';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { applyMeasurements097 as up } from '../../../../test/helpers/v1-partial/measurements-097';
import type { Measurement, MeasurementSubject } from '../../../../shared/types/measurement.types';
import { buildMeasurement, failedMeasurement, paramsHashOf, sha256OfFacts, sha256OfFile } from '../measurement-envelope';
import { getMeasurement, isMeasurement, latestMeasurements, saveMeasurement } from '../measurement-store';

const PRODUCER = { tool: 'sas-audio-tool', command: 'loudness' } as const;

function subject(over: Partial<MeasurementSubject> = {}): MeasurementSubject {
  return {
    kind: 'render',
    sha256: 'a'.repeat(64),
    contentHash: 'ch-1',
    recipe: 'eval/mix-honest-v1',
    grid: { bpm: 124, bars: 8, timeSignature: '4/4' },
    sceneId: 's1',
    trackId: null,
    ...over,
  };
}

function lufs(value: number, over: Partial<MeasurementSubject> = {}, measuredAt = '2026-10-25T10:00:00.000Z'): Measurement {
  return buildMeasurement({
    id: 'lufs-1',
    subject: subject(over),
    producedBy: PRODUCER,
    params: { subcommand: 'loudness', appliedTrimDb: 0 },
    status: 'ok',
    values: { integratedLufs: value },
    measuredAt,
  });
}

describe('the envelope', () => {
  it('paramsHash is the sha256 of canonical JSON: key order never changes it, a value does', () => {
    const a = paramsHashOf({ b: 2, a: { y: [1, 2], x: 'q' } });
    const b = paramsHashOf({ a: { x: 'q', y: [1, 2] }, b: 2 });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(paramsHashOf({ a: { x: 'q', y: [2, 1] }, b: 2 })).not.toBe(a);
    expect(sha256OfFacts({ bars: 8 })).toBe(paramsHashOf({ bars: 8 }));
  });

  it('buildMeasurement stamps every field; failedMeasurement carries the reason and no values', () => {
    const m = lufs(-14);
    expect(m).toMatchObject({
      id: 'lufs-1',
      status: 'ok',
      values: { integratedLufs: -14 },
      confidence: null,
      noiseFloor: null,
      paramsHash: paramsHashOf({ subcommand: 'loudness', appliedTrimDb: 0 }),
      measuredAt: '2026-10-25T10:00:00.000Z',
    });
    expect(m).not.toHaveProperty('reason');
    const f = failedMeasurement('tempo-1', subject(), PRODUCER, {}, 'unsupported', 'no binary');
    expect(f).toMatchObject({ status: 'unsupported', values: null, reason: 'no binary' });
    expect(Date.parse(f.measuredAt)).not.toBeNaN();
  });

  it('sha256OfFile hashes the bytes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's389-sha-'));
    const file = path.join(dir, 'x.wav');
    fs.writeFileSync(file, Buffer.from('RIFF....WAVEfmt '));
    try {
      expect(await sha256OfFile(file)).toBe(createHash('sha256').update(Buffer.from('RIFF....WAVEfmt ')).digest('hex'));
      await expect(sha256OfFile(path.join(dir, 'missing.wav'))).rejects.toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the measurements table (097 level)', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL);
             INSERT INTO projects (id, name) VALUES ('p1', 'One'), ('p2', 'Two');`);
  });

  it('without the table (migration not registered yet): saves are no-ops, reads find nothing', () => {
    expect(saveMeasurement(db, 'p1', lufs(-14))).toBe(false);
    expect(getMeasurement(db, 'p1', 'a'.repeat(64), 'lufs-1', lufs(-14).paramsHash)).toBeNull();
    expect(latestMeasurements(db, 'p1', { sceneId: 's1', trackId: null })).toEqual([]);
  });

  it('saves, reads back by key, and upserts the same key', () => {
    up(db);
    const m = lufs(-14);
    expect(saveMeasurement(db, 'p1', m)).toBe(true);
    expect(getMeasurement(db, 'p1', m.subject.sha256, 'lufs-1', m.paramsHash)).toEqual(m);
    const again = lufs(-13, {}, '2026-10-25T11:00:00.000Z');
    saveMeasurement(db, 'p1', again);
    expect((db.prepare('SELECT COUNT(*) AS n FROM measurements').get() as { n: number }).n).toBe(1);
    expect(getMeasurement(db, 'p1', m.subject.sha256, 'lufs-1', m.paramsHash)?.values).toEqual({ integratedLufs: -13 });
    expect(getMeasurement(db, 'p1', m.subject.sha256, 'lufs-1', paramsHashOf({ other: true }))).toBeNull();
  });

  it('is project-scoped: identical bytes in another project are a separate row and never leak', () => {
    up(db);
    saveMeasurement(db, 'p1', lufs(-14));
    expect(getMeasurement(db, 'p2', 'a'.repeat(64), 'lufs-1', lufs(-14).paramsHash)).toBeNull();
    saveMeasurement(db, 'p2', lufs(-20));
    expect(getMeasurement(db, 'p1', 'a'.repeat(64), 'lufs-1', lufs(-14).paramsHash)?.values).toEqual({ integratedLufs: -14 });
    expect(getMeasurement(db, 'p2', 'a'.repeat(64), 'lufs-1', lufs(-14).paramsHash)?.values).toEqual({ integratedLufs: -20 });
    expect(latestMeasurements(db, 'p2', { sceneId: 's1', trackId: null }).map((m) => m.values)).toEqual([{ integratedLufs: -20 }]);
  });

  it('latestMeasurements: newest per id for the scene or one track, filtered by ids and content hash', () => {
    up(db);
    saveMeasurement(db, 'p1', lufs(-16, { sha256: '1'.repeat(64), contentHash: 'old' }, '2026-10-25T09:00:00.000Z'));
    saveMeasurement(db, 'p1', lufs(-14, { sha256: '2'.repeat(64), contentHash: 'new' }, '2026-10-25T10:00:00.000Z'));
    saveMeasurement(db, 'p1', lufs(-9, { sha256: '3'.repeat(64), trackId: 't-bass' }, '2026-10-25T12:00:00.000Z'));
    saveMeasurement(
      db,
      'p1',
      buildMeasurement({
        id: 'tempo-1',
        subject: subject({ sha256: '2'.repeat(64), contentHash: 'new' }),
        producedBy: { tool: 'sas-audio-tool', command: 'analyze' },
        params: { subcommand: 'analyze' },
        status: 'ok',
        values: { bpm: 124 },
        measuredAt: '2026-10-25T10:00:00.000Z',
      })
    );
    const scene = latestMeasurements(db, 'p1', { sceneId: 's1', trackId: null });
    expect(scene.map((m) => [m.id, m.values])).toEqual([
      ['lufs-1', { integratedLufs: -14 }],
      ['tempo-1', { bpm: 124 }],
    ]);
    expect(latestMeasurements(db, 'p1', { sceneId: 's1', trackId: null, ids: ['tempo-1'] }).map((m) => m.id)).toEqual(['tempo-1']);
    expect(latestMeasurements(db, 'p1', { sceneId: 's1', trackId: null, contentHash: 'old' }).map((m) => m.values)).toEqual([
      { integratedLufs: -16 },
    ]);
    expect(latestMeasurements(db, 'p1', { sceneId: 's1', trackId: 't-bass' }).map((m) => m.values)).toEqual([{ integratedLufs: -9 }]);
  });

  it('a corrupt stored envelope is skipped, never trusted', () => {
    up(db);
    saveMeasurement(db, 'p1', lufs(-14));
    db.prepare(`UPDATE measurements SET envelope_json = '{"id":"nope"}'`).run();
    expect(latestMeasurements(db, 'p1', { sceneId: 's1', trackId: null })).toEqual([]);
    expect(isMeasurement({ id: 'lufs-1' })).toBe(false);
    expect(isMeasurement(lufs(-14))).toBe(true);
  });

  it('deleting a project drops its measurements (FK cascade)', () => {
    up(db);
    saveMeasurement(db, 'p1', lufs(-14));
    db.prepare(`DELETE FROM projects WHERE id = 'p1'`).run();
    expect((db.prepare('SELECT COUNT(*) AS n FROM measurements').get() as { n: number }).n).toBe(0);
  });
});
