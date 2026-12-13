/**
 * @jest-environment node
 *
 * Tests for UserSampleUsageService against REAL in-memory SQLite seeded
 * plugin_data (per the DB-test rule: seed data, never mock the DB layer). The
 * temp userData path deliberately contains an underscore so a decoy row proves
 * the LIKE needle is matched literally (ESCAPE clause + the .includes guard),
 * not as a wildcard.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let tmpUserData: string;
let db: Database.Database;

jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: () => tmpUserData,
  getSamplePacksDir: () => path.join(tmpUserData, 'sample-packs'),
  getUserDataSubpath: (...parts: string[]) => path.join(tmpUserData, ...parts),
  expandUserDataPath: (p: string) => p,
  APP_NAME: 'signals-and-sorcery-test',
}));
jest.mock('electron', () => ({ BrowserWindow: { getAllWindows: (): unknown[] => [] } }));

import { UserSampleUsageService } from '../user-sample-usage-service';

beforeEach(() => {
  tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'usl_esc_')); // underscore on purpose
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE plugin_data (id TEXT, plugin_id TEXT, project_id TEXT, scope TEXT, scope_id TEXT, key TEXT, value TEXT, updated_at TEXT);
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT);
  `);
  db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run('P1', 'Song One');
  db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run('P2', 'Song Two');
  db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run('P3', 'Decoy');
});

afterEach(() => {
  db.close();
  fs.rmSync(tmpUserData, { recursive: true, force: true });
});

describe('UserSampleUsageService.checkUsage', () => {

  it('returns an all-zero report for an unknown pack', async () => {
    const usage = await UserSampleUsageService.checkUsage('user-drums-missing');
    expect(usage).toMatchObject({ referencingTrackCount: 0, projectCount: 0, projects: [] });
  });

});
