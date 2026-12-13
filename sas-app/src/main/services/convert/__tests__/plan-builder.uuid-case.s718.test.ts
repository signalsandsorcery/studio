/**
 * @jest-environment node
 *
 * S-718: upper- and mixed-case legacy uuids in arrangement-doc strings. Two parts:
 *   (a) the generic remap (remapDeep) matches a dashed uuid in any letter case. The table is keyed in lower case, so
 *       every case of one legacy id maps to the same fresh id; the fresh id is lower case (freshId); a uuid not in the
 *       table is left exactly as written (dangling), as before.
 *   (b) the backstop: before the plan is returned, every carried arrangement document is scanned for any of the
 *       plan's legacy ids, case ignored (what sas-convert T15 refuses in stage B). A hit refuses the run in stage A,
 *       naming the arrangement and its top-level field, never the id.
 * Synthetic fixture only.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import { buildV1Fixture, type V1Fixture } from './helpers/generated-v1-a4';
import { ReadonlyLegacyStore } from '../readonly-store';
import { clonePass } from '../clone-pass';
import { emptyScanReport, freshId, KEY_CASE_COLLISION, remapDeep, RemapKeyCollision, RemapTable } from '../id-remap';
import { buildConvertPlan, collectCloneRequests, docLeaks, DOC_HOLDS_ID, NAME_HOLDS_ID, type BuiltPlan, type Intent } from '../plan-builder';

jest.setTimeout(60_000);

const RUN = '7'.repeat(32);
const S = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
const T = '0c0c0c0c-aaaa-4bbb-8ccc-0000000000d1';
const GONE = '0f0f0f0f-abcd-4000-8000-0000000000ff';
const DOCID = '0d0c0d0c-abcd-4ef0-8abc-00000000dead';
/** Alternating case: 'ab12cd' -> 'Ab12Cd'. */
const mixed = (s: string): string => [...s].map((c, i) => (i % 2 === 0 ? c.toUpperCase() : c.toLowerCase())).join('');
/** A nested value by its keys. */
const at = (o: unknown, ...ks: string[]): unknown => ks.reduce<unknown>((v, k) => (v as Record<string, unknown>)[k], o);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

describe('S-718 (a) remapDeep: a legacy uuid in any letter case', () => {
  const table = (): RemapTable => {
    const t = new RemapTable(RUN);
    t.add('scene', S);
    t.add('track', T);
    return t;
  };

  it('upper, mixed and lower case of one id map to the same fresh id, in lower case', () => {
    const rep = emptyScanReport();
    const out = remapDeep({ a: S, b: S.toUpperCase(), c: mixed(S), d: `x ${S.toUpperCase()} y ${S}` }, table(), rep) as Record<string, string>;
    const fresh = freshId(RUN, 'scene', S);
    expect(out).toEqual({ a: fresh, b: fresh, c: fresh, d: `x ${fresh} y ${fresh}` });
    expect(fresh).toBe(fresh.toLowerCase());
    expect(rep).toEqual({ replaced: 5, dangling: 0, opaque: [] });
  });

  it('object keys and array items in any case are remapped', () => {
    const rep = emptyScanReport();
    const out = remapDeep({ [T.toUpperCase()]: [mixed(S)], nested: { [`track:${mixed(T)}:fx`]: 1 } }, table(), rep);
    expect(out).toEqual({ [freshId(RUN, 'track', T)]: [freshId(RUN, 'scene', S)], nested: { [`track:${freshId(RUN, 'track', T)}:fx`]: 1 } });
  });

  it('a table entry added in upper case is found in lower case, and keeps its fresh id (first add wins)', () => {
    const t = new RemapTable(RUN);
    const id = t.add('scene', S.toUpperCase());
    expect(t.add('scene', S)).toBe(id);
    expect(remapDeep(S, t, emptyScanReport())).toBe(id);
  });

  it('a uuid not in the table is left exactly as written and counted (dangling), in any case', () => {
    const rep = emptyScanReport();
    expect(remapDeep(`a ${GONE.toUpperCase()} b ${mixed(GONE)}`, table(), rep)).toBe(`a ${GONE.toUpperCase()} b ${mixed(GONE)}`);
    expect(rep).toEqual({ replaced: 0, dangling: 2, opaque: [] });
  });

  it('a long base64-like value holding an upper-case uuid is scanned, not skipped as opaque', () => {
    const rep = emptyScanReport();
    const v = `${'A'.repeat(64)}${S.toUpperCase()}`;
    expect(remapDeep({ k: v }, table(), rep)).toEqual({ k: `${'A'.repeat(64)}${freshId(RUN, 'scene', S)}` });
    expect(rep.opaque).toEqual([]);
    const plain = emptyScanReport();
    remapDeep({ k: 'A'.repeat(64) }, table(), plain);
    expect(plain.opaque).toEqual(['/k']);
  });
});

