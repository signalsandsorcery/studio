/**
 * @jest-environment node
 *
 * S-680 (D-534, Steve: "Carry render as audio (Recommended)"): a generated audio track (text2voice, SynthV; any
 * `tracks.content_type = 'audio'` row) arrives as its RENDER, an audio clip, with no instrument, as v1 plays it
 * (engine-load.ts skips Surge XT for it and restores the clip from `track:<dbId>:audio_file_path`). A frozen one whose
 * render carries arrives live on the render (nothing to unfreeze into Surge); with no render it stays frozen on its stem.
 * Synthetic fixture only (D-452): every render is a generated WAV inside the fixture's temp folder.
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
  audioContentRenders,
  buildConvertPlan,
  collectCloneRequests,
  renderCloneKey,
  RENDER_CARRIED,
  RENDER_FROZEN_KEPT,
  RENDER_FROZEN_LIVE,
  RENDER_FROZEN_SILENT,
  RENDER_NOT_CARRIED,
  type BuiltPlan,
  type Intent,
} from '../plan-builder';
import { canonicalJson } from '../id-remap';
import planSchema from '../../../../shared/convert/convert-plan-1.schema.json';
import { failsOnWindows } from '../../../../test/helpers/not-on-windows';

const itConverts = failsOnWindows('the plan takes only paths that begin with /');

jest.setTimeout(60_000);

const RUN = '3'.repeat(32);
const T2V = '@signalsandsorcery/text2voice';
const VOX_A = '0fffffff-0000-4000-8000-0000000000a1';
const VOX_B = '0fffffff-0000-4000-8000-0000000000b2';
const VOX_C = '0fffffff-0000-4000-8000-0000000000c3';
const VOX_D = '0fffffff-0000-4000-8000-0000000000d4';
const VOX_E = '0fffffff-0000-4000-8000-0000000000e5';
const VOX_F = '0fffffff-0000-4000-8000-0000000000f6';
const VOX_G = '0fffffff-0000-4000-8000-000000000017';
const VOX_H = '0fffffff-0000-4000-8000-000000000028';
const VOX_I = '0fffffff-0000-4000-8000-000000000039';
let fx: V1Fixture;
let scratch: string;
let store: ReadonlyLegacyStore;
let clones: Awaited<ReturnType<typeof clonePass>>;

/** The Edit copy: Vox E holds two effects (a reverb and an external delay, in that order); Vox F an audio clip. */
function edit(): unknown {
  return {
    schema: 'edit-json/1',
    tracks: [
      { index: 0, parent: null, element: 'TRACK', attrs: { name: 'Vox E', sasTrackId: VOX_E }, plugins: [
        { position: 0, attrs: { type: 'reverb', enabled: '1' }, state: null, curves: [] },
        { position: 1, attrs: { type: 'vst', name: 'Echo', filename: '/Library/Audio/Plug-Ins/VST3/Echo.vst3', uniqueId: 'e1', uid: '', manufacturer: 'E', enabled: '0' }, state: { text: '4.ECHO' }, curves: [] },
        { position: 2, attrs: { type: 'volume' }, state: null, curves: [] },
      ] },
      { index: 1, parent: null, element: 'TRACK', attrs: { name: 'Vox F', sasTrackId: VOX_F }, plugins: [], audioClips: [{ attrs: { source: '/elsewhere/vox-f.wav', start: '0.5', offset: '0.1', gain: '-3' } }] },
    ],
  };
}

