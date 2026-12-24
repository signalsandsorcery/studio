/**
 * @jest-environment node
 *
 * S-677 (D-523; album rule "All freezes etc must be moved"): stage A carries a v1 freeze as a freeze, and (S-674) a
 * track's alternative group as the core's typed `altGroupId` / `altOrder`, never the reserved `app.altGroup` meta.
 * Synthetic fixture only (D-452): a migrated v1 DB in a temp folder, its snapshot copy, a synthetic stem.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import Ajv2020 from 'ajv/dist/2020';
import { buildV1Fixture, makeWav, type V1Fixture } from './helpers/generated-v1-a4';
import { audioFileHeader } from '../audio-header';
import { ReadonlyLegacyStore } from '../readonly-store';
import { clonePass } from '../clone-pass';
import { syntheticCloneDeps } from './helpers/synthetic-clone-deps';
import {
  activeFreezes,
  ALT_GROUPS_OVER,
  ALT_NO_ORDER,
  ALT_ORDER_RANGE,
  buildConvertPlan,
  collectCloneRequests,
  FROZEN_STATE_NOT_CARRIED,
  freezeCloneKey,
  type BuiltPlan,
  type EditJson,
  type Intent,
} from '../plan-builder';
import {
  FREEZE_CARRIED,
  FREEZE_COMMAND,
  FREEZE_GAIN_DIFFERS,
  FREEZE_INACTIVE,
  FREEZE_LIVE,
  FREEZE_META_KEY,
  FREEZE_PLACEMENT,
  FREEZE_STEM_NOT_CARRIED,
  freezeIntent,
  frozenAtOf,
  isRecordToken,
  V1_FREEZE_HASH,
  v1ClipGain,
} from '../freeze-carry';
import { canonicalJson } from '../id-remap';
import { CORE_FREEZE_META_KEY } from '../../core-track-freeze';
import planSchema from '../../../../shared/convert/convert-plan-1.schema.json';
import { failsOnWindows } from '../../../../test/helpers/not-on-windows';

const itConverts = failsOnWindows('the plan takes only paths that begin with /');

jest.setTimeout(60_000);

const RUN = '1'.repeat(32);
const SHA = 'b'.repeat(64);
const LEAD_A = '0bbbbbbb-0000-4000-8000-0000000000a1';
const LEAD_B = '0bbbbbbb-0000-4000-8000-0000000000a2';
const LEAD_C = '0bbbbbbb-0000-4000-8000-0000000000a3';
const LEAD_D = '0bbbbbbb-0000-4000-8000-0000000000a4';
const GROUP = '0ccccccc-0000-4000-8000-0000000000f1';
const STEM_FRAMES = 9600;
let fx: V1Fixture;
let scratch: string;
let store: ReadonlyLegacyStore;
let clones: Awaited<ReturnType<typeof clonePass>>;
let stemPath: string;

/** The Edit copy: the frozen Bass (its chain all off, as a v1 freeze leaves it) with its stem clip, and the Pad. */
function edit(stemGain = '2.5'): EditJson {
  return {
    schema: 'edit-json/1',
    tracks: [
      {
        index: 0,
        parent: null,
        element: 'TRACK',
        attrs: { sasTrackId: fx.ids.midiTrack, name: 'Bass' },
        plugins: [
          { position: 0, attrs: { type: 'vst', id: 'v', name: 'Vital', filename: '/Library/Audio/Plug-Ins/VST3/Vital.vst3', uniqueId: '6e1cebf4', uid: '1', manufacturer: 'Vital Audio', enabled: '0' }, state: { text: '12.VITALSTATE' }, curves: [] },
          { position: 1, attrs: { type: 'vst', id: 'x1', name: 'CHOWTapeModel', filename: '/Library/Audio/Plug-Ins/VST3/CHOWTapeModel.vst3', uniqueId: 'abc', uid: '', manufacturer: 'chowdsp', enabled: '0' }, state: { text: '3.CHOW' }, curves: [] },
          { position: 2, attrs: { type: 'vst', id: 'rc', name: 'RC-20 Retro Color', filename: 'AudioUnit:Effects/aufx,RC20,XLN ', uniqueId: '0', uid: '0', manufacturer: 'XLN Audio', enabled: '0' }, state: { text: '5.RC20' }, curves: [] },
          { position: 3, attrs: { type: 'reverb', id: 'r', enabled: '0' }, state: null, curves: [] },
          { position: 4, attrs: { type: 'vst', id: 'ns', name: 'No State', filename: '/Library/Audio/Plug-Ins/VST3/NoState.vst3', uniqueId: 'def', uid: '', manufacturer: 'N', enabled: '0' }, state: null, curves: [] },
          { position: 5, attrs: { type: 'volume' }, state: null, curves: [] },
        ],
        audioClips: [{ attrs: { source: stemPath, start: '0', offset: '0', gain: stemGain } }],
      },
      {
        index: 1,
        parent: null,
        element: 'TRACK',
        attrs: { sasTrackId: fx.ids.padTrack, name: 'Pad' },
        plugins: [{ position: 0, attrs: { type: 'reverb', id: 'pr', enabled: '0' }, state: null, curves: [] }],
      },
    ],
  } as unknown as EditJson;
}

