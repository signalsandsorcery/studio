/**
 * @jest-environment node
 *
 * S-710: arrangement and variant names in the copy. v1 `arrangements.name` (the doc's `name`) and
 * `arrangement_variants.name` are free text (default 'Arrangement'; variants unnamed until renamed), but an agent,
 * a rename or a cloud import can put an id there. The copy names them by the S-695 rule (entityDisplayName): no whole
 * id, embedded scene ids read as the scene's copy name, any other embedded id gives `Arrangement N` / `Variant N`.
 * A name that still holds an id refuses the run in stage A (nameLeaks), before sas-convert T15. Synthetic fixture only.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import type { ArrangementDoc } from '@signalsandsorcery/arranger-contract';
import { buildV1Fixture, type V1Fixture } from './helpers/generated-v1-a4';
import { ReadonlyLegacyStore } from '../readonly-store';
import { clonePass } from '../clone-pass';
import {
  arrangementDisplayName,
  buildConvertPlan,
  collectCloneRequests,
  entityDisplayName,
  nameArrangementDoc,
  nameLeaks,
  NAME_HOLDS_ID,
  planLegacyIdList,
  sceneDisplayName,
  type BuiltPlan,
  type Intent,
} from '../plan-builder';

jest.setTimeout(60_000);

const A1 = '0d0d0d0d-0000-4000-8000-0000000000a1';
const A2 = '0d0d0d0d-0000-4000-8000-0000000000a2';
const A3 = '0d0d0d0d-0000-4000-8000-0000000000a3';
const A4 = '0d0d0d0d-0000-4000-8000-0000000000a4';
const A5 = '0d0d0d0d-0000-4000-8000-0000000000a5';
const V1 = '0e0e0e0e-0000-4000-8000-0000000000b1';
const V2 = '0e0e0e0e-0000-4000-8000-0000000000b2';
const V3 = '0e0e0e0e-0000-4000-8000-0000000000b3';
const V4 = '0e0e0e0e-0000-4000-8000-0000000000b4';
const V5 = '0e0e0e0e-0000-4000-8000-0000000000b5';
const V6 = '0e0e0e0e-0000-4000-8000-0000000000b6';
const GONE = '0f0f0f0f-0000-4000-8000-0000000000ff';
const SCENE = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
const LONG = `${'a'.repeat(254)}\u{1F3B5}\u{1F3B5}`; // 254 + 4 + 4 UTF-8 bytes: cut to the 254 a's

describe('S-710 arrangementDisplayName (the S-695 rule, Arrangement N)', () => {
  const scenes = new Map([[SCENE.replace(/-/g, ''), 'Verse']]);
  it('a normal name is kept (cleaned)', () => {
    expect(arrangementDisplayName({ id: A1, name: 'Album cut' }, 1)).toBe('Album cut');
    expect(arrangementDisplayName({ id: A1, name: '  Radio\u0007 edit ' }, 1)).toBe('Radio edit');
  });
  it('its own id, another whole id, 32 hex, or upper case -> Arrangement N', () => {
    expect(arrangementDisplayName({ id: A1, name: A1 }, 1)).toBe('Arrangement 1');
    expect(arrangementDisplayName({ id: A1, name: A1.toUpperCase() }, 2)).toBe('Arrangement 2');
    expect(arrangementDisplayName({ id: A1, name: GONE }, 3)).toBe('Arrangement 3');
    expect(arrangementDisplayName({ id: A1, name: GONE.replace(/-/g, '') }, 4)).toBe('Arrangement 4');
  });
  it('empty, whitespace or control-only -> Arrangement N', () => {
    expect(arrangementDisplayName({ id: A1, name: '' }, 5)).toBe('Arrangement 5');
    expect(arrangementDisplayName({ id: A1, name: ' \u0001 ' }, 5)).toBe('Arrangement 5');
    expect(arrangementDisplayName({ id: A1, name: null }, 5)).toBe('Arrangement 5');
  });
  it('an embedded scene id reads as the scene name; any other embedded id -> Arrangement N', () => {
    expect(arrangementDisplayName({ id: A1, name: `${SCENE} mix` }, 1, scenes)).toBe('Verse mix');
    expect(arrangementDisplayName({ id: A1, name: `${SCENE.toUpperCase().replace(/-/g, '')} mix` }, 1, scenes)).toBe('Verse mix');
    expect(arrangementDisplayName({ id: A1, name: `${GONE} mix` }, 6, scenes)).toBe('Arrangement 6');
    expect(arrangementDisplayName({ id: A1, name: `${SCENE} mix` }, 7)).toBe('Arrangement 7');
  });
  it('a 16-digit stamp is a name, not an id', () => {
    expect(arrangementDisplayName({ id: A1, name: '2026111812000000' }, 1)).toBe('2026111812000000');
  });
  it('a long unicode name is cut on whole code points within 256 bytes', () => {
    const out = arrangementDisplayName({ id: A1, name: LONG }, 1);
    expect(out).toBe('a'.repeat(254));
    expect(arrangementDisplayName({ id: A1, name: `${'a'.repeat(252)}\u{1F3B5}x` }, 1)).toBe(`${'a'.repeat(252)}\u{1F3B5}`);
  });
  it('scenes still name by the same rule (S-695 unchanged)', () => {
    expect(sceneDisplayName({ id: SCENE, name: SCENE, display_name: 'Intro' }, 'Scene 1')).toBe('Intro');
    expect(entityDisplayName(SCENE, [null, SCENE], 'Scene 1')).toBe('Scene 1');
  });
});

describe('S-710 nameArrangementDoc (doc and variant names, Variant N in play order)', () => {
  const doc = (): ArrangementDoc =>
    ({
      schema: 'sas-arrangement/1',
      id: A1,
      projectId: 'p',
      name: A1,
      instances: {
        i2: { id: 'i2', orderKey: 'a1', variantId: V2 },
        i1: { id: 'i1', orderKey: 'a0', variantId: V1 },
        i3: { id: 'i3', orderKey: 'a2', variantId: V1 },
        i4: { id: 'i4', orderKey: 'a3', variantId: V3 },
      },
      variants: {
        [V1]: { id: V1, sceneId: SCENE, lengthBars: 4, newLayers: 'on', layers: {}, name: V1 },
        [V2]: { id: V2, sceneId: SCENE, lengthBars: 4, newLayers: 'on', layers: {}, name: 'Big drop' },
        [V3]: { id: V3, sceneId: SCENE, lengthBars: 4, newLayers: 'on', layers: {} },
        [V5]: { id: V5, sceneId: SCENE, lengthBars: 4, newLayers: 'on', layers: {}, name: `${SCENE} alt` },
        [V4]: { id: V4, sceneId: SCENE, lengthBars: 4, newLayers: 'on', layers: {}, name: '' },
        [V6]: { id: V6, sceneId: SCENE, lengthBars: 4, newLayers: 'on', layers: {}, name: `${GONE} (copy)` },
      },
    }) as unknown as ArrangementDoc;

  it('names the doc and every named variant; an unnamed variant stays unnamed', () => {
    const d = doc();
    const names = nameArrangementDoc(d, 3, new Map([[SCENE.replace(/-/g, ''), 'Verse']]));
    const v = d.variants as unknown as Record<string, { name?: string }>;
    expect(d.name).toBe('Arrangement 3');
    // play order: V1 (a0), V2 (a1), V3 (a3, unnamed); then unplaced by id: V4, V5, V6
    expect(v[V1]?.name).toBe('Variant 1');
    expect(v[V2]?.name).toBe('Big drop');
    expect('name' in (v[V3] as object)).toBe(false);
    expect(v[V4]?.name).toBe('Variant 4');
    expect(v[V5]?.name).toBe('Verse alt');
    expect(v[V6]?.name).toBe('Variant 6');
    expect(names).toEqual([
      { what: 'arrangement 3', name: 'Arrangement 3' },
      { what: 'arrangement 3 variant 1', name: 'Variant 1' },
      { what: 'arrangement 3 variant 2', name: 'Big drop' },
      { what: 'arrangement 3 variant 4', name: 'Variant 4' },
      { what: 'arrangement 3 variant 5', name: 'Verse alt' },
      { what: 'arrangement 3 variant 6', name: 'Variant 6' },
    ]);
  });

  it('instance labels (red team MEDIUM): ids dropped (the scene name shows), embedded scene id resolved, normal kept', () => {
    const d = doc();
    const inst = d.instances as unknown as Record<string, { label?: string }>;
    (inst.i1 as { label?: string }).label = `${A2} take`; // a lower-case legacy uuid
    (inst.i2 as { label?: string }).label = A1.toUpperCase(); // an upper-case one
    (inst.i3 as { label?: string }).label = `${SCENE} again`;
    (inst.i4 as { label?: string }).label = '';
    const names = nameArrangementDoc(d, 1, new Map([[SCENE.replace(/-/g, ''), 'Verse']]));
    expect('label' in (inst.i1 as object)).toBe(false);
    expect('label' in (inst.i2 as object)).toBe(false);
    expect(inst.i3?.label).toBe('Verse again');
    expect('label' in (inst.i4 as object)).toBe(false);
    expect(names.filter((x) => x.what.includes('instance'))).toEqual([{ what: 'arrangement 1 instance 3', name: 'Verse again' }]);
    const keep = doc();
    ((keep.instances as unknown as Record<string, { label?: string }>).i1 as { label?: string }).label = '  Chorus 2 ';
    nameArrangementDoc(keep, 1, new Map());
    expect((keep.instances as unknown as Record<string, { label?: string }>).i1?.label).toBe('Chorus 2');
  });

  it('is deterministic: the same doc in any key order gives the same names', () => {
    const a = doc();
    const b = doc();
    const flip = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).reverse()) as T;
    (b as { instances: object }).instances = flip(b.instances);
    (b as { variants: object }).variants = flip(b.variants);
    const m = new Map([[SCENE.replace(/-/g, ''), 'Verse']]);
    nameArrangementDoc(a, 1, m);
    nameArrangementDoc(b, 1, m);
    expect(JSON.stringify(Object.entries(a.variants).sort())).toBe(JSON.stringify(Object.entries(b.variants).sort()));
  });
});

describe('S-710 nameLeaks (the stage-A name assert)', () => {
  it('flags a uuid (dashed or 32 hex, any case) or a legacy id in any name, by place only', () => {
    const leaks = nameLeaks(
      [
        { what: 'scene 1', name: 'Verse' },
        { what: 'arrangement 1', name: `x ${GONE.toUpperCase()}` },
        { what: 'arrangement 1 variant 2', name: `x${GONE.replace(/-/g, '')}` },
        { what: 'arrangement 2', name: 'song LEGACY-proj-77 b' },
        { what: 'arrangement 3', name: '2026111812000000' },
      ],
      ['legacy-proj-77']
    );
    expect(leaks).toEqual(['arrangement 1', 'arrangement 1 variant 2', 'arrangement 2']);
  });
  it('planLegacyIdList is what T15 gets: 8-128 printable bytes, distinct, sorted', () => {
    expect(planLegacyIdList(['Verse', 'zz-legacy-01', 'zz-legacy-01', 'a'.repeat(129), 'has space1', A1])).toEqual([A1, 'zz-legacy-01']);
  });
  it('clean names give none', () => {
    expect(nameLeaks([{ what: 'a', name: 'Arrangement 1' }, { what: 'b', name: 'Variant 2' }], [A1, V1])).toEqual([]);
  });
});

describe('S-710 arrangement and variant names from a v1 DB', () => {
  let fx: V1Fixture;
  let scratch: string;
  let snap: string;

  const build = async (tag: string): Promise<BuiltPlan> => {
    const store = new ReadonlyLegacyStore(snap);
    try {
      const run = path.join(scratch, `run-${tag}`);
      fs.mkdirSync(run);
      const clones = await clonePass(collectCloneRequests(store, fx.projectId, { userData: fx.userData }), run);
      return buildConvertPlan({
        store,
        projectId: fx.projectId,
        runId: '7'.repeat(32),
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
  const docs = (p: BuiltPlan): Array<{ name: string; variants: Record<string, { name?: string; sceneId: string }> }> =>
    p.plan.intents
      .filter((i: Intent) => i.command === 'arrangement.insert')
      .map((i) => JSON.parse((p.blobs.get((i.params.doc as { $arrangementDoc: string }).$arrangementDoc) as Buffer).toString('utf8')));

  beforeAll(async () => {
    fx = await buildV1Fixture('s710');
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's710-')));
    snap = path.join(scratch, 'snapshot.sqlite');
    const ro = new Database(fx.dbPath, { readonly: true, fileMustExist: true });
    ro.prepare('VACUUM INTO ?').run(snap);
    ro.close();
    const c = new Database(snap);
    c.pragma('journal_mode = DELETE');
    // the fixture's own arrangement ('Song') first; then one per name case, in created_at order
    c.prepare(`UPDATE arrangements SET created_at = '2026-01-01 00:00:00' WHERE id = ?`).run(fx.ids.arrangement);
    const arr = c.prepare(`INSERT INTO arrangements (id, project_id, name, created_at) VALUES (?, ?, ?, ?)`);
    arr.run(A1, fx.projectId, A1, '2026-01-02 00:00:00');
    arr.run(A2, fx.projectId, `${fx.ids.sceneA.toUpperCase()} mix`, '2026-01-03 00:00:00');
    arr.run(A3, fx.projectId, GONE.replace(/-/g, ''), '2026-01-04 00:00:00');
    arr.run(A4, fx.projectId, LONG, '2026-01-05 00:00:00');
    arr.run(A5, fx.projectId, '', '2026-01-06 00:00:00');
    const v = c.prepare(`INSERT INTO arrangement_variants (arrangement_id, id, project_id, scene_id, name, length_bars, new_layers, in_library) VALUES (?, ?, ?, ?, ?, 4, 'on', 0)`);
    const inst = c.prepare(`INSERT INTO arrangement_instances (arrangement_id, id, project_id, order_key, variant_id) VALUES (?, ?, ?, ?, ?)`);
    v.run(A1, V1, fx.projectId, fx.ids.sceneA, V1);
    v.run(A1, V2, fx.projectId, fx.ids.sceneB, `${fx.ids.sceneB} alt`);
    v.run(A1, V3, fx.projectId, fx.ids.sceneA, 'Breakdown');
    v.run(A1, V4, fx.projectId, fx.ids.sceneA, null);
    v.run(A1, V5, fx.projectId, fx.ids.sceneB, `${GONE} (copy)`);
    v.run(A1, V6, fx.projectId, fx.ids.sceneB, '');
    inst.run(A1, 'i1', fx.projectId, 'a0', V1);
    inst.run(A1, 'i2', fx.projectId, 'a1', V2);
    inst.run(A1, 'i3', fx.projectId, 'a2', V3);
    inst.run(A1, 'i4', fx.projectId, 'a3', V4);
    const label = c.prepare(`UPDATE arrangement_instances SET label = ? WHERE arrangement_id = ? AND id = ?`);
    label.run(`${A2} take`, A1, 'i1');
    label.run(`${fx.ids.sceneA.toUpperCase()} again`, A1, 'i2');
    label.run('Chorus 2', A1, 'i3');
    label.run('', A1, 'i4');
    c.close();
  });
  afterAll(() => {
    fx.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  it('arrangement names: normal kept, own id / 32 hex / empty -> Arrangement N, embedded scene id -> its name, unicode cut', async () => {
    const p = await build('a');
    expect(docs(p).map((d) => d.name)).toEqual(['Song', 'Arrangement 2', 'Verse mix', 'Arrangement 4', 'a'.repeat(254), 'Arrangement 6']);
    expect(p.report.carried.arrangements).toBe(6);
  });

  it('variant names: id -> Variant N, embedded scene id -> its name, foreign id / empty -> Variant N, unnamed stays unnamed', async () => {
    const p = await build('v');
    const d = docs(p)[1] as { variants: Record<string, { name?: string; sceneId: string }> };
    // variant ids are kept in the copy (only scene/track ids inside are remapped)
    expect(Object.fromEntries(Object.entries(d.variants).map(([id, x]) => [id, x.name ?? null]))).toEqual({
      [V1]: 'Variant 1',
      [V2]: 'Chorus alt',
      [V3]: 'Breakdown',
      [V4]: null,
      [V5]: 'Variant 5',
      [V6]: 'Variant 6',
    });
  });

  it('instance labels: a legacy id is dropped, an embedded scene id resolved, a normal one kept, an empty one dropped', async () => {
    const p = await build('l');
    const d = docs(p)[1] as unknown as { instances: Record<string, { label?: string }> };
    expect(Object.fromEntries(Object.entries(d.instances).map(([id, x]) => [id, x.label ?? null]))).toEqual({ i1: null, i2: 'Verse again', i3: 'Chorus 2', i4: null });
  });

  it('a legacy id shorter than T15 scans for (red team LOW) refuses nothing', async () => {
    const c = new Database(snap);
    c.prepare(`UPDATE projects SET document_id = 'Verse' WHERE id = ?`).run(fx.projectId);
    c.close();
    const p = await build('short');
    expect(p.plan.legacyIds).not.toContain('Verse');
    expect(docs(p)[2]?.name).toBe('Verse mix');
  });

  it('no legacy id reaches any intent, blob or report byte', async () => {
    const p = await build('t15');
    const ids = [fx.ids.arrangement, fx.ids.sceneA, fx.ids.sceneB, A1, A2, A3, A4, A5, GONE];
    const keys = ids.flatMap((x) => [x.toLowerCase(), x.toLowerCase().replace(/-/g, '')]);
    const texts: Array<[string, string]> = [
      ['intents', JSON.stringify(p.plan.intents)],
      ['report', JSON.stringify(p.report)],
      ...[...p.blobs.entries()].map(([sha, b]): [string, string] => [`blob ${sha}`, b.toString('utf8')]),
    ];
    for (const [what, text] of texts) {
      const low = text.toLowerCase();
      for (const k of keys) expect({ what, k, hit: low.includes(k) }).toEqual({ what, k, hit: false });
    }
  });

  it('the stage-A assert refuses a name that still holds an id (message names the place, never the id)', async () => {
    // a scene whose only usable name holds a legacy non-uuid id the rule cannot see: the assert must catch it
    const c = new Database(snap);
    c.prepare(`UPDATE projects SET document_id = 'doc-legacy-0042' WHERE id = ?`).run(fx.projectId);
    c.prepare(`UPDATE arrangements SET name = 'take doc-legacy-0042' WHERE id = ?`).run(A3);
    c.prepare(`UPDATE arrangement_instances SET label = 'DOC-LEGACY-0042 cut' WHERE arrangement_id = ? AND id = 'i3'`).run(A1);
    c.close();
    let msg = '';
    try {
      await build('leak');
    } catch (e: unknown) {
      msg = e instanceof Error ? e.message : String(e);
    }
    expect(msg).toBe(`${NAME_HOLDS_ID}: arrangement 2 instance 3, arrangement 4`);
    expect(msg.toLowerCase()).not.toContain('doc-legacy-0042');
  });
});