describe('S-718 AMEND: two keys that differ only by letter case are refused, never merged', () => {
  const table = (): RemapTable => {
    const t = new RemapTable(RUN);
    t.add('scene', S);
    t.add('track', T);
    return t;
  };
  const thrown = (f: () => unknown): Error => {
    try {
      f();
    } catch (e: unknown) {
      return e as Error;
    }
    throw new Error('did not throw');
  };

  it('at the root and nested: a place-only refusal (the pointer names no id)', () => {
    const root = thrown(() => remapDeep({ [S]: 1, [S.toUpperCase()]: 2 }, table(), emptyScanReport()));
    expect(root).toBeInstanceOf(RemapKeyCollision);
    expect(root.message).toBe(`${KEY_CASE_COLLISION}: /`);
    const nested = thrown(() => remapDeep({ layers: { [T]: { gain: 1 } }, x: { [S]: { [`track:${mixed(T)}`]: 1, [`track:${T}`]: 2 } } }, table(), emptyScanReport()));
    expect(nested.message).toBe(`${KEY_CASE_COLLISION}: /x/<id>`);
    expect(nested.message.match(UUID)).toBeNull();
  });

  it('a pointer segment holding a legacy id (any case) or 32 hex is redacted', () => {
    const t = table();
    t.add('bus', 'bus:legacy-plain-77');
    const e = thrown(() => remapDeep({ 'BUS:LEGACY-PLAIN-77': { [S.replace(/-/g, '')]: { [S]: 1, [mixed(S)]: 2 } } }, t, emptyScanReport()));
    expect(e.message).toBe(`${KEY_CASE_COLLISION}: /<id>/<id>`);
  });

  it('a key already equal to the fresh id of another key is refused too (no merge either way)', () => {
    const e = thrown(() => remapDeep({ [freshId(RUN, 'scene', S)]: 1, [S]: 2 }, table(), emptyScanReport()));
    expect(e).toBeInstanceOf(RemapKeyCollision);
  });

  it('arrays and strings never merge: every item and every occurrence is kept', () => {
    const f = freshId(RUN, 'scene', S);
    expect(remapDeep([S, S.toUpperCase(), { [S]: 1 }, { [mixed(S)]: 2 }], table(), emptyScanReport())).toEqual([f, f, { [f]: 1 }, { [f]: 2 }]);
    expect(remapDeep({ a: `${S}|${S.toUpperCase()}` }, table(), emptyScanReport())).toEqual({ a: `${f}|${f}` });
  });

  it('distinct ids in any case stay distinct keys', () => {
    expect(Object.keys(remapDeep({ [S.toUpperCase()]: 1, [T]: 2 }, table(), emptyScanReport()) as object)).toHaveLength(2);
  });
});

