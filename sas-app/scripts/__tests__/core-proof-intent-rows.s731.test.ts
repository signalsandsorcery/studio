/**
 * @jest-environment node
 *
 * S-731 (#74, the live proof): core-proof.mjs reads the scratch music DB's `session_intents` row count from a COPY
 * (system sqlite3, read-only) once the core song is open and again at the isolation step; a core session must leave it
 * unchanged. Driven here on a temp DB only.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import Database from 'better-sqlite3';
import { applySessionIntents095 as sessionIntents } from '../../src/test/helpers/v1-partial/session-intents-095';
import { notOnWindows } from '../../src/test/helpers/not-on-windows';

const itOnMac = notOnWindows('the live proof is a macOS tool, and reads the file with macOS\'s sqlite3');

type Rows = { count: number; maxSeq: number; digest: string | null };
// eslint-disable-next-line @typescript-eslint/no-var-requires
const safety = require('../live-electron/core-proof-safety.js') as {
  sessionIntentRows: (db: string, deps: { fs: typeof fs; spawnSync: typeof spawnSync; tmpDir: string }) => Rows | null;
  intentRowsVerdict: (before: Rows | null, after: Rows | null) => { ok: boolean; code?: string; detail: string };
};

describe('the live proof: session_intents unchanged across a core session', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 's731-rows-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  itOnMac('counts the rows from a copy, leaves the DB untouched, and the verdict compares them', () => {
    const file = path.join(dir, 'sas-music-engine.db');
    const db = new Database(file);
    db.exec('CREATE TABLE projects (id TEXT PRIMARY KEY)');
    sessionIntents(db);
    const add = db.prepare(
      `INSERT INTO session_intents (intent_id, project_id, participant_id, actor_json, tool, status, started_at) VALUES (?, NULL, 'p', '{}', 't', 'applied', 'now')`
    );
    add.run('i1');
    const before = fs.statSync(file).mtimeMs;
    const deps = { fs, spawnSync, tmpDir: path.join(dir, 'tmp') };
    const first = safety.sessionIntentRows(file, deps);
    expect(first).toMatchObject({ count: 1, maxSeq: 1 });
    expect(fs.readdirSync(path.join(dir, 'tmp'))).toEqual([]);
    expect(fs.statSync(file).mtimeMs).toBe(before);
    expect(safety.intentRowsVerdict(first, safety.sessionIntentRows(file, deps))).toMatchObject({ ok: true });
    // AMEND 4: an UPDATE of an existing row (an outcome, an end time) is seen, the count unchanged.
    db.prepare("UPDATE session_intents SET status = 'failed', ended_at = 'later' WHERE intent_id = 'i1'").run();
    const updated = safety.sessionIntentRows(file, deps);
    expect(updated).toMatchObject({ count: 1, maxSeq: 1 });
    expect(safety.intentRowsVerdict(first, updated)).toMatchObject({ ok: false, code: 'INTENT_ROWS_MOVED' });
    // A row added: count and max(seq) move.
    add.run('i2');
    const grown = safety.sessionIntentRows(file, deps);
    expect(grown).toMatchObject({ count: 2, maxSeq: 2 });
    expect(safety.intentRowsVerdict(updated, grown)).toMatchObject({ ok: false, code: 'INTENT_ROWS_MOVED' });
    db.close();
  });

  it('fails closed when a count cannot be read', () => {
    expect(safety.sessionIntentRows(path.join(dir, 'missing.db'), { fs, spawnSync, tmpDir: dir })).toBeNull();
    const some = { count: 3, maxSeq: 3, digest: 'x' };
    expect(safety.intentRowsVerdict(null, some)).toMatchObject({ ok: false, code: 'INTENT_ROWS_UNREADABLE' });
    expect(safety.intentRowsVerdict(some, null)).toMatchObject({ ok: false, code: 'INTENT_ROWS_UNREADABLE' });
  });
});
