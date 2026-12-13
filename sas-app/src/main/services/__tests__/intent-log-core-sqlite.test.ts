/**
 * @jest-environment node
 *
 * S-487 (re-read NB1): a core project's intents on the REAL durable store — better-sqlite3 in memory, migration 095's
 * table, `foreign_keys = ON`. A failed append is logged, never silent.
 *
 * S-731 (Steve D-577, #74) inverts the first case: a core project's intents NEVER reach the music DB. With no core
 * action log to take them (no sink here; core-intent-sink.s731.test.ts drives the sink), they stay in the in-memory
 * ring, still found by their `core:<path>` ref, and the DB holds only the legacy and project-less rows.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import Database from 'better-sqlite3';
import { applySessionIntents095 as sessionIntents } from '../../../test/helpers/v1-partial/session-intents-095';
import { IntentLog, SqliteIntentStore } from '../intent-log';
import { LOCAL_OWNER_ACTOR } from '../../../shared/types/actor';

const CORE_REF = 'core:/Users/someone/Music/Signals and Sorcery/Song.sasproject';
let db: Database.Database;

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec('CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT)');
  db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run('legacy-project', 'Old');
  sessionIntents(db);
  IntentLog.resetForTests(new SqliteIntentStore(db));
});

afterEach(() => {
  jest.restoreAllMocks();
  db.close();
  IntentLog.resetForTests();
});

describe('core intents and the durable store (NB1; S-731)', () => {
  it('never writes a core intent to the DB: the ring holds it, completed, with its core seqs, found by the ref', () => {
    const log = IntentLog.getInstance();
    const h = log.begin({ projectId: CORE_REF, actor: LOCAL_OWNER_ACTOR, tool: 'dsl_track_mute', params: { trackId: 'Bass' }, status: 'pending' });
    expect(h.seq).not.toBeNull();
    log.end(h, { status: 'applied', eventTypes: ['track:mute-changed'] });
    log.recordUndo(h, { inverse: { core: { ref: CORE_REF, seqs: [4] } } });
    const refused = log.begin({ projectId: CORE_REF, actor: LOCAL_OWNER_ACTOR, tool: 'db_query', params: {}, status: 'refused', error: 'unsupported_in_core_project' });
    expect(refused.seq).not.toBeNull();
    log.begin({ projectId: 'legacy-project', actor: LOCAL_OWNER_ACTOR, tool: 'dsl_track_mute', params: {}, status: 'applied' });
    log.begin({ projectId: null, actor: LOCAL_OWNER_ACTOR, tool: 'list_projects', params: {}, status: 'applied' });

    const raw = db.prepare('SELECT project_id, tool FROM session_intents ORDER BY seq').all() as Array<{ project_id: string | null; tool: string }>;
    expect(raw).toEqual([
      { project_id: 'legacy-project', tool: 'dsl_track_mute' },
      { project_id: null, tool: 'list_projects' },
    ]);
    const core = log.query({ coreProjectRef: CORE_REF });
    expect(core.map((r) => [r.tool, r.status, r.projectId, r.coreProjectRef, r.coreSeqs])).toEqual([
      ['dsl_track_mute', 'applied', null, CORE_REF, [4]],
      ['db_query', 'refused', null, CORE_REF, undefined],
    ]);
    // The "no project" bucket holds no core project's rows; a legacy project's are its own.
    expect(log.query({ projectId: null }).map((r) => r.tool)).toEqual(['list_projects']);
    expect(log.query({ projectId: 'legacy-project' }).map((r) => r.tool)).toEqual(['dsl_track_mute']);
  });

  it('a failed append is logged as an error, never silent', () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = IntentLog.getInstance().begin({ projectId: 'no-such-project', actor: LOCAL_OWNER_ACTOR, tool: 'dsl_track_mute', params: {}, status: 'pending' });
    expect(h.seq).toBeNull();
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/append FAILED for dsl_track_mute .*FOREIGN KEY/));
  });
});