describe('S-718 (b) docLeaks: the stage-A legacy-id scan of arrangement documents', () => {
  it('names the arrangement and its top-level field, never the id; any case; keys too', () => {
    const leaks = docLeaks(
      [
        { what: 'arrangement 1', doc: { name: 'Song', layout: { sceneOrder: [S.toUpperCase()] } } },
        { what: 'arrangement 2', doc: { name: 'Clean', variants: { v1: { note: 'fine' } } } },
        { what: 'arrangement 3', doc: { trackStates: { [mixed(T)]: {} }, extra: `legacy-proj-77`.toUpperCase() } },
      ],
      [S, T, 'legacy-proj-77']
    );
    expect(leaks).toEqual(['arrangement 1 (layout)', 'arrangement 3 (extra)', 'arrangement 3 (trackStates)']);
    for (const l of leaks) expect(l.match(UUID)).toBeNull();
  });

  it('a top-level field whose own name holds the id, or is not a plain word, names only the arrangement', () => {
    expect(docLeaks([{ what: 'arrangement 4', doc: { [`ref:${S}`]: 1 } }], [S])).toEqual(['arrangement 4']);
    expect(docLeaks([{ what: 'arrangement 4', doc: { 'legacyproj77x': 1 } }], ['legacyproj77x'])).toEqual(['arrangement 4']);
  });

  it('finds a legacy uuid run into other hex digits (no token boundary needed)', () => {
    expect(docLeaks([{ what: 'arrangement 5', doc: { note: `abc${S.toUpperCase()}def` } }], [S])).toEqual(['arrangement 5 (note)']);
  });

  it('a clean document, a fresh id or a uuid not in the list gives none', () => {
    const fresh = freshId(RUN, 'scene', S);
    expect(docLeaks([{ what: 'arrangement 1', doc: { layout: { sceneOrder: [fresh] }, note: GONE.toUpperCase() } }], [S, T])).toEqual([]);
    expect(docLeaks([{ what: 'arrangement 1', doc: { note: S } }], [])).toEqual([]);
  });
});