const view = { instrumentIds: new Set<string>(), instrumentNames: new Set(['Vital']) };

function build(opts: { editJson?: EditJson } = {}): BuiltPlan {
  return buildConvertPlan({
    store,
    projectId: fx.projectId,
    runId: RUN,
    snapshotSha: SHA,
    takenAt: '2026-11-18T00:00:00.000Z',
    edit: opts.editJson ?? edit(),
    clones: new Map(clones.map((c) => [c.key, c])),
    instrumentView: view,
    protectedRoots: [fx.userData],
    fileHeader: (rel: string) => audioFileHeader(path.join(scratch, 'run', rel)),
  });
}

const byCommand = (p: BuiltPlan, c: string): Intent[] => p.plan.intents.filter((i) => i.command === c);
const trackOf = (p: BuiltPlan, name: string): Record<string, unknown> => {
  const it = byCommand(p, 'track.insert').find((i) => (i.params.track as { name: string }).name === name);
  if (!it) throw new Error(`no track ${name}`);
  return it.params.track as Record<string, unknown>;
};
const freezeOf = (p: BuiltPlan, trackId: string): Record<string, unknown> | undefined => byCommand(p, FREEZE_COMMAND).find((i) => i.params.trackId === trackId)?.params;
const slotsOf = (chain: unknown[]): Array<{ id: string; enabled: boolean }> =>
  chain.map((s) => {
    const o = s as Record<string, unknown>;
    const b = (o.$external ?? o) as { id: string; enabled: boolean };
    return { id: b.id, enabled: b.enabled };
  });

