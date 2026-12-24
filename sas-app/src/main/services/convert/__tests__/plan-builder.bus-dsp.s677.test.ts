/**
 * @jest-environment node
 *
 * S-677 follow-up (D-523, D-521; mgmt rulings, v1-heard truth): stage A carries a panel bus's Duck (`sasDucker`) and
 * Motion (`sasMotionFilter`) as the core's literal slots, in the Edit's order, instead of skipping them:
 *   - an Edit plugin with no blob flag is carried (v1 hears it);
 *   - a blob flag with no Edit plugin is reported by name, never derived;
 *   - a carried Duck keeps v1's onsets; its knobs and the literal mark ride the scene's meta (`app.busDuck`).
 * Synthetic fixture only (D-452).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import Ajv2020 from 'ajv/dist/2020';
import { buildV1Fixture, type V1Fixture } from './helpers/generated-v1-a4';
import { ReadonlyLegacyStore } from '../readonly-store';
import { clonePass } from '../clone-pass';
import {
  BUS_DUCK_CARRIED,
  BUS_DUCK_KNOBS_NOT_KEPT,
  BUS_DUCK_NOT_IN_EDIT,
  BUS_MOTION_ANCHORS,
  BUS_MOTION_CARRIED,
  BUS_MOTION_NOT_IN_EDIT,
  buildConvertPlan,
  collectCloneRequests,
  type BuiltPlan,
  type EditJson,
  type Intent,
} from '../plan-builder';
import { canonicalJson } from '../id-remap';
import { panelBusLabel } from '../../../../shared/utils/panel-bus-label';
import planSchema from '../../../../shared/convert/convert-plan-1.schema.json';
import { failsOnWindows } from '../../../../test/helpers/not-on-windows';

const itConverts = failsOnWindows('the plan takes only paths that begin with /');

jest.setTimeout(60_000);

const RUN = '2'.repeat(32);
const BASS = 'sas-bass-plugin';
const DRUM = 'sas-drum-plugin';
const SYNTH = 'sas-synth-plugin';
let fx: V1Fixture;
let scratch: string;
let store: ReadonlyLegacyStore;
let clones: Awaited<ReturnType<typeof clonePass>>;

const plugin = (position: number, attrs: Record<string, unknown>): Record<string, unknown> => ({ position, attrs, state: null, curves: [] });
const folder = (index: number, pluginId: string, sceneId: string, plugins: unknown[]): unknown => ({
  index,
  parent: null,
  element: 'FOLDERTRACK',
  attrs: { name: `${pluginId} bus`, sasPanelBusId: `bus:${pluginId}:${sceneId}`, sasPanelGeneratorType: pluginId },
  plugins,
});

/**
 * The Edit copy: the Bass bus holds a reverb, the Duck (qn:vel onsets, a negative, a tie) and Motion (with anchors);
 * the Drum bus a disabled Duck its blob never flagged (full-depth onsets, an over-range amount, an unknown preset) and
 * no Motion although its blob names one; the Synth bus nothing although its blob names a Duck.
 */
function edit(): EditJson {
  return {
    schema: 'edit-json/1',
    tracks: [
      folder(0, BASS, fx.ids.sceneA, [
        plugin(0, { type: 'reverb', name: 'Reverb', enabled: '1' }),
        plugin(1, { type: 'sasDucker', amount: '0.75', duckPreset: 'hard', duckOnsetsQn: '1:0.5,0,-0.5,1:0.25,2', duckLengthQn: '0.5', duckLoopQn: '16', enabled: '1' }),
        plugin(2, { type: 'sasMotionFilter', amount: '0.6', motionTarget: 'amp', motionShape: 'square', motionRateQn: '0.25', motionPatternQn: '1,0.5', motionAnchorsQn: '0,16', motionBarQn: '4', enabled: '1' }),
        plugin(3, { type: 'volume' }),
        plugin(4, { type: 'level' }),
      ]),
      folder(1, DRUM, fx.ids.sceneB, [plugin(0, { type: 'sasDucker', amount: '1.5', duckPreset: 'weird', duckOnsetsQn: '0:1, 1:1 ,2', enabled: '0' }), plugin(1, { type: 'vca' })]),
      folder(2, SYNTH, fx.ids.sceneA, [plugin(0, { type: 'volume' })]),
    ],
  } as unknown as EditJson;
}

function build(): BuiltPlan {
  return buildConvertPlan({
    store,
    projectId: fx.projectId,
    runId: RUN,
    snapshotSha: 'c'.repeat(64),
    takenAt: '2026-11-18T00:00:00.000Z',
    edit: edit(),
    clones: new Map(clones.map((c) => [c.key, c])),
    instrumentView: { instrumentIds: new Set<string>(), instrumentNames: new Set<string>() },
    protectedRoots: [fx.userData],
  });
}

