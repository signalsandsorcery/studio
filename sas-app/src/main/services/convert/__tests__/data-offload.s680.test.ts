/**
 * @jest-environment node
 *
 * S-680 part 2: the plan's large-value offload (convert/data-offload.ts) is the live app's S-655 offload
 * (core-data-blobs.ts offloadLargeFields) exactly: the same thresholds, the same value, the same parts in the same
 * order, each under the ref the core's data.put gives it. And the plan path: with `dataPut` the parts ride
 * `convert.putData` ahead of the value; without it, a value over 1 MiB is reported (stage B drops it today).
 * Synthetic values and fixture only.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import Database from 'better-sqlite3';
import Ajv2020 from 'ajv/dist/2020';
import planSchema from '../../../../shared/convert/convert-plan-1.schema.json';
import { buildV1Fixture, type V1Fixture } from './helpers/generated-v1-a4';
import { ReadonlyLegacyStore } from '../readonly-store';
import { BLOB_CHUNK_CHARS, dataRefOf, OFFLOAD_FIELD_BYTES, OFFLOAD_VALUE_BYTES, planOffload } from '../data-offload';
import * as live from '../../core-data-blobs';
import { buildConvertPlan, DATA_OVER_LIMIT, PLAN_DATA_PUT, type BuiltPlan } from '../plan-builder';
import { failsOnWindows } from '../../../../test/helpers/not-on-windows';

const itConverts = failsOnWindows('the plan takes only paths that begin with /');

jest.setTimeout(60_000);

/** A base64 string of `n` characters, distinct per seed. */
function b64(n: number, seed: number): string {
  let s = '';
  let i = 0;
  while (s.length < n) s += createHash('sha256').update(`${seed}:${i++}`).digest('base64').replace(/=/g, '');
  return s.slice(0, n - (n % 4));
}

/** The live offload with a port that puts nothing and answers the core's ref. */
async function liveOffload(v: unknown): Promise<{ value: unknown; puts: string[] }> {
  live._clearBlobCacheForTests();
  const puts: string[] = [];
  const port: live.CoreBlobPort = {
    dataPut: async (value: unknown) => {
      puts.push(value as string);
      return { ok: true, data: { ref: dataRefOf(value as string), blobs: [], ids: [], warnings: [] } as never };
    },
    dataGet: async () => ({ ok: false, errorCode: 'X', error: 'not used', retryable: false }),
  };
  const r = await live.offloadLargeFields(v, port);
  if (!r.ok) throw new Error(r.error);
  return { value: r.data, puts };
}

describe('the plan offload is the live offload', () => {
  it('the same thresholds', () => {
    expect([OFFLOAD_VALUE_BYTES, OFFLOAD_FIELD_BYTES, BLOB_CHUNK_CHARS]).toEqual([live.OFFLOAD_VALUE_BYTES, live.OFFLOAD_FIELD_BYTES, live.BLOB_CHUNK_CHARS]);
  });

  const big = b64(300 * 1024, 1);
  const huge = b64(BLOB_CHUNK_CHARS * 2 + 1000, 2);
  const VALUES: Array<[string, unknown]> = [
    ['a small value is unchanged', { history: [{ name: 'x', state: b64(1024, 3) }] }],
    ['a sound history of whole states (one shared twice)', { version: 1, entries: [{ name: 'a', state: big }, { name: 'b', state: b64(300 * 1024, 4) }, { name: 'c', state: big }], cursor: 2 }],
    ['a state over one chunk is split', { entries: [{ state: huge }, { state: b64(80 * 1024, 5) }] }],
    ['a long string that is not base64 stays inline', { lyrics: 'la '.repeat(200 * 1024), state: b64(70 * 1024, 6) }],
    ['a caller look-alike is escaped', { $blob: 'data/' + '0'.repeat(64) + '.json', enc: 'base64' }],
  ];
  it.each(VALUES)('%s', async (_n, v) => {
    const mine = planOffload(v);
    const theirs = await liveOffload(v);
    expect(mine.value).toEqual(theirs.value);
    expect(mine.parts.map((p) => p.part)).toEqual(theirs.puts);
    for (const p of mine.parts) expect(p.ref).toBe(dataRefOf(p.part));
    expect(Buffer.byteLength(JSON.stringify(mine.value))).toBeLessThan(1 << 20);
  });

  it("a part's ref is the sha-256 of its compact JSON (what the core's data.put stores)", () => {
    expect(dataRefOf('QUJD')).toBe(`data/${createHash('sha256').update('"QUJD"').digest('hex')}.json`);
  });
});

