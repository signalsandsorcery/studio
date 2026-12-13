/**
 * @jest-environment node
 *
 * S-917 (Steve: "the loops are not displayed in any loop panel for brostep"): v1 kept a loop's owner by convention
 * (every `sample_tracks` row is the loops panel's: that table has no plugin_id column), so stage A carried the 121
 * album loops with no `app.owner` and the core Loops panel, which lists only the tracks it owns, showed none. The copy
 * now writes the owner explicitly. D-725 (Steve: "Keep as accepted"): the loop stays off the scene's Loops bus, as in
 * the album he accepted by ear; joining the bus can come later, after a listen.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import { buildV1Fixture, type V1Fixture } from './helpers/generated-v1-a4';
import { ReadonlyLegacyStore } from '../readonly-store';
import { clonePass } from '../clone-pass';
import { syntheticCloneDeps } from './helpers/synthetic-clone-deps';
import { buildConvertPlan, collectCloneRequests, type BuiltPlan, type EditJson, type Intent } from '../plan-builder';
import { LOOPS_PLUGIN_ID } from '../../loops-plugin-id';
import { LOOPS_PLUGIN_ID as ROUTE_LOOPS_PLUGIN_ID } from '../../panel-bus-route';
import { META_REGISTRY } from '../../core-meta';

jest.setTimeout(60_000);

let fx: V1Fixture;
let scratch: string;
let store: ReadonlyLegacyStore;
let clones: Awaited<ReturnType<typeof clonePass>>;

beforeAll(async () => {
  fx = await buildV1Fixture('s917');
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's917-')));
  const snap = path.join(scratch, 'snapshot.sqlite');
  const ro = new Database(fx.dbPath, { readonly: true, fileMustExist: true });
  ro.prepare('VACUUM INTO ?').run(snap);
  ro.close();
  const c = new Database(snap);
  c.pragma('journal_mode = DELETE');
  // the loops panel's bus in the scene that holds the fixture's sample track (Kick, scene B)
  c.prepare(`INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value) VALUES ('pd-loops-bus', ?, ?, 'scene', ?, 'panelBus', ?)`).run(
    LOOPS_PLUGIN_ID, fx.projectId, fx.ids.sceneB, JSON.stringify({ volume: 0, muted: false, soloed: false, fx: [] })
  );
  c.close();
  store = new ReadonlyLegacyStore(snap);
  fs.mkdirSync(path.join(scratch, 'run'));
  clones = await clonePass(collectCloneRequests(store, fx.projectId), path.join(scratch, 'run'), syntheticCloneDeps(fx.root, fx.mediaFiles));
});
afterAll(() => {
  store.close();
  fx.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});

function build(): BuiltPlan {
  return buildConvertPlan({
    store,
    projectId: fx.projectId,
    runId: '0'.repeat(32),
    snapshotSha: 'a'.repeat(64),
    takenAt: '2026-11-25T00:00:00.000Z',
    edit: { schema: 'edit-json/1', tracks: [] } as unknown as EditJson,
    clones: new Map(clones.map((x) => [x.key, x])),
    instrumentView: { instrumentIds: new Set<string>(), instrumentNames: new Set<string>() },
    protectedRoots: [fx.userData, path.dirname(fx.media.kick)],
  });
}

const insertOf = (p: BuiltPlan, name: string): Intent => {
  const it = p.plan.intents.find((i) => i.command === 'track.insert' && (i.params.track as { name: string }).name === name);
  if (!it) throw new Error(`no track ${name}`);
  return it;
};
const metaOf = (p: BuiltPlan, trackId: string): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const i of p.plan.intents) {
    const t = i.params.target as { kind?: string; id?: string } | undefined;
    if (i.command === 'meta.patch' && t?.kind === 'track' && t.id === trackId) Object.assign(out, i.params.set as Record<string, unknown>);
  }
  return out;
};

describe('S-917: a v1 sample track is carried as the loops panel\'s', () => {
  it('one pure home for the loops plugin id (the bus route re-exports it)', () => {
    expect(LOOPS_PLUGIN_ID).toBe('@signalsandsorcery/loops');
    expect(ROUTE_LOOPS_PLUGIN_ID).toBe(LOOPS_PLUGIN_ID);
  });

  it('owned by the loops panel (app.owner) but kept off the scene\'s Loops bus (D-725)', () => {
    const p = build();
    const kick = insertOf(p, 'Kick');
    const track = kick.params.track as { id: string; busId: string | null; audioClips?: unknown[] };
    expect(track.audioClips?.length).toBe(1);
    // the scene has a Loops bus, and the loop still does not join it (busId null, as the accepted album plays)
    const bus = p.plan.intents.find((i) => i.command === 'bus.insert' && (i.params.bus as { generatorType: string }).generatorType === LOOPS_PLUGIN_ID);
    expect(bus).toBeDefined();
    expect(track.busId).toBeNull();
    expect(metaOf(p, track.id)[META_REGISTRY.track.owner]).toBe(LOOPS_PLUGIN_ID);
  });

  it('writes no app.sample: its sampleId would be a legacy id in the plan (T6/T15)', () => {
    const p = build();
    const id = (insertOf(p, 'Kick').params.track as { id: string }).id;
    expect(metaOf(p, id)[META_REGISTRY.track.sample]).toBeUndefined();
    expect(JSON.stringify(p.plan.intents)).not.toContain(fx.ids.sample);
  });

  it('an audio_tracks row keeps its own owner (null here): only sample rows are the loops panel\'s', () => {
    const p = build();
    const id = (insertOf(p, 'Loop').params.track as { id: string }).id;
    expect(metaOf(p, id)[META_REGISTRY.track.owner]).toBeUndefined();
  });
});

it('copies only listed generated media even when another file or link exists', async () => {
  const unlisted = path.join(fx.root, 'unlisted.wav');
  const outside = path.join(scratch, 'outside.wav');
  const escape = path.join(fx.root, 'escape.wav');
  fs.writeFileSync(unlisted, 'unlisted synthetic bytes');
  fs.writeFileSync(outside, 'outside synthetic bytes');
  fs.symlinkSync(outside, escape);
  expect(() => syntheticCloneDeps(fx.root, [escape])).toThrow('Not a generated file inside the fixture root');

  const run = path.join(scratch, 'run-owned-media');
  const outcomes = await clonePass([
    { key: 'unlisted', source: unlisted },
    { key: 'escape', source: escape },
    { key: 'known', source: fx.media.kick },
  ], run, syntheticCloneDeps(fx.root, [fx.media.kick]));
  expect(outcomes.slice(0, 2)).toMatchObject([
    { key: 'unlisted', status: 'error', error: 'its flags could not be read (not opened)' },
    { key: 'escape', status: 'error', error: 'its flags could not be read (not opened)' },
  ]);
  expect(outcomes[2]).toMatchObject({ key: 'known', status: 'cloned', rel: 'files/f0.wav' });
  expect(fs.readdirSync(path.join(run, 'files'))).toEqual(['f0.wav']);
  expect(fs.readFileSync(path.join(run, 'files', 'f0.wav'))).toEqual(fs.readFileSync(fx.media.kick));
});
