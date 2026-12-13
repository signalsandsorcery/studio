/**
 * @jest-environment node
 *
 * S-391: the intent log's reserved undo columns. Both stores record field keys at append and the inverse /
 * checkpoint id later (`recordUndo`); the amended 095 carries `field_keys_json` and `session_intent_checkpoints`;
 * a store written for S-387 (no `recordUndo`) still works.
 */
import Database from 'better-sqlite3';
import { applySessionIntents095 as up095 } from '../../../test/helpers/v1-partial/session-intents-095';
import { IntentLog, MemoryIntentStore, SqliteIntentStore, type IntentLogStore } from '../intent-log';
import type { Actor } from '../../../shared/types/actor';
import type { IntentFieldKeys } from '../command-fields';

const AGENT: Actor = { participantId: 'local:cli-door', kind: 'agent', surface: 'http', verified: true };
const KEYS: IntentFieldKeys = { fields: ['track.mute'], scope: [{ kind: 'track', id: 't1', engineId: '1001' }], keys: ['track:t1:mute'] };

function freshDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT); INSERT INTO projects VALUES ('p1','one');`);
  up095(db);
  return db;
}

describe.each([
  ['memory', (): IntentLogStore => new MemoryIntentStore()],
  ['sqlite', (): IntentLogStore => new SqliteIntentStore(freshDb())],
])('%s store: undo columns (S-391)', (_label, make) => {
  it('records field keys at append, then the inverse and the checkpoint id', () => {
    const log = IntentLog.resetForTests(make());
    const h = log.begin({ projectId: 'p1', actor: AGENT, tool: 'dsl_track_mute', params: {}, status: 'pending', fieldKeys: { fields: ['track.mute'], scope: [], keys: [] } });
    expect(log.query({})[0].fieldKeys).toEqual({ fields: ['track.mute'], scope: [], keys: [] });
    log.recordUndo(h, { fieldKeys: KEYS, inverse: { calls: [{ tool: 'dsl_track_mute', params: { trackId: '1001', mute: false } }] }, checkpointId: 'icp_x' });
    expect(log.query({})[0]).toMatchObject({
      fieldKeys: KEYS,
      inverse: { calls: [{ tool: 'dsl_track_mute', params: { trackId: '1001', mute: false } }] },
      checkpointId: 'icp_x',
    });
  });

  it('a row without undo data reads back without those fields', () => {
    const log = IntentLog.resetForTests(make());
    log.begin({ projectId: 'p1', actor: AGENT, tool: 'x', params: {}, status: 'refused', error: 'no' });
    const [row] = log.query({});
    expect(row.fieldKeys).toBeUndefined();
    expect(row.inverse).toBeUndefined();
    expect(row.checkpointId).toBeUndefined();
  });
});

describe('IntentLog.recordUndo (S-391)', () => {
  afterEach(() => IntentLog.resetForTests());

  it('is a no-op for an S-387 store without recordUndo and for a failed append; never throws', () => {
    const rows: unknown[] = [];
    const legacy: IntentLogStore = { durable: false, append: () => rows.push(1), complete: () => undefined, query: () => [] };
    const log = IntentLog.resetForTests(legacy);
    const h = log.begin({ projectId: null, actor: AGENT, tool: 'x', params: {}, status: 'pending' });
    expect(() => log.recordUndo(h, { fieldKeys: KEYS })).not.toThrow();
    expect(() => log.recordUndo({ intentId: 'i', seq: null }, { fieldKeys: KEYS })).not.toThrow();
    const broken: IntentLogStore = { ...legacy, recordUndo: () => { throw new Error('disk full'); } };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    IntentLog.resetForTests(broken).recordUndo({ intentId: 'i', seq: 1 }, { fieldKeys: KEYS });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('the 095 tables (amended by S-391) have field_keys_json and session_intent_checkpoints', () => {
    const db = freshDb();
    const cols = (db.prepare(`PRAGMA table_info(session_intents)`).all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['inverse_json', 'checkpoint_id', 'field_keys_json']));
    const t = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_intent_checkpoints'`).get();
    expect(t).toEqual({ name: 'session_intent_checkpoints' });
  });
});