function build(): BuiltPlan {
  return buildConvertPlan({
    store,
    projectId: fx.projectId,
    runId: RUN,
    snapshotSha: 'd'.repeat(64),
    takenAt: '2026-11-18T00:00:00.000Z',
    edit: edit() as never,
    clones: new Map(clones.map((c) => [c.key, c])),
    instrumentView: { instrumentIds: new Set<string>(), instrumentNames: new Set<string>() },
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
const details = (items: Array<{ what: string; detail?: string }>, what: string): string => items.find((d) => d.what === what)?.detail ?? '';

beforeAll(async () => {
  fx = await buildV1Fixture('s680');
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's680-')));
  // renders where v1 writes them: beside the project (./vocal_renders) and under userData (~app/...); a freeze stem
  fs.mkdirSync(path.join(fx.userData, 'projects', 'vocal_renders'), { recursive: true });
  const renderA = path.join(fx.userData, 'projects', 'vocal_renders', 'vox-a.wav');
  fs.writeFileSync(renderA, makeWav(9600, 11));
  fs.mkdirSync(path.join(fx.userData, 'audio'), { recursive: true });
  const renderB = path.join(fx.userData, 'audio', 'vox-b.wav');
  fs.writeFileSync(renderB, makeWav(9600, 12));
  const stemDir = path.join(fx.userData, 'audio', fx.projectId, 'frozen', 'tracks');
  fs.mkdirSync(stemDir, { recursive: true });
  const stemPaths = [VOX_B, VOX_C].map(id => path.join(stemDir, `${id}-stem.wav`));
  for (const stem of stemPaths) fs.writeFileSync(stem, makeWav(4800, 13));
  const snap = path.join(scratch, 'snapshot.sqlite');
  const ro = new Database(fx.dbPath, { readonly: true, fileMustExist: true });
  ro.prepare('VACUUM INTO ?').run(snap);
  ro.close();
  const c = new Database(snap);
  c.pragma('journal_mode = DELETE');
  const track = c.prepare(
    `INSERT INTO tracks (id, project_id, scene_id, track_index, display_name, role, midi_data, volume, binding_status, plugin_id, content_type) VALUES (?, ?, ?, ?, ?, 'vocals', '[]', 0.7, 'bound', ?, 'audio')`
  );
  track.run(VOX_A, fx.projectId, fx.ids.sceneA, 20, 'Vox A', T2V);
  track.run(VOX_B, fx.projectId, fx.ids.sceneA, 21, 'Vox B', T2V);
  track.run(VOX_C, fx.projectId, fx.ids.sceneB, 22, 'Vox C', T2V);
  track.run(VOX_D, fx.projectId, fx.ids.sceneB, 23, 'Vox D', T2V);
  track.run(VOX_E, fx.projectId, fx.ids.sceneA, 24, 'Vox E', T2V);
  track.run(VOX_F, fx.projectId, fx.ids.sceneA, 25, 'Vox F', T2V);
  track.run(VOX_G, fx.projectId, fx.ids.sceneB, 26, 'Vox G', T2V);
  track.run(VOX_H, fx.projectId, fx.ids.sceneB, 27, 'Vox H', T2V);
  track.run(VOX_I, fx.projectId, fx.ids.sceneB, 28, 'Vox I', T2V);
  const pd = c.prepare(`INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value) VALUES (?, ?, ?, 'scene', ?, ?, ?)`);
  pd.run('r-a', T2V, fx.projectId, fx.ids.sceneA, `track:${VOX_A}:audio_file_path`, JSON.stringify('./vocal_renders/vox-a.wav'));
  pd.run('r-b', T2V, fx.projectId, fx.ids.sceneA, `track:${VOX_B}:audio_file_path`, JSON.stringify('~app/audio/vox-b.wav'));
  pd.run('r-b-off', T2V, fx.projectId, fx.ids.sceneA, `track:${VOX_B}:offset_samples`, JSON.stringify(4800));
  pd.run('r-b-cue', T2V, fx.projectId, fx.ids.sceneA, `track:${VOX_B}:cue_points`, JSON.stringify({ sample_rate: 48000, points: [] }));
  pd.run('r-c', T2V, fx.projectId, fx.ids.sceneB, `track:${VOX_C}:audio_file_path`, JSON.stringify('./vocal_renders/gone.wav'));
  pd.run('r-e', T2V, fx.projectId, fx.ids.sceneA, `track:${VOX_E}:audio_file_path`, JSON.stringify('./vocal_renders/vox-a.wav'));
  pd.run('r-f', T2V, fx.projectId, fx.ids.sceneA, `track:${VOX_F}:audio_file_path`, JSON.stringify('./vocal_renders/vox-a.wav'));
  pd.run('r-f-off', T2V, fx.projectId, fx.ids.sceneA, `track:${VOX_F}:offset_samples`, JSON.stringify(96000));
  pd.run('r-g', T2V, fx.projectId, fx.ids.sceneB, `track:${VOX_G}:audio_file_path`, JSON.stringify(path.join(fx.userData, 'audio', 'vox-b.wav')));
  pd.run('r-h', T2V, fx.projectId, fx.ids.sceneB, `track:${VOX_H}:audio_file_path`, JSON.stringify('vocal_renders/vox-a.wav'));
  const fz = c.prepare(`INSERT INTO track_freezes (id, project_id, scene_id, track_id, track_kind, freeze_hash, wav_path, clip_gain_db, is_active, created_at) VALUES (?, ?, ?, ?, 'synth', 'h', ?, 0, 1, '2026-11-10T10:00:00.000Z')`);
  fz.run('fz-b', fx.projectId, fx.ids.sceneA, VOX_B, path.join(stemDir, `${VOX_B}-stem.wav`));
  fz.run('fz-c', fx.projectId, fx.ids.sceneB, VOX_C, path.join(stemDir, `${VOX_C}-stem.wav`));
  fz.run('fz-i', fx.projectId, fx.ids.sceneB, VOX_I, path.join(stemDir, 'gone-stem.wav'));
  c.close();
  store = new ReadonlyLegacyStore(snap);
  fs.mkdirSync(path.join(scratch, 'run'));
  clones = await clonePass(collectCloneRequests(store, fx.projectId, { userData: fx.userData }), path.join(scratch, 'run'), syntheticCloneDeps(fx.root, [...fx.mediaFiles, renderA, renderB, ...stemPaths]));
});
afterAll(() => {
  store.close();
  fx.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('S-680: where v1 keeps a render, and the clone requests', () => {
  it("each audio-content row's latest audio_file_path, resolved as v1 resolves it (./ the project, ~app/ the userData)", () => {
    const r = audioContentRenders(store, fx.projectId, fx.userData);
    expect(r.get(VOX_A)?.source).toBe(path.join(fx.userData, 'projects', 'vocal_renders', 'vox-a.wav'));
    expect(r.get(VOX_B)).toEqual(expect.objectContaining({ source: path.join(fx.userData, 'audio', 'vox-b.wav'), offsetSamples: 4800 }));
    expect(r.has(VOX_D)).toBe(false);
    // without the userData an app-relative render cannot be resolved (never guessed)
    expect(audioContentRenders(store, fx.projectId, null).get(VOX_B)?.source).toBeNull();
    const keys = collectCloneRequests(store, fx.projectId, { userData: fx.userData }).map((x) => x.key);
    expect(keys).toEqual(expect.arrayContaining([renderCloneKey(VOX_A), renderCloneKey(VOX_B), renderCloneKey(VOX_C)]));
  });
});

describe('S-680: a generated audio track arrives as its render', () => {
  it('an unfrozen one: the render as its one audio clip, no instrument (no default Surge XT)', () => {
    const p = build();
    const a = trackOf(p, 'Vox A');
    expect(a.chain).toEqual([]);
    const clip = (a.audioClips as Array<{ $audioClip: Record<string, unknown> }>)[0]?.$audioClip;
    expect(clip).toEqual(expect.objectContaining({ startFrames: 0, offsetFrames: 0, lengthFrames: null, gainDb: 0, tileToScene: false }));
    expect(p.files[clip?.file as string]).toBe(clones.find((x) => x.key === renderCloneKey(VOX_A))?.rel);
    expect(details(p.report.different, RENDER_CARRIED)).toContain('Vox A');
    expect(details(p.report.different, 'tracks with no instrument get the default Surge XT')).not.toContain('Vox');
  });

  it('a frozen one with its render: carried live on the render at its stored place, no convert.freeze (nothing to unfreeze into Surge)', () => {
    const p = build();
    const b = trackOf(p, 'Vox B');
    expect(b.chain).toEqual([]);
    expect((b.audioClips as Array<{ $audioClip: Record<string, unknown> }>)[0]?.$audioClip).toEqual(expect.objectContaining({ startFrames: 4800, offsetFrames: 0 }));
    expect(byCommand(p, 'convert.freeze').some((i) => i.params.trackId === b.id)).toBe(false);
    expect(details(p.report.different, RENDER_FROZEN_LIVE)).toContain('Vox B');
  });

  it('a frozen one whose render is missing: kept frozen on its stem (no Surge to unfreeze into), reported', () => {
    const p = build();
    const c = trackOf(p, 'Vox C');
    expect(c.chain).toEqual([]);
    expect(c.audioClips).toEqual([]);
    expect(byCommand(p, 'convert.freeze').some((i) => i.params.trackId === c.id)).toBe(true);
    expect(details(p.report.different, RENDER_FROZEN_KEPT)).toContain('Vox C');
    expect(details(p.report.notCarried, RENDER_NOT_CARRIED)).toContain('Vox C: its render file is missing');
  });

  it('one with no render stored: silent, no instrument, reported', () => {
    const p = build();
    const d = trackOf(p, 'Vox D');
    expect(d.chain).toEqual([]);
    expect(d.audioClips).toEqual([]);
    expect(details(p.report.notCarried, RENDER_NOT_CARRIED)).toContain('Vox D: no render is stored for it');
  });

  itConverts('the plan validates against convert-plan/1 and names no v1 path', () => {
    const p = build();
    expect(new Ajv2020({ strict: false, allErrors: true }).compile(planSchema)(JSON.parse(canonicalJson(p.plan)))).toBe(true);
    expect(canonicalJson(p.plan.intents)).not.toContain(fx.userData);
  });
});

describe('S-680 red team: effects, Edit placement, path forms, a freeze with nothing to play', () => {
  it("an audio-content track's Edit effects are kept, in order, each with its flag, and no instrument", () => {
    const e = trackOf(build(), 'Vox E');
    const chain = e.chain as Array<Record<string, unknown>>;
    expect(chain.map((x) => (x.$external ? 'external' : x.type))).toEqual(['tracktion', 'external']);
    expect(chain[0]).toEqual(expect.objectContaining({ type: 'tracktion', builtin: 'reverb', enabled: true }));
    expect((chain[1]?.$external as { enabled: boolean }).enabled).toBe(false);
    expect((e.audioClips as unknown[]).length).toBe(1);
  });

  it("the Edit's clip places the render (what v1 plays), not offset_samples", () => {
    const clip = ((trackOf(build(), 'Vox F').audioClips as Array<{ $audioClip: Record<string, unknown> }>)[0] as { $audioClip: Record<string, unknown> }).$audioClip;
    // 48 kHz render: start 0.5 s = 24000 frames, offset 0.1 s = 4800 frames, gain -3 dB (offset_samples 96000 ignored)
    expect(clip).toEqual(expect.objectContaining({ startFrames: 24000, offsetFrames: 4800, gainDb: -3 }));
  });

  it('an absolute render path carries; one with no ./ or ~app/ prefix is unresolvable and reported', () => {
    const p = build();
    expect((trackOf(p, 'Vox G').audioClips as unknown[]).length).toBe(1);
    expect(audioContentRenders(store, fx.projectId, fx.userData).get(VOX_H)?.source).toBeNull();
    expect(trackOf(p, 'Vox H').audioClips).toEqual([]);
    expect(details(p.report.notCarried, RENDER_NOT_CARRIED)).toContain('Vox H: its render path cannot be resolved');
  });

  it('a frozen one with neither render nor stem: reported live and silent, never "kept frozen"', () => {
    const p = build();
    const i = trackOf(p, 'Vox I');
    expect(i.audioClips).toEqual([]);
    expect(byCommand(p, 'convert.freeze').some((x) => x.params.trackId === i.id)).toBe(false);
    expect(details(p.report.different, RENDER_FROZEN_SILENT)).toBe('Vox I');
    expect(details(p.report.different, RENDER_FROZEN_KEPT)).not.toContain('Vox I');
  });
});