beforeAll(async () => {
  fx = await buildV1Fixture('s677');
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's677-')));
  // the stem where v1 keeps it (<userData>/audio/<project>/frozen/tracks), synthetic, inside the fixture's own folder
  const frozenDir = path.join(fx.userData, 'audio', fx.projectId, 'frozen', 'tracks');
  fs.mkdirSync(frozenDir, { recursive: true });
  stemPath = path.join(frozenDir, `${fx.ids.midiTrack}-abcd1234.wav`);
  fs.writeFileSync(stemPath, makeWav(STEM_FRAMES, 9));
  const snap = path.join(scratch, 'snapshot.sqlite');
  const ro = new Database(fx.dbPath, { readonly: true, fileMustExist: true });
  ro.prepare('VACUUM INTO ?').run(snap);
  ro.close();
  const c = new Database(snap);
  c.pragma('journal_mode = DELETE');
  const freeze = c.prepare(
    `INSERT INTO track_freezes (id, project_id, scene_id, track_id, track_kind, freeze_hash, wav_path, clip_gain_db, is_active, created_at, snapshot_json) VALUES (?, ?, ?, ?, 'synth', ?, ?, ?, ?, ?, ?)`
  );
  // Bass: the active freeze (snapshot: Vital and the reverb on, the tape model bypassed by the user) + an older render
  freeze.run('fz-bass', fx.projectId, fx.ids.sceneA, fx.ids.midiTrack, 'h-new', stemPath, 2.5, 1, '2026-11-10T10:00:00.000Z', JSON.stringify({ version: 2, capturedAt: 'x', origin: 'freeze', mix: null, mixIntent: null, chain: [
    { index: 0, pluginId: 'v', name: 'Vital', type: 'vst3', enabled: true, utility: false, stateFormat: 'none' },
    { index: 1, pluginId: 'x1', name: 'CHOWTapeModel', type: 'vst3', enabled: false, utility: false, stateFormat: 'none' },
    { index: 2, pluginId: 'rc', name: 'RC-20 Retro Color', type: 'au', enabled: true, utility: false, stateFormat: 'none' },
    { index: 3, pluginId: 'r', name: 'Reverb', type: 'reverb', enabled: true, utility: false, stateFormat: 'valuetree' },
    { index: 4, pluginId: 'ns', name: 'No State', type: 'vst3', enabled: true, utility: false, stateFormat: 'none' },
  ] }));
  freeze.run('fz-bass-old', fx.projectId, fx.ids.sceneA, fx.ids.midiTrack, 'h-old', path.join(path.dirname(stemPath), 'old.wav'), 0, 0, '2026-11-01T10:00:00.000Z', null);
  // Pad: active, but its stem is gone
  freeze.run('fz-pad', fx.projectId, fx.ids.sceneB, fx.ids.padTrack, 'h-pad', path.join(path.dirname(stemPath), 'gone.wav'), 0, 1, '2026-11-10T10:00:00.000Z', null);
  // the deleted track's active freeze: never requested, never carried
  freeze.run('fz-gone', fx.projectId, fx.ids.sceneA, fx.ids.deletedTrack, 'h-gone', stemPath, 0, 1, '2026-11-10T10:00:00.000Z', null);
  // S-674: three alternatives of one group in Verse (orders 0, 1 and none) and one out of range
  const alt = c.prepare(
    `INSERT INTO tracks (id, project_id, scene_id, track_index, display_name, role, midi_data, volume, binding_status, alt_group_id, alt_group_order) VALUES (?, ?, ?, ?, ?, 'leads', '[]', 0.7, 'bound', ?, ?)`
  );
  alt.run(LEAD_A, fx.projectId, fx.ids.sceneA, 10, 'Lead A', GROUP, 0);
  alt.run(LEAD_B, fx.projectId, fx.ids.sceneA, 11, 'Lead B', GROUP, 1);
  alt.run(LEAD_C, fx.projectId, fx.ids.sceneA, 12, 'Lead C', GROUP, null);
  alt.run(LEAD_D, fx.projectId, fx.ids.sceneA, 13, 'Lead D', GROUP, 5000);
  // 33 one-member groups in Chorus: the 33rd is over the core's 32 per scene
  for (let i = 0; i < 33; i++) {
    const n = String(i).padStart(2, '0');
    alt.run(`0ddddddd-0000-4000-8000-0000000000${n}`, fx.projectId, fx.ids.sceneB, 20 + i, `Alt ${n}`, `0eeeeeee-0000-4000-8000-0000000000${n}`, 0);
  }
  c.close();
  store = new ReadonlyLegacyStore(snap);
  fs.mkdirSync(path.join(scratch, 'run'));
  clones = await clonePass(collectCloneRequests(store, fx.projectId), path.join(scratch, 'run'), syntheticCloneDeps(fx.root, [...fx.mediaFiles, stemPath]));
});
afterAll(() => {
  store.close();
  fx.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('the pure pieces (freeze-carry.ts)', () => {
  it("the record's meta key is the core freeze's (and stage B's alone)", () => {
    expect(FREEZE_META_KEY).toBe(CORE_FREEZE_META_KEY);
  });

  it("convert.freeze's params are exactly the core's six keys", () => {
    const i = freezeIntent({ trackId: 't', clipId: 'c', file: 'f1', gainDb: 1.5, freezeHash: V1_FREEZE_HASH, frozenAt: '2026-11-10T10:00:00.000Z' });
    expect(i.command).toBe('convert.freeze');
    expect(Object.keys(i.params).sort()).toEqual(['clipId', 'file', 'freezeHash', 'frozenAt', 'gainDb', 'trackId']);
  });

  it("frozenAt is v1's created_at when it is a record token, else its ISO-8601 form, else null", () => {
    expect(frozenAtOf('2026-11-10T10:00:00.000Z')).toBe('2026-11-10T10:00:00.000Z');
    expect(frozenAtOf('2026-11-11')).toBe('2026-11-11');
    expect(frozenAtOf('2026-11-11 10:00:00')).toBe('2026-11-11T10:00:00.000Z'); // a bare SQLite datetime is UTC
    expect(frozenAtOf('2026-11-11 10:00:00.250')).toBe('2026-11-11T10:00:00.250Z');
    expect(frozenAtOf('Wed, 11 Nov 2026 10:00:00 GMT')).toBe('2026-11-11T10:00:00.000Z');
    expect(frozenAtOf('not a time')).toBeNull();
    expect(frozenAtOf(null)).toBeNull();
    expect(isRecordToken(V1_FREEZE_HASH, 128)).toBe(true);
    expect(isRecordToken('/a/path', 128)).toBe(false);
  });

  it('v1 clip gain NULL or garbage reads 0', () => {
    expect(v1ClipGain(null)).toBe(0);
    expect(v1ClipGain(Number.NaN)).toBe(0);
    expect(v1ClipGain(3.25)).toBe(3.25);
  });
});

describe('S-677: the freeze stems the clone pass copies', () => {
  it("each live track's latest active freeze, after every other file; never an older render or a deleted track's", () => {
    const reqs = collectCloneRequests(store, fx.projectId);
    const keys = reqs.map((r) => r.key);
    expect(keys.slice(-2).sort()).toEqual([freezeCloneKey(fx.ids.midiTrack), freezeCloneKey(fx.ids.padTrack)].sort());
    expect(keys).not.toContain(freezeCloneKey(fx.ids.deletedTrack));
    expect(reqs.find((r) => r.key === freezeCloneKey(fx.ids.midiTrack))?.source).toBe(stemPath);
    expect(reqs.some((r) => r.source.endsWith('old.wav'))).toBe(false);
    expect([...activeFreezes(store, fx.projectId).keys()].sort()).toEqual([fx.ids.midiTrack, fx.ids.padTrack].sort());
  });
});

describe('S-677: a frozen track arrives frozen (convert.freeze; stage B makes the swap)', () => {
  it('one convert.freeze per carried freeze: the stem file, v1 clip gain, the v1 hash and time, a fresh clip id', () => {
    const p = build();
    const bass = trackOf(p, 'Bass');
    const f = freezeOf(p, bass.id as string);
    expect(f).toEqual({
      trackId: bass.id,
      clipId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
      file: expect.any(String),
      gainDb: 2.5,
      freezeHash: V1_FREEZE_HASH,
      frozenAt: '2026-11-10T10:00:00.000Z',
    });
    expect(p.files[f?.file as string]).toBe(clones.find((c) => c.key === freezeCloneKey(fx.ids.midiTrack))?.rel);
    expect(byCommand(p, FREEZE_COMMAND)).toHaveLength(1);
    // the clip id is named nowhere else in the plan
    expect(canonicalJson(p.plan.intents).split(f?.clipId as string).length - 1).toBe(1);
  });

  it("the frozen track is carried as a live one: no audio clip, each slot's PRE-freeze flag (stage B turns them off)", () => {
    const bass = trackOf(build(), 'Bass');
    expect(bass.audioClips).toEqual([]);
    expect(slotsOf(bass.chain as unknown[]).length).toBe(5);
    expect(slotsOf(bass.chain as unknown[]).map((s) => s.enabled)).toEqual([true, false, true, true, true]);
  });

  it("D-526: every plugin of the frozen chain is carried WITH its state (VST3 instrument, effects, an AU), so an unfreeze brings the presets back; one without is named", () => {
    const p = build();
    const exts = (trackOf(p, 'Bass').chain as Array<{ $external?: { state: { blob: string; encoding: string } | null; legacy: { name?: string } } }>).filter((s) => s.$external).map((s) => s.$external as NonNullable<typeof s.$external>);
    const byName = new Map(exts.map((e) => [e.legacy.name, e.state]));
    expect([...byName.keys()]).toEqual(['Vital', 'CHOWTapeModel', 'RC-20 Retro Color', 'No State']);
    const text = (st: { blob: string } | null | undefined): string => (st ? (p.blobs.get(st.blob) as Buffer).toString('utf8') : '');
    expect(text(byName.get('Vital'))).toBe('12.VITALSTATE');
    expect(text(byName.get('CHOWTapeModel'))).toBe('3.CHOW');
    expect(text(byName.get('RC-20 Retro Color'))).toBe('5.RC20');
    expect(byName.get('No State')).toBeNull();
    // the Pad (frozen, its stem missing) gets v1's default Surge XT, whose state no source holds: named as well
    expect(p.report.notCarried.find((d) => d.what === FROZEN_STATE_NOT_CARRIED)?.detail).toBe('Bass: No State; Pad: Surge XT');
  });

  it('every convert.freeze comes after every other intent, and no intent names app.freeze', () => {
    const p = build();
    const idx = p.plan.intents.map((i, n) => (i.command === FREEZE_COMMAND ? n : -1)).filter((n) => n >= 0);
    expect(idx).toEqual([p.plan.intents.length - 1]);
    expect(canonicalJson(p.plan.intents)).not.toContain(FREEZE_META_KEY);
  });

  it('the report says it is carried as it is (an imported baseline, never re-rendered), the older render is not, and the clip gain line is gone', () => {
    const p = build();
    expect(p.report.different.find((d) => d.what === FREEZE_CARRIED)).toEqual(expect.objectContaining({ count: 1, detail: 'Bass' }));
    expect(p.report.notCarried.find((d) => d.what === FREEZE_INACTIVE)?.count).toBe(1);
    expect(p.report.notCarried.some((d) => d.what.startsWith('freeze clip gain'))).toBe(false);
    expect(p.report.different.find((d) => d.what === FREEZE_LIVE)?.detail).not.toContain('Bass');
  });

  it("D-527: the carried freezes' names (track, each slot's plugin) ride beside the plan for the sheet, never in report.json", () => {
    const p = build();
    const bass = trackOf(p, 'Bass');
    expect(p.frozenTracks.map((f) => f.name)).toEqual(['Bass']);
    const f = p.frozenTracks[0] as (typeof p.frozenTracks)[number];
    expect(f.trackId).toBe(bass.id);
    expect(Object.values(f.slots)).toEqual(['Vital', 'CHOWTapeModel', 'RC-20 Retro Color', 'Reverb', 'No State']);
    expect(Object.keys(f.slots)).toEqual(slotsOf(bass.chain as unknown[]).map((x) => x.id));
    expect(canonicalJson(p.report)).not.toContain(bass.id as string);
  });

  it('D-527: a frozen track whose plugin state cannot be carried stays FROZEN (never live for that), named', () => {
    const p = build();
    expect(freezeOf(p, trackOf(p, 'Bass').id as string)).toBeDefined();
    expect(p.report.different.find((d) => d.what === FREEZE_LIVE)?.detail ?? '').not.toContain('Bass');
  });

  it('a stem that is missing leaves the track live (D-455), by name and why', () => {
    const p = build();
    const pad = trackOf(p, 'Pad');
    expect(freezeOf(p, pad.id as string)).toBeUndefined();
    expect(p.report.different.find((d) => d.what === FREEZE_LIVE)?.detail).toBe('Pad');
    expect(p.report.notCarried.find((d) => d.what === FREEZE_STEM_NOT_CARRIED)?.detail).toBe('Pad: the stem file is missing');
  });

  it("the Edit clip's gain wins over the DB's (what v1 plays), reported", () => {
    const p = build({ editJson: edit('1.5') });
    expect(freezeOf(p, trackOf(p, 'Bass').id as string)?.gainDb).toBe(1.5);
    expect(p.report.different.find((d) => d.what === FREEZE_GAIN_DIFFERS)?.detail).toBe('Bass (Edit 1.5 dB, DB 2.5 dB)');
  });

  it('with no Edit clip, clip_gain_db; an Edit placement other than 0 and the whole file is reported', () => {
    const e = edit();
    delete (e.tracks[0] as { audioClips?: unknown }).audioClips;
    const p = build({ editJson: e });
    expect(freezeOf(p, trackOf(p, 'Bass').id as string)?.gainDb).toBe(2.5);
    expect(p.report.different.some((d) => d.what === FREEZE_PLACEMENT)).toBe(false);
    const moved = edit();
    const clip0 = (moved.tracks[0] as { audioClips: Array<{ attrs: Record<string, unknown> }> }).audioClips[0];
    if (clip0) clip0.attrs.start = '0.5';
    expect(build({ editJson: moved }).report.different.find((d) => d.what === FREEZE_PLACEMENT)?.detail).toBe('Bass');
  });

  itConverts('the plan still validates against convert-plan/1, and names no v1 path', () => {
    const p = build();
    const validate = new Ajv2020({ strict: false, allErrors: true }).compile(planSchema);
    expect(validate(JSON.parse(canonicalJson(p.plan)))).toBe(true);
    expect(canonicalJson(p.plan.intents)).not.toContain(fx.userData);
  });
});

describe('S-674: an alternative group is the typed pair, never app.altGroup', () => {
  it('members carry a fresh altGroupId (one per v1 group) and their altOrder', () => {
    const p = build();
    const a = trackOf(p, 'Lead A');
    const b = trackOf(p, 'Lead B');
    expect(a.altOrder).toBe(0);
    expect(b.altOrder).toBe(1);
    expect(a.altGroupId).toBe(b.altGroupId);
    expect(a.altGroupId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a.altGroupId).not.toBe(GROUP);
    expect(p.plan.legacyIds).toContain(GROUP);
    expect(canonicalJson(p.plan.intents)).not.toContain(GROUP);
  });

  it('both or neither: no order, or one out of range, leaves the member out of its group, reported', () => {
    const p = build();
    for (const n of ['Lead C', 'Lead D']) {
      const t = trackOf(p, n);
      expect('altGroupId' in t).toBe(false);
      expect('altOrder' in t).toBe(false);
    }
    expect(p.report.notCarried.find((d) => d.what === ALT_NO_ORDER)?.detail).toBe('Lead C');
    expect(p.report.notCarried.find((d) => d.what === ALT_ORDER_RANGE)?.detail).toBe('Lead D (5000)');
  });

  it("a scene's groups past the core's 32 are left out, reported", () => {
    const p = build();
    expect(p.report.notCarried.find((d) => d.what === ALT_GROUPS_OVER)?.count).toBe(1);
    const grouped = byCommand(p, 'track.insert').filter((i) => (i.params.track as { name: string }).name.startsWith('Alt ') && 'altGroupId' in (i.params.track as object));
    expect(grouped).toHaveLength(32);
  });

  it('no intent writes the reserved app.altGroup meta', () => {
    expect(canonicalJson(build().plan.intents)).not.toContain('app.altGroup');
  });
});