describe('the plan path', () => {
  let fx: V1Fixture;
  let scratch: string;
  let store: ReadonlyLegacyStore;
  const SYNTH = 'sas-synth-plugin';
  const state = b64(400 * 1024, 7);
  const history = { version: 1, entries: [{ name: 'a', state }, { name: 'b', state: b64(400 * 1024, 8) }, { name: 'c', state: b64(400 * 1024, 9) }] };

  beforeAll(async () => {
    fx = await buildV1Fixture('s680-data');
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's680-data-')));
    const snap = path.join(scratch, 'snapshot.sqlite');
    const ro = new Database(fx.dbPath, { readonly: true, fileMustExist: true });
    ro.prepare('VACUUM INTO ?').run(snap);
    ro.close();
    const c = new Database(snap);
    c.pragma('journal_mode = DELETE');
    c.prepare(`INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value) VALUES ('pd-hist', ?, ?, 'scene', ?, ?, ?)`).run(SYNTH, fx.projectId, fx.ids.sceneA, `track:${fx.ids.midiTrack}:soundHistory`, JSON.stringify(history));
    // a second history sharing one state with the first (one part, put once, named by both values)
    c.prepare(`INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value) VALUES ('pd-hist2', ?, ?, 'scene', ?, ?, ?)`).run(SYNTH, fx.projectId, fx.ids.sceneB, `track:${fx.ids.padTrack}:soundHistory`, JSON.stringify({ version: 1, entries: [{ name: 'a', state }, { name: 'z', state: b64(400 * 1024, 10) }] }));
    c.close();
    store = new ReadonlyLegacyStore(snap);
  });
  afterAll(() => {
    store.close();
    fx.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  const build = (dataPut: boolean): BuiltPlan =>
    buildConvertPlan({ store, projectId: fx.projectId, runId: '4'.repeat(32), snapshotSha: 'e'.repeat(64), takenAt: 'x', edit: null, clones: new Map(), instrumentView: { instrumentIds: new Set<string>(), instrumentNames: new Set<string>() }, protectedRoots: [fx.userData], dataPut });
  const historyIntent = (p: BuiltPlan): number => p.plan.intents.findIndex((i) => i.command === 'entity.setData' && String(i.params.key).endsWith('soundHistory'));

  it('off (today): the value goes as it is and stage A reports it over the limit', () => {
    const p = build(false);
    expect(historyIntent(p)).toBeGreaterThanOrEqual(0);
    expect(p.plan.intents.some((i) => i.command === PLAN_DATA_PUT)).toBe(false);
    expect(p.report.notCarried.find((d) => d.what === DATA_OVER_LIMIT)?.detail).toBe('soundHistory');
  });

  it('on: each part is put first (convert.putData), then the value names them, under 1 MiB', () => {
    const p = build(true);
    const at = historyIntent(p);
    const puts = p.plan.intents.map((i, n) => [i, n] as const).filter(([i]) => i.command === PLAN_DATA_PUT);
    expect(puts).toHaveLength(4); // 3 + 1: the shared state is put once
    // the first value's three parts come before it (the second value's own part before the second; pinned below)
    for (const [, n] of puts.slice(0, 3)) expect(n).toBeLessThan(at);
    const ref = (p.plan.intents[at]?.params.ref as { $data: string }).$data;
    const stored = JSON.parse((p.blobs.get(ref) as Buffer).toString('utf8')) as { entries: Array<{ state: { $blob: string } }> };
    expect(stored.entries[0]?.state).toEqual({ $blob: dataRefOf(state), enc: 'base64' });
    expect((p.blobs.get(ref) as Buffer).length).toBeLessThan(1 << 20);
    const partBlob = (puts[0]?.[0].params.value as { $data: string }).$data;
    expect(JSON.parse((p.blobs.get(partBlob) as Buffer).toString('utf8'))).toBe(state);
    expect(p.report.notCarried.some((d) => d.what === DATA_OVER_LIMIT)).toBe(false);
  });

  it('S-685 red team: every convert.putData comes before every entity.setData whose value names its part', () => {
    const p = build(true);
    const putAt = new Map<string, number>();
    p.plan.intents.forEach((i, n) => {
      if (i.command !== PLAN_DATA_PUT) return;
      const part = JSON.parse((p.blobs.get((i.params.value as { $data: string }).$data) as Buffer).toString('utf8')) as string;
      putAt.set(dataRefOf(part), n);
    });
    let named = 0;
    p.plan.intents.forEach((i, n) => {
      if (i.command !== 'entity.setData') return;
      const text = (p.blobs.get((i.params.ref as { $data: string }).$data) as Buffer).toString('utf8');
      for (const m of text.matchAll(/data\/[0-9a-f]{64}\.json/g)) {
        named += 1;
        expect(putAt.get(m[0])).toBeDefined();
        expect(putAt.get(m[0]) as number).toBeLessThan(n);
      }
    });
    expect(named).toBe(5);
  });

  itConverts("S-685: the plan with its putData parts validates against the core's schema (exactly {value: $data}, top level)", () => {
    const p = build(true);
    expect(new Ajv2020({ strict: false, allErrors: true }).compile(planSchema)(JSON.parse(JSON.stringify(p.plan)))).toBe(true);
    for (const i of p.plan.intents.filter((x) => x.command === PLAN_DATA_PUT)) expect(Object.keys(i.params)).toEqual(['value']);
    expect(p.plan.intents.some((i) => i.command === 'intent.batch' && JSON.stringify(i.params).includes(PLAN_DATA_PUT))).toBe(false);
  });
});
