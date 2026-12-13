/**
 * @jest-environment node
 *
 * S-695: v1 keeps the scene's OWN id in `loop_sections.name` (the engine-join key, migration 074); the user's name is
 * `display_name` (migration 017). The copy names a scene from display_name, else a real name, else `Scene N`; it never
 * carries an id-shaped name (sas-convert verify T15 refuses legacy ids). Synthetic fixture only.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import { buildV1Fixture, type V1Fixture } from './helpers/generated-v1-a4';
import { ReadonlyLegacyStore } from '../readonly-store';
import { clonePass } from '../clone-pass';
import { buildConvertPlan, cleanName, collectCloneRequests, sceneDisplayName, sceneNames, type BuiltPlan } from '../plan-builder';

jest.setTimeout(60_000);

const ID = '0a0a0a0a-0000-4000-8000-0000000000c1';
const DUP_A = '0a0a0a0a-0000-4000-8000-0000000000d1';
const DUP_B = '0a0a0a0a-0000-4000-8000-0000000000d2';
const CLAMP = '0a0a0a0a-0000-4000-8000-0000000000d3';
const TRANS = '0a0a0a0a-0000-4000-8000-0000000000d4';
const FOREIGN = '0a0a0a0a-0000-4000-8000-0000000000d5';
const STAMP = '0a0a0a0a-0000-4000-8000-0000000000d6';
const GONE = '0b0b0b0b-0000-4000-8000-0000000000ff';

describe('S-695 sceneDisplayName', () => {
  it('display_name wins when present', () => {
    expect(sceneDisplayName({ id: ID, name: ID, display_name: 'Intro' }, 'Scene 1')).toBe('Intro');
    expect(sceneDisplayName({ id: ID, name: 'Old', display_name: '  Intro\u0007 ' }, 'Scene 1')).toBe('Intro');
  });
  it('name = id and no display_name -> the Scene N fallback', () => {
    expect(sceneDisplayName({ id: ID, name: ID, display_name: null }, 'Scene 3')).toBe('Scene 3');
    expect(sceneDisplayName({ id: ID, name: ID.toUpperCase() }, 'Scene 3')).toBe('Scene 3');
    expect(sceneDisplayName({ id: ID, name: ID, display_name: '' }, 'Scene 3')).toBe('Scene 3');
  });
  it('a uuid-like or hex id in name (not the row id) is not a name either', () => {
    expect(sceneDisplayName({ id: ID, name: '0b0b0b0b-0000-4000-8000-0000000000c2' }, 'Scene 2')).toBe('Scene 2');
    expect(sceneDisplayName({ id: ID, name: '0b0b0b0b000040008000000000000c2a' }, 'Scene 2')).toBe('Scene 2');
  });
  it('an id-shaped display_name falls through too', () => {
    expect(sceneDisplayName({ id: ID, name: 'Bridge', display_name: ID }, 'Scene 1')).toBe('Bridge');
  });
  it('a real name with no display_name is kept', () => {
    expect(sceneDisplayName({ id: ID, name: 'Verse', display_name: null }, 'Scene 1')).toBe('Verse');
    expect(sceneDisplayName({ id: ID, name: 'Verse 2 (cafe)' }, 'Scene 1')).toBe('Verse 2 (cafe)');
    expect(sceneDisplayName({ id: ID, name: null }, 'Scene 1')).toBe('Scene 1');
  });
});

describe('S-695 rework: embedded ids, hex rule, code-point truncation', () => {
  it('a 16-digit name (not a 32-hex uuid) is kept', () => {
    expect(sceneDisplayName({ id: ID, name: '2026111812000000' }, 'Scene 1')).toBe('2026111812000000');
    expect(sceneDisplayName({ id: ID, name: 'deadbeefcafef00d' }, 'Scene 1')).toBe('deadbeefcafef00d');
  });
  it("a duplicate's '<source id> (copy)' takes the source's resolved name, without recursion", () => {
    const a = '0c0c0c0c-0000-4000-8000-0000000000a1';
    const b = '0c0c0c0c-0000-4000-8000-0000000000a2';
    const m = sceneNames([
      { id: a, name: a, display_name: 'Intro' },
      { id: b, name: b },
      { id: 'c', name: 'c', display_name: `${a} (copy)` },
      { id: 'd', name: 'd', display_name: `${b.toUpperCase().replace(/-/g, '')} (copy)` },
      { id: 'e', name: 'e', display_name: `${'c'} x ${GONE} (copy)` },
      { id: 'f', name: `f`, display_name: 'f' },
    ]);
    expect([...m.values()]).toEqual(['Intro', 'Scene 2', 'Intro (copy)', 'Scene 2 (copy)', 'Scene 5', 'Scene 6']);
  });
  it('a copy of a copy uses the plain pass (no loop)', () => {
    const a = '0c0c0c0c-0000-4000-8000-0000000000b1';
    const b = '0c0c0c0c-0000-4000-8000-0000000000b2';
    const m = sceneNames([
      { id: a, name: a, display_name: `${b} (copy)` },
      { id: b, name: b, display_name: `${a} (copy)` },
    ]);
    expect([...m.values()]).toEqual(['Scene 2 (copy)', 'Scene 1 (copy)']);
  });
  it('cleanName never leaves half a surrogate pair at the byte limit', () => {
    const s = `${'a'.repeat(254)}\u{1F3B5}\u{1F3B5}`; // 254 + 4 + 4 bytes
    const out = cleanName(s);
    expect(out).toBe('a'.repeat(254));
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(256);
    expect(cleanName(`${'a'.repeat(252)}\u{1F3B5}x`)).toBe(`${'a'.repeat(252)}\u{1F3B5}`);
    expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(cleanName(`${'a'.repeat(255)}\u{1F3B5}`))).toBe(false);
  });
});

describe('S-695 scene.insert names from a v1 DB', () => {
  let fx: V1Fixture;
  let scratch: string;
  let store: ReadonlyLegacyStore;
  let p: BuiltPlan;

  beforeAll(async () => {
    fx = await buildV1Fixture('s695');
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's695-')));
    const snap = path.join(scratch, 'snapshot.sqlite');
    const ro = new Database(fx.dbPath, { readonly: true, fileMustExist: true });
    ro.prepare('VACUUM INTO ?').run(snap);
    ro.close();
    const c = new Database(snap);
    c.pragma('journal_mode = DELETE');
    // scene A: name = id, display_name set; scene B: name = id, no display_name; scene C: a real name, no display_name.
    c.prepare(`UPDATE loop_sections SET name = id, display_name = 'Intro' WHERE id = ?`).run(fx.ids.sceneA);
    c.prepare(`UPDATE loop_sections SET name = id, display_name = NULL WHERE id = ?`).run(fx.ids.sceneB);
    c.prepare(`INSERT INTO loop_sections (id, project_id, name, position, length_bars) VALUES (?, ?, 'Outro', 2, 4)`).run(ID, fx.projectId);
    // the length trigger (migration 061) came after rows like this existed; the copy clamps them, so drop it here.
    c.exec('DROP TRIGGER IF EXISTS trg_loop_sections_length_bars_insert');
    const ins = c.prepare(`INSERT INTO loop_sections (id, project_id, name, display_name, position, length_bars) VALUES (?, ?, ?, ?, ?, ?)`);
    ins.run(DUP_A, fx.projectId, DUP_A, `${fx.ids.sceneA} (copy)`, 3, 4);
    ins.run(DUP_B, fx.projectId, DUP_B, `${fx.ids.sceneB.toUpperCase()} (copy)`, 4, 4);
    ins.run(CLAMP, fx.projectId, CLAMP, `${fx.ids.sceneA.replace(/-/g, '')} (copy)`, 5, 999);
    ins.run(FOREIGN, fx.projectId, `${GONE} mix`, null, 6, 4);
    ins.run(STAMP, fx.projectId, '2026111812000000', null, 7, 4);
    ins.run(TRANS, fx.projectId, TRANS, `${fx.ids.sceneA} → ${GONE}`, 8, 4);
    c.prepare(`UPDATE loop_sections SET scene_type = 'transition', transition_from_scene_id = ?, transition_to_scene_id = ? WHERE id = ?`).run(fx.ids.sceneA, GONE, TRANS);
    c.close();
    store = new ReadonlyLegacyStore(snap);
    fs.mkdirSync(path.join(scratch, 'run'));
    const clones = await clonePass(collectCloneRequests(store, fx.projectId, { userData: fx.userData }), path.join(scratch, 'run'));
    p = buildConvertPlan({
      store,
      projectId: fx.projectId,
      runId: '6'.repeat(32),
      snapshotSha: 'f'.repeat(64),
      takenAt: '2026-11-18T00:00:00.000Z',
      edit: { schema: 'edit-json/1', tracks: [] } as never,
      clones: new Map(clones.map((x) => [x.key, x])),
      instrumentView: { instrumentIds: new Set<string>(), instrumentNames: new Set<string>() },
      protectedRoots: [fx.userData],
    });
  });
  afterAll(() => {
    store.close();
    fx.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  it('display_name, then Scene N for an id name, then the real name', () => {
    const names = p.plan.intents.filter((i) => i.command === 'scene.insert').map((i) => (i.params.scene as { name: string }).name);
    expect(names).toEqual(['Intro', 'Scene 2', 'Outro', 'Intro (copy)', 'Scene 2 (copy)', 'Intro (copy)', 'Scene 7', '2026111812000000', 'Scene 9']);
  });

  it('the clamp and transition report lines use the resolved names', () => {
    const r = JSON.stringify(p.report);
    expect(r).toContain('Intro (copy) (999 bars)');
    expect(r).toContain('a transition whose endpoint was not carried became a plain scene');
  });

  it('no legacy id reaches any intent byte or any report byte', () => {
    const ids = [fx.ids.sceneA, fx.ids.sceneB, ID, DUP_A, DUP_B, CLAMP, FOREIGN, STAMP, TRANS, GONE];
    const keys = ids.flatMap((x) => [x.toLowerCase(), x.toLowerCase().replace(/-/g, '')]);
    for (const [what, text] of [['intents', JSON.stringify(p.plan.intents)], ['report', JSON.stringify(p.report)]] as const) {
      const low = text.toLowerCase();
      for (const k of keys) expect({ what, k, hit: low.includes(k) }).toEqual({ what, k, hit: false });
    }
  });
});