const byCommand = (p: BuiltPlan, c: string): Intent[] => p.plan.intents.filter((i) => i.command === c);
const busOf = (p: BuiltPlan, generatorType: string): { id: string; chain: Array<Record<string, unknown>> } => {
  const i = byCommand(p, 'bus.insert').find((x) => (x.params.bus as { generatorType: string }).generatorType === generatorType);
  if (!i) throw new Error(`no bus ${generatorType}`);
  return i.params.bus as { id: string; chain: Array<Record<string, unknown>> };
};
const sceneId = (p: BuiltPlan, name: string): string => {
  const i = byCommand(p, 'scene.insert').find((x) => (x.params.scene as { name: string }).name === name);
  return (i?.params.scene as { id: string }).id;
};
const busDuckOf = (p: BuiltPlan, sid: string): Record<string, unknown> | undefined => {
  const i = byCommand(p, 'meta.patch').find((x) => (x.params.target as { kind: string; id?: string }).id === sid && 'app.busDuck' in (x.params.set as object));
  return (i?.params.set as Record<string, Record<string, unknown>> | undefined)?.['app.busDuck'];
};
const label = (pluginId: string): string => `${panelBusLabel(pluginId)} bus`;

beforeAll(async () => {
  fx = await buildV1Fixture('s677-bus');
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's677-bus-')));
  const snap = path.join(scratch, 'snapshot.sqlite');
  const ro = new Database(fx.dbPath, { readonly: true, fileMustExist: true });
  ro.prepare('VACUUM INTO ?').run(snap);
  ro.close();
  const c = new Database(snap);
  c.pragma('journal_mode = DELETE');
  const bus = c.prepare(`INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value) VALUES (?, ?, ?, 'scene', ?, 'panelBus', ?)`);
  const blob = (extra: Record<string, unknown>): string => JSON.stringify({ version: 1, engaged: true, volume: 0, muted: false, soloed: false, fx: [], ...extra });
  bus.run('pb-bass', BASS, fx.projectId, fx.ids.sceneA, blob({ sidechain: { amount: 0.75, presetId: 'hard', source: 'four-floor', length: '1/8' }, motion: { amount: 0.6, mode: 'lfo', filter: 'lp', shape: 'square', rateQn: 0.25 } }));
  bus.run('pb-drum', DRUM, fx.projectId, fx.ids.sceneB, blob({ motion: { amount: 0.5, mode: 'lfo', filter: 'lp', shape: 'sine', rateQn: 1 } }));
  bus.run('pb-synth', SYNTH, fx.projectId, fx.ids.sceneA, blob({ sidechain: { amount: 0.4, presetId: 'classic', source: 'bogus' } }));
  c.close();
  store = new ReadonlyLegacyStore(snap);
  fs.mkdirSync(path.join(scratch, 'run'));
  clones = await clonePass(collectCloneRequests(store, fx.projectId), path.join(scratch, 'run'));
});
afterAll(() => {
  store.close();
  fx.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('S-677: the bus Duck and Motion carry as literal slots', () => {
  it("in the Edit's order, with v1's onsets as they are (qn:vel, a negative dropped, ties by velocity)", () => {
    const b = busOf(build(), BASS);
    expect(b.chain.map((s) => s.type)).toEqual(['tracktion', 'ducker', 'motion']);
    expect(b.chain[1]).toEqual({ type: 'ducker', id: expect.stringMatching(/^[0-9a-f-]{36}$/), enabled: true, amount: 0.75, preset: 'hard', onsetsTicks: [0, 48000, 48000, 96000], onsetVelocities: [1, 0.25, 0.5, 1], duckLengthTicks: 24000 });
    expect(b.chain[2]).toEqual(expect.objectContaining({ type: 'motion', enabled: true, amount: 0.6, target: 'amp', shape: 'square', rateTicks: 12000, patternTicks: [48000, 24000] }));
  });

  it('a Duck the blob never flagged is carried (v1 hears it): clamped, an unknown preset classic, full depth [], its own flag', () => {
    const b = busOf(build(), DRUM);
    expect(b.chain).toEqual([{ type: 'ducker', id: expect.any(String), enabled: false, amount: 1, preset: 'classic', onsetsTicks: [0, 48000, 96000], onsetVelocities: [], duckLengthTicks: 0 }]);
  });

  it("a blob flag with no Edit plugin is reported by name, never derived", () => {
    const p = build();
    expect(busOf(p, SYNTH).chain).toEqual([]);
    expect(p.report.notCarried.find((d) => d.what === BUS_DUCK_NOT_IN_EDIT)?.detail).toBe(label(SYNTH));
    expect(p.report.notCarried.find((d) => d.what === BUS_MOTION_NOT_IN_EDIT)?.detail).toBe(label(DRUM));
  });

  it('the report: Ducks and Motion carried by bus, anchors not carried, the old "first push" lines gone', () => {
    const p = build();
    expect(p.report.different.find((d) => d.what === BUS_DUCK_CARRIED)).toEqual(expect.objectContaining({ count: 2 }));
    expect(p.report.different.find((d) => d.what === BUS_DUCK_CARRIED)?.detail).toEqual(expect.stringContaining(label(BASS)));
    expect(p.report.different.find((d) => d.what === BUS_MOTION_CARRIED)?.detail).toBe(label(BASS));
    expect(p.report.notCarried.find((d) => d.what === BUS_MOTION_ANCHORS)?.detail).toBe(label(BASS));
    expect([...p.report.notCarried, ...p.report.different].some((d) => /first push/.test(d.what))).toBe(false);
  });

  it("the Duck knobs (v1's source and length) and the literal mark ride the scene meta, by bus id; an unknown knob is left out", () => {
    const p = build();
    expect(busDuckOf(p, sceneId(p, 'Verse'))).toEqual({ [busOf(p, BASS).id]: { literalOnsets: true, source: 'four-floor', length: '1/8' } });
    expect(busDuckOf(p, sceneId(p, 'Chorus'))).toEqual({ [busOf(p, DRUM).id]: { literalOnsets: true } });
  });

  itConverts('the plan validates against convert-plan/1, and every meta patch follows its scene', () => {
    const p = build();
    expect(new Ajv2020({ strict: false, allErrors: true }).compile(planSchema)(JSON.parse(canonicalJson(p.plan)))).toBe(true);
    const idx = (pred: (i: Intent) => boolean): number => p.plan.intents.findIndex(pred);
    const verse = sceneId(p, 'Verse');
    expect(idx((i) => i.command === 'meta.patch' && 'app.busDuck' in (i.params.set as object) && (i.params.target as { id?: string }).id === verse)).toBeGreaterThan(idx((i) => i.command === 'bus.insert'));
  });
});

describe("S-679 LOW 2: a scene whose Duck knobs would pass the 1 KiB a meta value holds", () => {
  let big: ReadonlyLegacyStore;
  const N = 12;
  const pid = (i: number): string => `sas-x${String(i).padStart(2, '0')}-plugin`;
  beforeAll(() => {
    const snap = path.join(scratch, 'snapshot-big.sqlite');
    const ro = new Database(fx.dbPath, { readonly: true, fileMustExist: true });
    ro.prepare('VACUUM INTO ?').run(snap);
    ro.close();
    const c = new Database(snap);
    c.pragma('journal_mode = DELETE');
    const ins = c.prepare(`INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value) VALUES (?, ?, ?, 'scene', ?, 'panelBus', ?)`);
    for (let i = 0; i < N; i++) ins.run(`pb-x${i}`, pid(i), fx.projectId, fx.ids.sceneB, JSON.stringify({ version: 1, engaged: true, volume: 0, muted: false, soloed: false, fx: [], sidechain: { amount: 0.5, presetId: 'classic', source: 'four-floor', length: '1/8' } }));
    c.close();
    big = new ReadonlyLegacyStore(snap);
  });
  afterAll(() => big.close());

  it('the Ducks still carry; every bus whose knobs could not be kept is reported by name, and no oversized meta is sent', () => {
    const e = { schema: 'edit-json/1', tracks: Array.from({ length: N }, (_v, i) => folder(i, pid(i), fx.ids.sceneB, [plugin(0, { type: 'sasDucker', amount: '0.5', duckOnsetsQn: '0,1', enabled: '1' })])) } as unknown as EditJson;
    const p = buildConvertPlan({ store: big, projectId: fx.projectId, runId: RUN, snapshotSha: 'c'.repeat(64), takenAt: 'x', edit: e, clones: new Map(), instrumentView: { instrumentIds: new Set<string>(), instrumentNames: new Set<string>() }, protectedRoots: [fx.userData] });
    expect(byCommand(p, 'bus.insert').filter((i) => (i.params.bus as { chain: Array<{ type: string }> }).chain.some((x) => x.type === 'ducker'))).toHaveLength(N);
    expect(byCommand(p, 'meta.patch').some((i) => 'app.busDuck' in (i.params.set as object))).toBe(false);
    const item = p.report.notCarried.find((d) => d.what === BUS_DUCK_KNOBS_NOT_KEPT);
    expect(item?.count).toBe(N);
    for (let i = 0; i < N; i++) expect(item?.detail).toContain(label(pid(i)));
  });
});
