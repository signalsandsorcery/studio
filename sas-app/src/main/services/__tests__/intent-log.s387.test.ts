/**
 * @jest-environment node
 *
 * S-387: the intent log — both stores, redaction / size cap, the 095 tables (frozen fixture) on a real in-memory SQLite, project
 * scoping, boot wiring, and "the log never breaks a call".
 */
import Database from 'better-sqlite3';
import { applySessionIntents095 as up095 } from '../../../test/helpers/v1-partial/session-intents-095';
import {
  INTENT_PARAMS_MAX_BYTES,
  IntentLog,
  MemoryIntentStore,
  SqliteIntentStore,
  redactParams,
  serializeParams,
  wireIntentLogStore,
  type IntentLogStore,
} from '../intent-log';
import type { Actor } from '../../../shared/types/actor';

const AGENT: Actor = { participantId: 'local:cli-door', kind: 'agent', surface: 'http', verified: true };

function freshDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT); INSERT INTO projects VALUES ('p1','one'),('p2','two');`);
  return db;
}

describe('intent log params (S-387)', () => {
  it('redacts secret-looking keys at any depth', () => {
    expect(redactParams({ apiKey: 'k', nested: { password: 'p', ok: 1 }, list: [{ token: 't' }] })).toEqual({
      apiKey: '[redacted]',
      nested: { password: '[redacted]', ok: 1 },
      list: [{ token: '[redacted]' }],
    });
  });

  it('caps large params with a truncation marker that names the keys', () => {
    const big = { notes: 'x'.repeat(INTENT_PARAMS_MAX_BYTES + 10), trackId: 't1' };
    expect(JSON.parse(serializeParams(big))).toEqual({ _truncated: true, bytes: expect.any(Number), keys: ['notes', 'trackId'] });
    expect(JSON.parse(serializeParams({ a: 1 }))).toEqual({ a: 1 });
  });
});

describe.each([
  ['memory', (): IntentLogStore => new MemoryIntentStore()],
  [
    'sqlite',
    (): IntentLogStore => {
      const db = freshDb();
      up095(db);
      return new SqliteIntentStore(db);
    },
  ],
])('%s store (S-387)', (_label, make) => {
  it('appends in order, completes, and queries by seq and project', () => {
    const store = make();
    const s1 = store.append({ intentId: 'i1', projectId: 'p1', actor: AGENT, tool: 'scene_create', params: { name: 'A' }, status: 'pending', startedAt: '2026-10-25T00:00:00.000Z' });
    const s2 = store.append({ intentId: 'i2', projectId: 'p2', actor: AGENT, tool: 'track_mute', params: {}, status: 'pending', startedAt: '2026-10-25T00:00:01.000Z' });
    const s3 = store.append({ intentId: 'i3', projectId: null, actor: AGENT, tool: 'create_project', params: {}, status: 'refused', error: 'declined', startedAt: '2026-10-25T00:00:02.000Z' });
    expect(s2).toBeGreaterThan(s1);
    expect(s3).toBeGreaterThan(s2);
    store.complete(s1, { status: 'applied', eventTypes: ['scene:created'], endedAt: '2026-10-25T00:00:03.000Z' });
    store.complete(s2, { status: 'failed', error: 'no track', eventTypes: [], jobId: 'job_1', endedAt: '2026-10-25T00:00:04.000Z' });

    const all = store.query({});
    expect(all.map((r) => r.intentId)).toEqual(['i1', 'i2', 'i3']);
    expect(all[0]).toMatchObject({ status: 'applied', eventTypes: ['scene:created'], params: { name: 'A' }, actor: AGENT, projectId: 'p1' });
    expect(all[1]).toMatchObject({ status: 'failed', error: 'no track', jobId: 'job_1' });
    expect(all[2]).toMatchObject({ status: 'refused', error: 'declined', projectId: null, endedAt: '2026-10-25T00:00:02.000Z' });

    expect(store.query({ projectId: 'p1' }).map((r) => r.intentId)).toEqual(['i1']);
    expect(store.query({ projectId: null }).map((r) => r.intentId)).toEqual(['i3']);
    expect(store.query({ since: s1 }).map((r) => r.intentId)).toEqual(['i2', 'i3']);
    expect(store.query({ limit: 1 })).toHaveLength(1);
  });
});

describe('the 095 tables (S-387)', () => {
  it('seq survives a store re-open (durable order across restarts)', () => {
    const db = freshDb();
    up095(db);
    const a = new SqliteIntentStore(db).append({ intentId: 'a', projectId: 'p1', actor: AGENT, tool: 't', params: {}, status: 'applied', startedAt: 'x' });
    const b = new SqliteIntentStore(db).append({ intentId: 'b', projectId: 'p1', actor: AGENT, tool: 't', params: {}, status: 'applied', startedAt: 'y' });
    expect(b).toBe(a + 1);
  });

  it('deleting a project drops its intents (foreign keys on)', () => {
    const db = freshDb();
    db.pragma('foreign_keys = ON');
    up095(db);
    const store = new SqliteIntentStore(db);
    store.append({ intentId: 'a', projectId: 'p1', actor: AGENT, tool: 't', params: {}, status: 'applied', startedAt: 'x' });
    store.append({ intentId: 'b', projectId: 'p2', actor: AGENT, tool: 't', params: {}, status: 'applied', startedAt: 'x' });
    db.prepare(`DELETE FROM projects WHERE id = 'p1'`).run();
    expect(store.query({}).map((r) => r.intentId)).toEqual(['b']);
  });
});

describe('IntentLog service (S-387)', () => {
  afterEach(() => {
    IntentLog.resetForTests();
  });

  it('defaults to the in-memory store and is not durable', () => {
    const log = IntentLog.resetForTests();
    expect(log.isDurable()).toBe(false);
    const h = log.begin({ projectId: null, actor: AGENT, tool: 'x', params: {}, status: 'pending' });
    expect(h.intentId).toMatch(/^int_/);
    log.end(h, { status: 'applied', eventTypes: [] });
    expect(log.query({})[0]).toMatchObject({ intentId: h.intentId, status: 'applied' });
  });

  it('never throws when the store fails', () => {
    const broken: IntentLogStore = {
      durable: true,
      append: () => {
        throw new Error('disk full');
      },
      complete: () => {
        throw new Error('disk full');
      },
      query: () => {
        throw new Error('disk full');
      },
    };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const log = IntentLog.resetForTests(broken);
    const h = log.begin({ projectId: null, actor: AGENT, tool: 'x', params: {}, status: 'pending' });
    expect(h.seq).toBeNull();
    expect(() => log.end(h, { status: 'applied', eventTypes: [] })).not.toThrow();
    expect(log.query({})).toEqual([]);
    warn.mockRestore();
  });

  it('boot wiring: durable only when the 095 tables exist', () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    IntentLog.resetForTests();
    const bare = freshDb();
    expect(wireIntentLogStore(bare)).toBe(false);
    expect(IntentLog.getInstance().isDurable()).toBe(false);
    const migrated = freshDb();
    up095(migrated);
    expect(wireIntentLogStore(migrated)).toBe(true);
    expect(IntentLog.getInstance().isDurable()).toBe(true);
    log.mockRestore();
  });
});