describe('S-718 upper-case legacy uuids in an arrangement doc from a v1 DB', () => {
  let fx: V1Fixture;
  let scratch: string;
  let base: string;
  let n = 0;

  /** A plan built from a copy of the base snapshot, changed by `edit` first. */
  const build = async (edit?: (c: Database.Database) => void): Promise<BuiltPlan> => {
    n += 1;
    const snap = path.join(scratch, `snapshot-${n}.sqlite`);
    fs.copyFileSync(base, snap);
    if (edit) {
      const c = new Database(snap);
      edit(c);
      c.close();
    }
    const store = new ReadonlyLegacyStore(snap);
    try {
      const run = path.join(scratch, `run-${n}`);
      fs.mkdirSync(run);
      const clones = await clonePass(collectCloneRequests(store, fx.projectId, { userData: fx.userData }), run);
      return buildConvertPlan({
        store,
        projectId: fx.projectId,
        runId: RUN,
        snapshotSha: 'f'.repeat(64),
        takenAt: '2026-11-19T00:00:00.000Z',
        edit: { schema: 'edit-json/1', tracks: [] } as never,
        clones: new Map(clones.map((x) => [x.key, x])),
        instrumentView: { instrumentIds: new Set<string>(), instrumentNames: new Set<string>() },
        protectedRoots: [fx.userData],
      });
    } finally {
      store.close();
    }
  };
  const docOf = (p: BuiltPlan): Record<string, unknown> => {
    const i = p.plan.intents.find((x: Intent) => x.command === 'arrangement.insert') as Intent;
    return JSON.parse((p.blobs.get((i.params.doc as { $arrangementDoc: string }).$arrangementDoc) as Buffer).toString('utf8')) as Record<string, unknown>;
  };
  const refusal = async (edit: (c: Database.Database) => void): Promise<string> => {
    try {
      await build(edit);
    } catch (e: unknown) {
      return e instanceof Error ? e.message : String(e);
    }
    return '';
  };

  beforeAll(async () => {
    fx = await buildV1Fixture('s718');
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's718-')));
    base = path.join(scratch, 'snapshot.sqlite');
    const ro = new Database(fx.dbPath, { readonly: true, fileMustExist: true });
    ro.prepare('VACUUM INTO ?').run(base);
    ro.close();
    const { sceneA, sceneB, midiTrack, padTrack, arrangement: A } = fx.ids;
    const c = new Database(base);
    c.pragma('journal_mode = DELETE');
    // every free-text string place of the doc, each holding a legacy uuid in upper or mixed case. The structural
    // references (variant scene_id, layer track_id, layout, trackStates and sceneGains keys) are matched exactly by
    // pruneArrangement, as v1 resolves them: an upper-case one is pruned as not carried, unchanged by S-718.
    c.prepare(`UPDATE arrangements SET extra_json = ? WHERE id = ?`).run(
      JSON.stringify({
        layout: { sceneOrder: [sceneA, mixed(sceneB)], trackOrder: { [sceneA]: [midiTrack, mixed(padTrack)], [sceneB.toUpperCase()]: [padTrack] } },
        trackStates: { [midiTrack]: { mute: true }, [padTrack.toUpperCase()]: { mute: false } },
        sceneGains: { [sceneB]: -3, [mixed(sceneA)]: -6 },
        note: `from ${sceneA.toUpperCase()} and ${sceneA} and ${mixed(sceneA)}; gone ${GONE.toUpperCase()}`,
        [`ref:${padTrack.toUpperCase()}`]: 'k',
      }),
      A
    );
    c.prepare(`INSERT INTO arrangement_variants (arrangement_id, id, project_id, scene_id, name, length_bars, new_layers, in_library, extra_json) VALUES (?, 'v00001', ?, ?, NULL, 8, 'on', 0, ?)`).run(
      A, fx.projectId, sceneA, JSON.stringify({ origin: mixed(sceneB) })
    );
    c.prepare(`INSERT INTO arrangement_instances (arrangement_id, id, project_id, order_key, variant_id, extra_json) VALUES (?, 'i00001', ?, 'a0', 'v00001', ?)`).run(
      A, fx.projectId, JSON.stringify({ source: midiTrack.toUpperCase() })
    );
    c.prepare(`INSERT INTO arrangement_variant_layers (arrangement_id, variant_id, project_id, track_id, play, treatments_json, lane_json) VALUES (?, 'v00001', ?, ?, 'on', ?, ?)`).run(
      A, fx.projectId, midiTrack, JSON.stringify([{ kind: 'x', from: sceneB.toUpperCase() }]), JSON.stringify({ source: mixed(padTrack) })
    );
    c.close();
  });
  afterAll(() => {
    fx.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  it('every legacy uuid in every doc string is remapped, each case of one id to the same fresh (lower-case) id', async () => {
    const p = await build();
    const { sceneA, sceneB, midiTrack, padTrack } = fx.ids;
    const fa = freshId(RUN, 'scene', sceneA);
    const fb = freshId(RUN, 'scene', sceneB);
    const fm = freshId(RUN, 'track', midiTrack);
    const fp = freshId(RUN, 'track', padTrack);
    // the same fresh ids the scenes and tracks themselves get in the plan
    const sceneIds = p.plan.intents.filter((i) => i.command === 'scene.insert').map((i) => JSON.stringify(i.params));
    expect(sceneIds.some((s) => s.includes(fa))).toBe(true);
    expect(sceneIds.some((s) => s.includes(fb))).toBe(true);
    const d = docOf(p);
    // structural references: exact-case ones carried, upper/mixed-case ones pruned as before (none reaches T15)
    expect(d.layout).toEqual({ sceneOrder: [fa], trackOrder: { [fa]: [fm] } });
    expect(d.trackStates).toEqual({ [fm]: { mute: true } });
    expect(d.sceneGains).toEqual({ [fb]: -3 });
    expect(d.note).toBe(`from ${fa} and ${fa} and ${fa}; gone ${GONE.toUpperCase()}`);
    expect(d[`ref:${fp}`]).toBe('k');
    expect(at(d, 'instances', 'i00001', 'source')).toBe(fm);
    expect(at(d, 'variants', 'v00001', 'origin')).toBe(fb);
    expect(at(d, 'variants', 'v00001', 'sceneId')).toBe(fa);
    expect(at(d, 'variants', 'v00001', 'layers', fm)).toMatchObject({ play: 'on', source: fp, treatments: [{ kind: 'x', from: fb }] });
    // every uuid left in the doc is a fresh id (lower case) or the one dangling reference, as written
    const text = JSON.stringify(d);
    for (const u of text.match(UUID) ?? []) expect(u === u.toLowerCase() || u === GONE.toUpperCase()).toBe(true);
    expect(p.report.scan.dangling).toBeGreaterThanOrEqual(1);
  });

  it('no legacy id, in any case, reaches any intent, blob or report byte (T15)', async () => {
    const p = await build();
    const texts: Array<[string, string]> = [
      ['intents', JSON.stringify(p.plan.intents)],
      ['report', JSON.stringify(p.report)],
      ...[...p.blobs.entries()].map(([sha, b]): [string, string] => [`blob ${sha}`, b.toString('utf8')]),
    ];
    const ids = p.plan.legacyIds.map((x) => x.toLowerCase());
    for (const [what, t] of texts) {
      const low = t.toLowerCase();
      for (const k of ids) expect({ what, k, hit: low.includes(k) }).toEqual({ what, k, hit: false });
    }
  });

  it('(b) a legacy id the remap cannot replace (the document id, any case) refuses the run in stage A, by place only', async () => {
    const msg = await refusal((c) => {
      c.prepare(`UPDATE projects SET document_id = ? WHERE id = ?`).run(DOCID, fx.projectId);
      c.prepare(`UPDATE arrangements SET extra_json = ? WHERE id = ?`).run(JSON.stringify({ note: `cloud ${mixed(DOCID)}` }), fx.ids.arrangement);
      c.prepare(`UPDATE arrangement_variants SET extra_json = ? WHERE id = 'v00001'`).run(JSON.stringify({ origin: `doc ${DOCID.toUpperCase()}` }));
    });
    expect(msg).toBe(`${DOC_HOLDS_ID}: arrangement 1 (note), arrangement 1 (variants)`);
    expect(msg.toLowerCase()).not.toContain(DOCID);
    expect(msg.match(UUID)).toBeNull();
  });

  it('AMEND: an arrangement doc whose keys differ only by case refuses the run, naming the arrangement, never the id', async () => {
    const { padTrack } = fx.ids;
    const msg = await refusal((c) => {
      c.prepare(`UPDATE arrangements SET extra_json = ? WHERE id = ?`).run(JSON.stringify({ notes: { [padTrack]: 'quiet', [padTrack.toUpperCase()]: 'loud' } }), fx.ids.arrangement);
    });
    expect(msg).toBe(`${KEY_CASE_COLLISION}: arrangement 1 /notes`);
    expect(msg.match(UUID)).toBeNull();
    const lane = await refusal((c) => {
      c.prepare(`UPDATE arrangement_variant_layers SET lane_json = ? WHERE variant_id = 'v00001'`).run(JSON.stringify({ refs: { [mixed(padTrack)]: 1, [padTrack]: 2 } }));
    });
    expect(lane).toBe(`${KEY_CASE_COLLISION}: arrangement 1 /variants/v00001/layers/<id>/refs`);
  });

  it('AMEND: two panel-data rows whose keys differ only by the case of an id refuse the run (one would replace the other)', async () => {
    const { midiTrack } = fx.ids;
    const msg = await refusal((c) => {
      const pd = c.prepare(`INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value) VALUES (?, 'sas.track-fx', ?, 'project', '', ?, ?)`);
      pd.run('pd-lo', fx.projectId, `track:${midiTrack}:externalFx`, JSON.stringify({ version: 1, fx: [] }));
      pd.run('pd-up', fx.projectId, `track:${midiTrack.toUpperCase()}:externalFx`, JSON.stringify({ version: 1, fx: [] }));
    });
    expect(msg).toBe(`${KEY_CASE_COLLISION}: panel data (two rows)`);
    expect(msg.match(UUID)).toBeNull();
  });

  it('(b) a non-uuid legacy id in a doc string refuses too; a name holding one is still the name assert (S-710)', async () => {
    const lane = await refusal((c) => {
      c.prepare(`UPDATE projects SET document_id = 'doc-legacy-0042' WHERE id = ?`).run(fx.projectId);
      c.prepare(`UPDATE arrangement_variant_layers SET lane_json = ? WHERE variant_id = 'v00001'`).run(JSON.stringify({ source: 'DOC-LEGACY-0042' }));
    });
    expect(lane).toBe(`${DOC_HOLDS_ID}: arrangement 1 (variants)`);
    expect(lane.toLowerCase()).not.toContain('doc-legacy-0042');
    const name = await refusal((c) => {
      c.prepare(`UPDATE projects SET document_id = 'doc-legacy-0042' WHERE id = ?`).run(fx.projectId);
      c.prepare(`UPDATE arrangements SET name = 'take DOC-LEGACY-0042' WHERE id = ?`).run(fx.ids.arrangement);
    });
    expect(name).toBe(`${NAME_HOLDS_ID}: arrangement 1`);
  });
});
