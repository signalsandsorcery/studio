/**
 * @jest-environment node
 *
 * S-686 (album dry run 2): two stage-A fixes.
 *   1. technology-house: a drum-sampler marker row with no Sampler in the Edit. v1 loads an empty Sampler and the drum
 *      panel's re-arm points it at `track:<id>:samplePath` (drum-kit-service.ts applyDrumKit restore ->
 *      PluginManager::setSamplerSingleSound: one sound, root 60, keys 0-127, openEnded unless the role is hat-open).
 *      The copy clones that sample read-only and builds the same zone.
 *   2. dark174-jul27: a value whose object KEY is a file path (mix-assets' durationCache) is left out and reported,
 *      as a path-valued string is (D-452), instead of reaching stage B's fence.
 * Synthetic fixture only.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import Ajv2020 from 'ajv/dist/2020';
import { buildV1Fixture, makeWav, type V1Fixture } from './helpers/generated-v1-a4';
import { ReadonlyLegacyStore } from '../readonly-store';
import { clonePass } from '../clone-pass';
import { syntheticCloneDeps } from './helpers/synthetic-clone-deps';
import { buildConvertPlan, collectCloneRequests, panelSampleCloneKey, panelSamples, pathsInValue, SAMPLER_REARMED, type BuiltPlan, type Intent } from '../plan-builder';
import { canonicalJson } from '../id-remap';
import { mapLegacyPanelKey } from '../../core-entity-keys';
import planSchema from '../../../../shared/convert/convert-plan-1.schema.json';
import { failsOnWindows } from '../../../../test/helpers/not-on-windows';

const itConverts = failsOnWindows('the plan takes only paths that begin with /');

jest.setTimeout(60_000);

const RUN = '5'.repeat(32);
const KICK = '0a0a0a0a-0000-4000-8000-0000000000a1';
const HAT = '0a0a0a0a-0000-4000-8000-0000000000a2';
const GONE = '0a0a0a0a-0000-4000-8000-0000000000a3';
const NONE = '0a0a0a0a-0000-4000-8000-0000000000a4';
const MIX = '@signalsandsorcery/mix-assets';
let fx: V1Fixture;
let scratch: string;
let store: ReadonlyLegacyStore;
let clones: Awaited<ReturnType<typeof clonePass>>;
let kickPath: string;

function build(): BuiltPlan {
  return buildConvertPlan({
    store,
    projectId: fx.projectId,
    runId: RUN,
    snapshotSha: 'f'.repeat(64),
    takenAt: '2026-11-18T00:00:00.000Z',
    edit: { schema: 'edit-json/1', tracks: [] } as never,
    clones: new Map(clones.map((c) => [c.key, c])),
    instrumentView: { instrumentIds: new Set<string>(), instrumentNames: new Set<string>() },
    protectedRoots: [fx.userData],
  });
}
const byCommand = (p: BuiltPlan, c: string): Intent[] => p.plan.intents.filter((i) => i.command === c);
const chainOf = (p: BuiltPlan, name: string): Array<Record<string, unknown>> => {
  const it = byCommand(p, 'track.insert').find((i) => (i.params.track as { name: string }).name === name);
  if (!it) throw new Error(`no track ${name}`);
  return (it.params.track as { chain: Array<Record<string, unknown>> }).chain;
};

beforeAll(async () => {
  fx = await buildV1Fixture('s686');
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's686-')));
  const pack = path.join(fx.userData, 'sample-packs', 'kit-1');
  fs.mkdirSync(pack, { recursive: true });
  kickPath = path.join(pack, 'kick-01.wav');
  fs.writeFileSync(kickPath, makeWav(2400, 21));
  const hatPath = path.join(pack, 'hat-open-02.wav');
  fs.writeFileSync(hatPath, makeWav(2400, 22));
  const snap = path.join(scratch, 'snapshot.sqlite');
  const ro = new Database(fx.dbPath, { readonly: true, fileMustExist: true });
  ro.prepare('VACUUM INTO ?').run(snap);
  ro.close();
  const c = new Database(snap);
  c.pragma('journal_mode = DELETE');
  const t = c.prepare(
    `INSERT INTO tracks (id, project_id, scene_id, track_index, display_name, role, midi_data, volume, binding_status, plugin_id, instrument_plugin_id, instrument_name) VALUES (?, ?, ?, ?, ?, ?, '[]', 0.7, 'bound', 'sas-drum-plugin', 'sas.drum-sampler', ?)`
  );
  t.run(KICK, fx.projectId, fx.ids.sceneA, 30, 'drum-kick', 'kick', 'kick-01.wav');
  t.run(HAT, fx.projectId, fx.ids.sceneA, 31, 'drum-hat', 'hat-open', 'hat-open-02.wav');
  t.run(GONE, fx.projectId, fx.ids.sceneA, 32, 'drum-gone', 'snare', 'snare.wav');
  t.run(NONE, fx.projectId, fx.ids.sceneA, 33, 'drum-none', 'clap', null);
  const pd = c.prepare(`INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  pd.run('sp-k', 'sas-drum-plugin', fx.projectId, 'scene', fx.ids.sceneA, `track:${KICK}:samplePath`, JSON.stringify(kickPath));
  pd.run('sp-h', 'sas-drum-plugin', fx.projectId, 'scene', fx.ids.sceneA, `track:${HAT}:samplePath`, JSON.stringify(hatPath));
  pd.run('sp-g', 'sas-drum-plugin', fx.projectId, 'scene', fx.ids.sceneA, `track:${GONE}:samplePath`, JSON.stringify(path.join(pack, 'gone.wav')));
  pd.run('dc', MIX, fx.projectId, 'project', '', 'durationCache', JSON.stringify({ [kickPath]: 0.05, '/Users/someone/sample.wav': 1.2 }));
  c.close();
  store = new ReadonlyLegacyStore(snap);
  fs.mkdirSync(path.join(scratch, 'run'));
  clones = await clonePass(collectCloneRequests(store, fx.projectId, { userData: fx.userData }), path.join(scratch, 'run'), syntheticCloneDeps(fx.root, [...fx.mediaFiles, kickPath, hatPath]));
});
afterAll(() => {
  store.close();
  fx.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('S-686 1: a marker sampler with no Edit sampler is armed from its panel sample (v1 re-arm)', () => {
  it("each marker row's latest samplePath is cloned read-only", () => {
    expect([...panelSamples(store, fx.projectId).keys()].sort()).toEqual([GONE, HAT, KICK].sort());
    expect(clones.find((c) => c.key === panelSampleCloneKey(KICK))?.status).toBe('cloned');
    expect(clones.find((c) => c.key === panelSampleCloneKey(GONE))?.status).toBe('missing');
  });

  it('one zone, root 60, keys 0-127, openEnded; a hat-open role honours note-off', () => {
    const p = build();
    const kick = chainOf(p, 'drum-kick');
    expect(kick).toHaveLength(1);
    const z = (kick[0]?.zones as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    expect(z).toEqual({ sample: { $file: expect.any(String) }, rootKey: 60, minKey: 0, maxKey: 127, openEnded: true });
    expect(p.files[(z.sample as { $file: string }).$file]).toBe(clones.find((c) => c.key === panelSampleCloneKey(KICK))?.rel);
    expect(((chainOf(p, 'drum-hat')[0]?.zones as Array<Record<string, unknown>>)[0] as Record<string, unknown>).openEnded).toBe(false);
    expect(p.report.different.find((d) => d.what === SAMPLER_REARMED)?.detail).toEqual(expect.stringContaining('drum-kick: kick-01.wav'));
  });

  it('a missing sample, or none stored: the empty sampler, still reported', () => {
    const p = build();
    expect(chainOf(p, 'drum-gone')[0]?.zones).toEqual([]);
    expect(chainOf(p, 'drum-none')[0]?.zones).toEqual([]);
    const d = p.report.notCarried.find((x) => x.what === 'sampler tracks with no sampler in the Edit copy (no sounds to carry)')?.detail ?? '';
    expect(d).toContain('drum-gone');
    expect(d).toContain('drum-none');
    expect(d).not.toContain('drum-kick');
  });

  itConverts('the plan validates and names no v1 path', () => {
    const p = build();
    expect(new Ajv2020({ strict: false, allErrors: true }).compile(planSchema)(JSON.parse(canonicalJson(p.plan)))).toBe(true);
    expect(canonicalJson(p.plan.intents)).not.toContain(fx.userData);
  });
});

describe('S-686 2: a file path as an object KEY is a path, as a string value is', () => {
  it('pathsInValue finds keys (with their pointer) as well as values', () => {
    expect(pathsInValue({ '/a/b.wav': 1, nested: { x: '/c.wav', '/d/e': { k: 2 } }, 'not/a/path': 3 })).toEqual([
      { pointer: '/~1a~1b.wav', path: '/a/b.wav' },
      { pointer: '/nested/x', path: '/c.wav' },
      { pointer: '/nested/~1d~1e', path: '/d/e' },
    ]);
  });

  it("mix-assets' durationCache (sample paths as keys) is left out and reported, never sent to stage B", () => {
    const p = build();
    // the key maps to entity data (so before S-686 the value went to stage B, whose D-452 fence refused it)
    expect(mapLegacyPanelKey(MIX, 'project', '', 'durationCache', [])).not.toBeNull();
    expect(byCommand(p, 'entity.setData').some((i) => String(i.params.key).endsWith('durationCache'))).toBe(false);
    expect(p.report.notCarried.find((d) => d.what === 'panel data values naming files on this Mac (left out)')?.count).toBeGreaterThanOrEqual(1);
    expect(canonicalJson(p.plan.intents)).not.toContain('/Users/someone/sample.wav');
  });
});
