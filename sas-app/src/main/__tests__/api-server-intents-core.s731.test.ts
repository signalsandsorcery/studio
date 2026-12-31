/**
 * @jest-environment node
 *
 * S-731 (#74): the intent log over HTTP on a core song, headless (D-499: no window, the same endpoint and shape).
 *   - `/intents?project=current` reads the song's own action log: stored records with the core's seq, then the ones not
 *     yet appended as `pending: true` with no seq (ruling 3);
 *   - `/intents?project=all` is the music DB's rows only, and flags the core song's separate seq space;
 *   - `/whoami.intentLogDurable` is the song log's durability.
 */
import http from 'http';
import net, { type AddressInfo } from 'net';
import Database from 'better-sqlite3';

jest.mock('../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => null },
}));
jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: () => Promise.resolve({ getSceneList: async () => ({ ok: true, data: [] }), getTrackList: async () => ({ ok: true, data: [] }), onEvent: () => () => {} }),
}));

import { SASApiServer } from '../api-server';
import { IntentLog, SqliteIntentStore } from '../services/intent-log';
import { CoreIntentSink, type ActionsLine, type CoreActionsClient } from '../services/core-intent-sink';
import { setCurrentCoreProject, type CoreProjectState } from '../services/core-project-state';
import { applySessionIntents095 as sessionIntents } from '../../test/helpers/v1-partial/session-intents-095';
import { LOCAL_OWNER_ACTOR } from '../../shared/types/actor';

/** These tests are about the routes; who may call them (by default only the holder of this boot's token) is tested in api-server-door.s387. */
process.env.SAS_API_AUTH = 'compat';

const REF = 'core:/lab/Headless.sasproject';
/** The next append the fake refuses with this code (once). */
let refuseNext: string | null = null;

function get(port: number, path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    http
      .get(`http://127.0.0.1:${port}${path}`, (res) => {
        let body = '';
        res.on('data', (c: Buffer) => {
          body += c.toString();
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(body) as Record<string, unknown> }));
      })
      .on('error', reject);
  });
}

function fakeActions(): CoreActionsClient & { lines: ActionsLine[] } {
  const lines: ActionsLine[] = [];
  const epoch = 'a'.repeat(16);
  return {
    lines,
    append: async (entries, actor) => {
      if (refuseNext) {
        const errorCode = refuseNext;
        refuseNext = null;
        return { ok: false, errorCode, error: `${errorCode} (fake)` };
      }
      const first = (lines.at(-1)?.seq ?? 0) + 1;
      entries.forEach((entry, i) => lines.push({ seq: first + i, at: 1, actor, entry }));
      return { ok: true, value: { firstSeq: first, lastSeq: first + entries.length - 1 } };
    },
    get: async (fromSeq) => {
      const page = lines.filter((l) => l.seq >= fromSeq);
      return { ok: true, value: { entries: page, firstSeq: lines[0]?.seq ?? 0, lastSeq: lines.at(-1)?.seq ?? 0, nextSeq: (page.at(-1)?.seq ?? fromSeq - 1) + 1, openEpoch: epoch } };
    },
    info: async () => ({ ok: true, value: { firstSeq: 1, lastSeq: lines.length, bytes: 0, compactionPending: false, openEpoch: epoch } }),
    compact: async (through) => ({ ok: true, value: { accepted: true, firstSeq: through + 1 } }),
  };
}

describe('the intent log over HTTP on a core song (S-731)', () => {
  let server: SASApiServer;
  let port = 0;
  let db: Database.Database;
  let sink: CoreIntentSink;

  beforeAll((done) => {
    db = new Database(':memory:');
    db.exec('CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT)');
    sessionIntents(db);
    IntentLog.resetForTests(new SqliteIntentStore(db));
    const actions = fakeActions();
    sink = new CoreIntentSink({ client: () => actions, served: () => true, warn: () => undefined, setTimer: () => 0 as unknown as ReturnType<typeof setTimeout>, clearTimer: () => undefined });
    IntentLog.getInstance().setSink(sink);
    // One project-less row in the DB from before the open.
    IntentLog.getInstance().begin({ projectId: null, actor: LOCAL_OWNER_ACTOR, tool: 'list_projects', params: {}, status: 'applied' });
    setCurrentCoreProject({
      id: REF, path: '/lab/Headless.sasproject', uuid: 'u', name: 'Headless', tempo: 120, mode: 'readWrite', readOnly: false, readOnlyWhy: null,
      seq: 0, committed: { generation: 1, lastSeq: 0 }, notices: [], openedAt: 0,
    } as CoreProjectState);
    sink.sync();
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const free = (probe.address() as AddressInfo).port;
      probe.close(() => {
        process.env.SAS_API_PORT = String(free);
        server = new SASApiServer();
        server.start();
        setTimeout(() => {
          port = server.getPort();
          done();
        }, 200);
      });
    });
  });

  afterAll(() => {
    server.stop();
    delete process.env.SAS_API_PORT;
    setCurrentCoreProject(null);
    IntentLog.resetForTests();
    db.close();
  });

  it('project=current reads the song: stored with the core seq, then pending with none', async () => {
    const log = IntentLog.getInstance();
    log.end(log.begin({ projectId: REF, actor: LOCAL_OWNER_ACTOR, tool: 'mix_set_level', params: { levelDb: 4 }, status: 'pending' }), { status: 'applied', eventTypes: [] });
    await sink.flush();
    log.end(log.begin({ projectId: REF, actor: LOCAL_OWNER_ACTOR, tool: 'track_mute', params: {}, status: 'pending' }), { status: 'applied', eventTypes: [] });
    const r = await get(port, '/api/v1/intents?project=current');
    expect(r.status).toBe(200);
    const data = r.body.data as { intents: Array<Record<string, unknown>>; durable: boolean };
    expect(data.durable).toBe(true);
    expect(data.intents.map((x) => [x.tool, x.seq ?? null, x.pending ?? false, x.coreProjectRef])).toEqual([
      ['mix_set_level', 1, false, REF],
      ['track_mute', null, true, REF],
    ]);
    expect(data.intents[0]).toMatchObject({ params: { levelDb: 4 }, status: 'applied', projectId: null });
    const after = await get(port, '/api/v1/intents?project=current&since=1');
    expect((after.body.data as { intents: Array<Record<string, unknown>> }).intents.map((x) => x.tool)).toEqual(['track_mute']);
  });

  it('project=all is the DB rows only, flagged as a separate seq space', async () => {
    const r = await get(port, '/api/v1/intents?project=all');
    const data = r.body.data as { intents: Array<Record<string, unknown>>; separateSeqSpace?: { coreProjectRef: string } };
    expect(data.intents.map((x) => x.tool)).toEqual(['list_projects']);
    expect(data.separateSeqSpace?.coreProjectRef).toBe(REF);
    expect((db.prepare('SELECT count(*) AS n FROM session_intents').get() as { n: number }).n).toBe(1);
  });

  it('whoami reports the song log as durable', async () => {
    const r = await get(port, '/api/v1/whoami');
    expect((r.body.data as { intentLogDurable: boolean }).intentLogDurable).toBe(true);
  });

  it('headless: when the song log refused (listening mode), project=current still lists the intents, unstored', async () => {
    const log = IntentLog.getInstance();
    refuseNext = 'TRIAL_METHOD_REFUSED';
    log.end(log.begin({ projectId: REF, actor: LOCAL_OWNER_ACTOR, tool: 'listened', params: {}, status: 'pending' }), { status: 'applied', eventTypes: [] });
    await sink.flush();
    log.end(log.begin({ projectId: REF, actor: LOCAL_OWNER_ACTOR, tool: 'after_refusal', params: {}, status: 'pending' }), { status: 'applied', eventTypes: [] });
    const r = await get(port, '/api/v1/intents?project=current');
    const data = r.body.data as { intents: Array<Record<string, unknown>>; durable: boolean };
    expect(data.durable).toBe(false);
    const unstored = data.intents.filter((x) => x.unstored === true).map((x) => [x.tool, x.seq ?? null]);
    // The earlier queued `track_mute` went out in the refused batch too.
    expect(unstored).toEqual([
      ['track_mute', null],
      ['listened', null],
      ['after_refusal', null],
    ]);
    expect((db.prepare('SELECT count(*) AS n FROM session_intents').get() as { n: number }).n).toBe(1);
  });
});
