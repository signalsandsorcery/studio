/**
 * @jest-environment node
 *
 * S-711: the trial guard's RENDER MODE, `SAS_TRIAL_CORE_RENDER_ALLOW=arrangement` with `SAS_TRIAL_RENDER_OUT=<scratch>`,
 * on top of edit mode (S-704). It admits a layer stem registration into the open edit package, the arrangement transport
 * and arrangement renders whose every output is under the scratch folder; it keeps refusing arrangement writes,
 * undo/redo and plugin state. Inert unset; ignored when packaged or without edit mode. Every path here is under a
 * fresh tmp folder (the "home" and its D-452 folders are fakes made there); nothing of the real home is touched.
 */
const mockPackaged = { value: false };
jest.mock('electron', () => ({
  app: {
    get isPackaged(): boolean {
      return mockPackaged.value;
    },
  },
}));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  HARD_DENIED,
  MACOS_DATA_VOLUME,
  RENDER_MODE_HARD_DENY_OVERRIDES,
  RENDER_MODE_RULES,
  TRIAL_CORE_EDIT_ALLOW_ENV,
  TRIAL_CORE_EDIT_PACKAGE_ENV,
  TRIAL_CORE_METHOD_ALLOW_ENV,
  TRIAL_CORE_RENDER_ALLOW_ENV,
  TRIAL_RENDER_OUT_ENV,
  TRIAL_RENDER_EXTERNALS_ENV,
  TRIAL_RENDER_MIN_FREE_BYTES,
  trialMakeRenderFolder,
  trialRemoveRenderFolder,
  madeFolderRefusal,
  trialRenderFolderRefusal,
  TRIAL_STEM_OPTION_KEYS,
  TRIAL_STEM_RECIPE,
  classifyCoreMethod,
  coreMethodGate,
  logTrialCoreGuardBootLines,
  noteTrialCoreRenderCacheDir,
  parseTrialEdit,
  parseTrialRender,
  trialProtectedRootIds,
  trialProtectedRoots,
  trialRenderModeActive,
  _resetTrialCoreGuardsForTests,
  _setTrialFreeBytesForTests,
  type TrialAllowConfig,
  type TrialEditConfig,
  type TrialEditContext,
  type TrialRenderConfig,
  type TrialStripKind,
} from '../trial-core-guards';
import { CORE_STEM_RECIPE } from '../core-arrangement-transport';
import { notOnWindows } from '../../../test/helpers/not-on-windows';

const itOnMac = notOnWindows('render mode is off there');

// Edit mode is refused on Windows (trial-core-guards.windows.test.ts): its own rules run here as on macOS.
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeAll(() => Object.defineProperty(process, 'platform', { ...realPlatform, value: 'darwin' }));
afterAll(() => Object.defineProperty(process, 'platform', realPlatform));

const ENVS = [TRIAL_CORE_METHOD_ALLOW_ENV, TRIAL_CORE_EDIT_ALLOW_ENV, TRIAL_CORE_EDIT_PACKAGE_ENV, TRIAL_CORE_RENDER_ALLOW_ENV, TRIAL_RENDER_OUT_ENV, TRIAL_RENDER_EXTERNALS_ENV];
const GIB = 1024 ** 3;
const TRACK = '0b7d4c1e-5a8f-4f61-9d0e-3c2b1a0f9e8d';
const SCENE = '2d9f6e3a-7cab-4b83-9f2a-5e4d3c2b1a0f';
const BUS = '1c8e5d2f-6b9a-4a72-8e1f-4d3c2b1a0f9e';
const KINDS: Record<string, TrialStripKind> = { [TRACK]: 'track', [SCENE]: 'scene', [BUS]: 'bus' };
const stripKind = (id: string): TrialStripKind | null => KINDS[id] ?? null;

const realpath = (p: string): string | null => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};
const statId = (p: string): string => {
  const st = fs.statSync(p, { bigint: true });
  return `${st.dev}:${st.ino}`;
};

function replaceGeneratedFolder(folder: string): void {
  const originalId = statId(folder);
  // Keep the original inode allocated while making its replacement.
  fs.renameSync(folder, `${folder}-original`);
  fs.mkdirSync(folder);
  expect(statId(folder)).not.toBe(originalId);
}
const lstatKind = (p: string): 'missing' | 'file' | 'other' => {
  try {
    return fs.lstatSync(p).isFile() ? 'file' : 'other';
  } catch (e: unknown) {
    return (e as { code?: string }).code === 'ENOENT' ? 'missing' : 'other';
  }
};

let T: string; // the tmp world
let HOME: string; // a fake home with fake D-452 folders
let SAS: string; // fake live S&S data
let ALBUM: string; // fake album
let OUT: string; // the scratch root
let PKG: string; // the edit package (inside the trial folder, beside OUT)
let CACHE: string; // the core's render cache, under OUT
let EDIT: TrialEditConfig;
let RENDER: TrialRenderConfig;
let CFG: TrialAllowConfig;
let CTX: TrialEditContext;

beforeAll(() => {
  T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's711-')));
  HOME = path.join(T, 'home');
  SAS = path.join(HOME, 'Library', 'Application Support', 'signals-and-sorcery');
  ALBUM = path.join(HOME, 'Desktop', 'SignalsAndSorcery-Album');
  for (const d of [SAS, ALBUM]) fs.mkdirSync(d, { recursive: true });
  OUT = path.join(T, 'trial', 'out');
  PKG = path.join(T, 'trial', 'Jazz Funk.sasproject');
  CACHE = path.join(OUT, 'home', 'Library', 'Application Support', 'sas-core', 'render-cache-core');
  for (const d of [OUT, PKG, CACHE, path.join(OUT, 'bounce')]) fs.mkdirSync(d, { recursive: true });
  const e = parseTrialEdit('mix', PKG, true, false, realpath, HOME, statId);
  if (!e.edit) throw new Error(`edit mode did not parse: ${e.ignored.join('; ')}`);
  EDIT = e.edit;
  const r = parseTrialRender('arrangement', OUT, EDIT, false, realpath, HOME, statId);
  if (!r.render) throw new Error(`render mode did not parse: ${r.ignored.join('; ')}`);
  RENDER = r.render;
  CFG = { extras: new Set(['arrangement.applyOps', 'arrangement.setTrackMix']), unfreezeTrackId: null, edit: EDIT, render: RENDER };
  // OUT/bounce stands for a folder the guard made (trialMakeRenderFolder records real path -> dev:ino)
  const bounce = path.join(OUT, 'bounce');
  CTX = {
    stripKind,
    openPath: PKG,
    realpath,
    statId,
    renderCacheDir: CACHE,
    renderJobs: new Set(['arr-render-1']),
    lstatKind,
    renderFolders: new Map([[bounce, statId(bounce)]]),
    freeBytes: () => 100 * GIB,
    enabledExternals: () => 0,
  };
});
afterAll(() => {
  fs.rmSync(T, { recursive: true, force: true });
});

let warn: jest.SpyInstance;
beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  mockPackaged.value = false;
  for (const e of ENVS) delete process.env[e];
  _resetTrialCoreGuardsForTests();
});
afterEach(() => {
  for (const e of ENVS) delete process.env[e];
  jest.restoreAllMocks();
});

const v = (method: string, params: Record<string, unknown>, ctx: Partial<TrialEditContext> = {}, cfg: TrialAllowConfig = CFG) =>
  classifyCoreMethod(method, params, cfg, new Map(), { ...CTX, ...ctx });
const allow = (method: string, params: Record<string, unknown>, ctx: Partial<TrialEditContext> = {}): boolean => v(method, params, ctx).allow;

const stem = (over: Record<string, unknown> = {}, opt: Record<string, unknown> = {}, reg: Record<string, unknown> = {}): Record<string, unknown> => ({
  sceneId: SCENE,
  options: { loopBars: 8, bpm: 120, timeSigNumerator: 4, timeSigDenominator: 4, bitDepth: 32, normaliseByRMS: false, peakLimitEnabled: false, neutralizePan: true, neutralizeVolume: true, trackIds: [TRACK], sampleRate: 48000, ...opt },
  register: { kind: 'stem', sceneId: SCENE, trackId: TRACK, recipe: TRIAL_STEM_RECIPE, ...reg },
  ...over,
});
const render = (paths: string[], extra: Record<string, unknown> = {}): Record<string, unknown> => ({ outputs: paths.map((p) => ({ path: p })), bitDepth: 32, tailSeconds: 0, ...extra });

describe('parseTrialRender (the switch)', () => {
  it('inert unset; a lone SAS_TRIAL_RENDER_OUT is named as ignored', () => {
    expect(parseTrialRender(undefined, undefined, EDIT, false, realpath, HOME, statId)).toEqual({ render: null, ignored: [] });
    expect(parseTrialRender('', OUT, EDIT, false, realpath, HOME, statId).render).toBeNull();
    expect(parseTrialRender('', OUT, EDIT, false, realpath, HOME, statId).ignored[0]).toContain(TRIAL_RENDER_OUT_ENV);
  });
  it('ignored in a packaged app, and without edit mode', () => {
    expect(parseTrialRender('arrangement', OUT, EDIT, true, realpath, HOME, statId)).toEqual({ render: null, ignored: [`${TRIAL_CORE_RENDER_ALLOW_ENV} is ignored in a packaged app`] });
    expect(parseTrialRender('arrangement', OUT, null, false, realpath, HOME, statId).render).toBeNull();
  });
  it('only "arrangement"; the scratch root absolute, without . or .., existing, readable home', () => {
    for (const [a, o] of [['1', OUT], ['mix', OUT], ['arrangement', 'relative/out'], ['arrangement', `${OUT}/../out`], ['arrangement', path.join(T, 'missing')], ['arrangement', '']] as const) {
      expect(parseTrialRender(a, o, EDIT, false, realpath, HOME, statId).render).toBeNull();
    }
    expect(parseTrialRender('arrangement', OUT, EDIT, false, realpath, null, statId).render).toBeNull();
  });
  it('a scratch root under a D-452 folder (string, symlink, firmlink identity) is refused', () => {
    const inside = path.join(SAS, 'renders');
    fs.mkdirSync(inside, { recursive: true });
    const link = path.join(T, 'sneaky-out');
    fs.symlinkSync(ALBUM, link);
    expect(parseTrialRender('arrangement', inside, EDIT, false, realpath, HOME, statId).render).toBeNull();
    expect(parseTrialRender('arrangement', link, EDIT, false, realpath, HOME, statId).render).toBeNull();
    if (fs.existsSync(`${MACOS_DATA_VOLUME}${ALBUM}`)) {
      expect(parseTrialRender('arrangement', `${MACOS_DATA_VOLUME}${ALBUM}`, EDIT, false, realpath, HOME, statId).render).toBeNull();
    }
  });
  it('a scratch root holding the real home or a D-452 folder is refused', () => {
    expect(parseTrialRender('arrangement', HOME, EDIT, false, realpath, HOME, statId).render).toBeNull();
    expect(parseTrialRender('arrangement', T, EDIT, false, realpath, HOME, statId).render).toBeNull();
    expect(parseTrialRender('arrangement', path.join(HOME, 'Library'), EDIT, false, realpath, HOME, statId).render).toBeNull();
    // identity form: a link to the home's parent
    const up = path.join(OUT, 'up');
    fs.symlinkSync(T, up);
    expect(parseTrialRender('arrangement', up, EDIT, false, realpath, HOME, statId).render).toBeNull();
    fs.unlinkSync(up);
  });
  it('a good scratch root parses (given and real forms)', () => {
    expect(RENDER).toEqual({ mode: 'arrangement', outPath: OUT, outReal: OUT, outId: statId(OUT), externals: false });
    expect(parseTrialRender('arrangement', OUT, EDIT, false, realpath, HOME, statId, '1').render?.externals).toBe(true);
    const odd = parseTrialRender('arrangement', OUT, EDIT, false, realpath, HOME, statId, 'yes');
    expect(odd.render?.externals).toBe(false);
    expect(odd.ignored[0]).toContain(TRIAL_RENDER_EXTERNALS_ENV);
  });
});

describe('render mode off: nothing changes', () => {
  it('without render mode, the stem render and the arrangement render stay hard-denied, play is refused', () => {
    const noRender: TrialAllowConfig = { ...CFG, render: null, extras: new Set() };
    expect(v('scene.renderOnly', stem(), {}, noRender)).toEqual({ allow: false, reason: HARD_DENIED.get('scene.renderOnly') });
    expect(v('arrangement.renderStart', render([path.join(OUT, 'mix.wav')]), {}, noRender).allow).toBe(false);
    expect(v('arrangement.play', {}, {}, noRender).allow).toBe(false);
  });
  it('the overrides are exactly the three render names', () => {
    expect([...RENDER_MODE_HARD_DENY_OVERRIDES].sort()).toEqual(['arrangement.renderCancel', 'arrangement.renderStart', 'scene.renderOnly']);
    for (const m of RENDER_MODE_HARD_DENY_OVERRIDES) expect(HARD_DENIED.has(m)).toBe(true);
  });
  it('the stem recipe literal is the app\'s', () => {
    expect(TRIAL_STEM_RECIPE).toBe(CORE_STEM_RECIPE);
  });
});

describe('scene.renderOnly (the stem registration)', () => {
  itOnMac('the renderCoreStems request passes (with and without the device rate)', () => {
    expect(allow('scene.renderOnly', stem())).toBe(true);
    const noRate = stem();
    delete (noRate.options as Record<string, unknown>).sampleRate;
    expect(allow('scene.renderOnly', noRate)).toBe(true);
  });
  it('without register, or any other register shape, refused', () => {
    const bare = stem();
    delete bare.register;
    expect(allow('scene.renderOnly', bare)).toBe(false);
    expect(allow('scene.renderOnly', stem({}, {}, { kind: 'freeze' }))).toBe(false);
    expect(allow('scene.renderOnly', stem({}, {}, { recipe: 'stems/evil' }))).toBe(false);
    expect(allow('scene.renderOnly', stem({}, {}, { sceneId: '9f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0' }))).toBe(false);
    expect(allow('scene.renderOnly', stem({}, {}, { path: '/tmp/x.wav' }))).toBe(false);
    expect(allow('scene.renderOnly', stem({ register: null }))).toBe(false);
  });
  it('options off the stem recipe, a trackIds other than [trackId], or an extra top-level key: refused', () => {
    expect(TRIAL_STEM_OPTION_KEYS).toContain('trackIds');
    expect(allow('scene.renderOnly', stem({}, { layerCut: { kind: 'entry', beat: 0 } }))).toBe(false);
    expect(allow('scene.renderOnly', stem({}, { restorePluginState: true }))).toBe(false);
    expect(allow('scene.renderOnly', stem({}, { trackIds: [TRACK, TRACK] }))).toBe(false);
    expect(allow('scene.renderOnly', stem({}, { trackIds: [] }))).toBe(false);
    expect(allow('scene.renderOnly', stem({ outputPath: path.join(OUT, 'x.wav') }))).toBe(false);
  });
  it('a scene or track not in the open document, a bus as the track: refused', () => {
    expect(allow('scene.renderOnly', stem({}, {}, {}), { stripKind: () => null })).toBe(false);
    expect(allow('scene.renderOnly', stem({}, { trackIds: [BUS] }, { trackId: BUS }))).toBe(false);
  });
  it('only while the edit package is the one open', () => {
    expect(allow('scene.renderOnly', stem(), { openPath: null })).toBe(false);
    expect(allow('scene.renderOnly', stem(), { openPath: path.join(T, 'trial', 'Other.sasproject') })).toBe(false);
  });
  it('the core render cache: unknown, outside the scratch root, a D-452 folder, a link out: refused', () => {
    expect(allow('scene.renderOnly', stem(), { renderCacheDir: null })).toBe(false);
    expect(allow('scene.renderOnly', stem(), { renderCacheDir: undefined })).toBe(false);
    expect(allow('scene.renderOnly', stem(), { renderCacheDir: path.join(HOME, 'Library', 'Application Support', 'sas-core', 'render-cache-core') })).toBe(false);
    expect(allow('scene.renderOnly', stem(), { renderCacheDir: path.join(SAS, 'render-cache') })).toBe(false);
    const link = path.join(OUT, 'cache-link');
    fs.symlinkSync(SAS, link);
    expect(allow('scene.renderOnly', stem(), { renderCacheDir: link })).toBe(false);
    fs.unlinkSync(link);
    expect(allow('scene.renderOnly', stem(), { renderCacheDir: PKG })).toBe(false);
  });
  itOnMac('r2: a track with enabled External slots (or an unreadable chain) is refused unless SAS_TRIAL_RENDER_EXTERNALS=1', () => {
    expect(v('scene.renderOnly', stem(), { enabledExternals: () => 2 }).reason).toContain(TRIAL_RENDER_EXTERNALS_ENV);
    expect(allow('scene.renderOnly', stem(), { enabledExternals: () => null })).toBe(false);
    expect(allow('scene.renderOnly', stem(), { enabledExternals: undefined })).toBe(false);
    const withExt: TrialAllowConfig = { ...CFG, render: { ...RENDER, externals: true } };
    expect(v('scene.renderOnly', stem(), { enabledExternals: () => 2 }, withExt).allow).toBe(true);
  });
  itOnMac('r3: the track must be in the scene the request names, even with the Externals opt-in', () => {
    const inScene = (s: string, t: string): number | null => (s === SCENE && t === TRACK ? 0 : null);
    expect(allow('scene.renderOnly', stem(), { enabledExternals: inScene })).toBe(true);
    const OTHER_TRACK = '3e0a7f4b-8dbc-4c94-a03b-6f5e4d3c2b1a';
    const kinds = (id: string): TrialStripKind | null => (id === OTHER_TRACK ? 'track' : stripKind(id));
    const other = stem({}, { trackIds: [OTHER_TRACK] }, { trackId: OTHER_TRACK });
    expect(v('scene.renderOnly', other, { stripKind: kinds, enabledExternals: inScene }).reason).toContain('is not a track of the scene');
    const withExt: TrialAllowConfig = { ...CFG, render: { ...RENDER, externals: true } };
    expect(v('scene.renderOnly', other, { stripKind: kinds, enabledExternals: inScene }, withExt).allow).toBe(false);
  });
  itOnMac('r2: under 20 GiB free (or unknown) on the scratch volume, a stem render is refused', () => {
    expect(allow('scene.renderOnly', stem(), { freeBytes: () => TRIAL_RENDER_MIN_FREE_BYTES - 1 })).toBe(false);
    expect(allow('scene.renderOnly', stem(), { freeBytes: () => null })).toBe(false);
    expect(allow('scene.renderOnly', stem(), { freeBytes: () => TRIAL_RENDER_MIN_FREE_BYTES })).toBe(true);
  });
});

describe('the arrangement transport', () => {
  it('play / stop / seek / loop / render lock / meters with their exact keys pass', () => {
    expect(allow('arrangement.play', { arrangementId: 'a1' })).toBe(true);
    expect(allow('arrangement.play', { arrangementId: 'a1', fromSeconds: 12.5 })).toBe(true);
    expect(allow('arrangement.stop', {})).toBe(true);
    expect(allow('arrangement.stop', { returnToStart: true })).toBe(true);
    expect(allow('arrangement.setPosition', { seconds: 3 })).toBe(true);
    expect(allow('arrangement.setPosition', { seconds: 3, rollIn: true })).toBe(true);
    expect(allow('arrangement.setLoopRange', { clear: true, arrangementId: 'a1' })).toBe(true);
    expect(allow('arrangement.setLoopRange', { startFrame: 0, endFrame: 96000, arrangementId: 'a1' })).toBe(true);
    expect(allow('arrangement.setRenderLock', { held: true, kind: 'arrangement-prep' })).toBe(true);
    expect(allow('arrangement.setLevelStreaming', { enabled: true, intervalMs: 50 })).toBe(true);
    for (const m of ['arrangement.getState', 'arrangement.getPosition', 'arrangement.getLevels', 'arrangement.getDoc']) expect(allow(m, {})).toBe(true);
  });
  it('bad values or extra keys are refused; play and loop need the edit package open; stop never does', () => {
    expect(allow('arrangement.play', { fromSeconds: -1 })).toBe(false);
    expect(allow('arrangement.play', { fromSeconds: Number.NaN })).toBe(false);
    expect(allow('arrangement.play', { arrangementId: 'a1', seq: 3 })).toBe(false);
    expect(allow('arrangement.play', { arrangementId: 'a1' }, { openPath: null })).toBe(false);
    expect(allow('arrangement.setLoopRange', { clear: true }, { openPath: null })).toBe(false);
    expect(allow('arrangement.stop', {}, { openPath: null })).toBe(true);
    expect(allow('arrangement.stop', { returnToStart: 'yes' })).toBe(false);
    expect(allow('arrangement.setLoopRange', { startFrame: 10, endFrame: 10 })).toBe(false);
    expect(allow('arrangement.setLoopRange', { startFrame: 0.5, endFrame: 10 })).toBe(false);
    expect(allow('arrangement.setLoopRange', { clear: true, startFrame: 0, endFrame: 10 })).toBe(false);
    expect(allow('arrangement.setRenderLock', { held: 'true' })).toBe(false);
    expect(allow('arrangement.setPosition', { seconds: 1, arrangementId: 'a1' })).toBe(false);
  });
});

describe('arrangement.renderStart (outputs under the scratch root only)', () => {
  it('the export\'s outputs form and the single path form under the scratch root pass; status and own-job cancel pass', () => {
    expect(v('arrangement.renderStart', render([path.join(OUT, 'bounce', 'Mix.wav'), path.join(OUT, 'bounce', 'Bass.wav')]))).toEqual(expect.objectContaining({ allow: true, edit: 'render' }));
    expect(allow('arrangement.renderStart', render([path.join(OUT, 'Mix.wav')], {}))).toBe(true);
    expect(allow('arrangement.renderStart', { path: path.join(OUT, 'Mix.wav'), trackKeys: [`${SCENE}|${TRACK}`], bitDepth: 24 })).toBe(true);
    expect(allow('arrangement.renderStart', { outputs: [{ path: path.join(OUT, 'b.wav'), trackKeys: ['k'], preBus: true }] })).toBe(true);
    expect(allow('arrangement.renderStatus', { jobId: 'arr-render-9' })).toBe(true);
    expect(allow('arrangement.renderCancel', { jobId: 'arr-render-1' })).toBe(true);
  });
  it('renderCancel of a job this guard did not let start is refused', () => {
    expect(allow('arrangement.renderCancel', { jobId: 'arr-render-2' })).toBe(false);
    expect(allow('arrangement.renderCancel', { jobId: 'arr-render-1' }, { renderJobs: undefined })).toBe(false);
  });
  it('relative, . or .., outside the root, a missing folder: refused', () => {
    expect(allow('arrangement.renderStart', render(['bounce/Mix.wav']))).toBe(false);
    expect(allow('arrangement.renderStart', render([`${OUT}/../escape.wav`]))).toBe(false);
    expect(allow('arrangement.renderStart', render([`${OUT}/./Mix.wav`]))).toBe(false);
    expect(allow('arrangement.renderStart', render([path.join(T, 'trial', 'Mix.wav')]))).toBe(false);
    expect(allow('arrangement.renderStart', render([path.join(OUT, 'nope', 'Mix.wav')]))).toBe(false);
    // one bad output refuses the whole job
    expect(allow('arrangement.renderStart', render([path.join(OUT, 'ok.wav'), path.join(T, 'bad.wav')]))).toBe(false);
  });
  it('a folder link out of the root, an existing link or folder at the path: refused', () => {
    const out = path.join(T, 'elsewhere');
    fs.mkdirSync(out, { recursive: true });
    const dirLink = path.join(OUT, 'dir-link');
    fs.symlinkSync(out, dirLink);
    expect(allow('arrangement.renderStart', render([path.join(dirLink, 'Mix.wav')]))).toBe(false);
    const fileLink = path.join(OUT, 'file-link.wav');
    fs.symlinkSync(path.join(out, 'target.wav'), fileLink);
    expect(allow('arrangement.renderStart', render([fileLink]))).toBe(false);
    expect(allow('arrangement.renderStart', render([path.join(OUT, 'bounce')]))).toBe(false);
    // an existing regular file is overwritten by the core: allowed (it is under the root)
    fs.writeFileSync(path.join(OUT, 'old.wav'), '');
    expect(allow('arrangement.renderStart', render([path.join(OUT, 'old.wav')]))).toBe(true);
    // unknown lstat (no probe): fail closed
    expect(allow('arrangement.renderStart', render([path.join(OUT, 'Mix.wav')]), { lstatKind: undefined })).toBe(false);
  });
  it('the edit package, the D-452 folders (string, link, firmlink): refused', () => {
    expect(allow('arrangement.renderStart', render([path.join(PKG, 'stems', 'x.wav')]))).toBe(false);
    expect(allow('arrangement.renderStart', render([path.join(PKG, 'x.wav')]))).toBe(false);
    expect(allow('arrangement.renderStart', render([path.join(SAS, 'x.wav')]))).toBe(false);
    expect(allow('arrangement.renderStart', render([path.join(ALBUM, 'x.wav')]))).toBe(false);
    const toAlbum = path.join(OUT, 'album-link');
    fs.symlinkSync(ALBUM, toAlbum);
    expect(allow('arrangement.renderStart', render([path.join(toAlbum, 'x.wav')]))).toBe(false);
    fs.unlinkSync(toAlbum);
    expect(allow('arrangement.renderStart', render([`${MACOS_DATA_VOLUME}${ALBUM}/x.wav`]))).toBe(false);
  });
  it('r2: a folder under the root that the guard did not make, or one swapped since it made it: refused', () => {
    const manual = path.join(OUT, 'manual');
    fs.mkdirSync(manual);
    expect(allow('arrangement.renderStart', render([path.join(manual, 'Mix.wav')]))).toBe(false);
    const swapped = path.join(OUT, 'swap');
    fs.mkdirSync(swapped);
    const made = new Map([...(CTX.renderFolders ?? new Map<string, string>()), [swapped, statId(swapped)]]);
    expect(allow('arrangement.renderStart', render([path.join(swapped, 'Mix.wav')]), { renderFolders: made })).toBe(true);
    replaceGeneratedFolder(swapped);
    expect(allow('arrangement.renderStart', render([path.join(swapped, 'Mix.wav')]), { renderFolders: made })).toBe(false);
  });
  it('r2: the root\'s dev:ino at send must be the boot one', () => {
    const other: TrialRenderConfig = { ...RENDER, outId: '1:2' };
    expect(classifyCoreMethod('arrangement.renderStart', render([path.join(OUT, 'Mix.wav')]), { ...CFG, render: other }, new Map(), CTX).allow).toBe(false);
    const none: TrialRenderConfig = { ...RENDER, outId: undefined };
    expect(classifyCoreMethod('arrangement.renderStart', render([path.join(OUT, 'Mix.wav')]), { ...CFG, render: none }, new Map(), CTX).allow).toBe(false);
  });
  it('r2: the render is bounded: tail 0..30, finite start/end >= 0, start < end, at most 64 outputs, 20 GiB free', () => {
    const at = path.join(OUT, 'Mix.wav');
    expect(allow('arrangement.renderStart', render([at], { tailSeconds: 30 }))).toBe(true);
    for (const tailSeconds of [31, -1, Number.POSITIVE_INFINITY, Number.NaN, '5']) expect(allow('arrangement.renderStart', render([at], { tailSeconds }))).toBe(false);
    expect(allow('arrangement.renderStart', render([at], { startSeconds: 0, endSeconds: 60 }))).toBe(true);
    for (const extra of [{ startSeconds: -1 }, { endSeconds: Number.POSITIVE_INFINITY }, { startSeconds: 10, endSeconds: 10 }, { endSeconds: '9' }]) {
      expect(allow('arrangement.renderStart', render([at], extra))).toBe(false);
    }
    const many = (n: number): string[] => Array.from({ length: n }, (_, i) => path.join(OUT, `o${i}.wav`));
    expect(allow('arrangement.renderStart', render(many(64)))).toBe(true);
    expect(allow('arrangement.renderStart', render(many(65)))).toBe(false);
    expect(allow('arrangement.renderStart', render([at]), { freeBytes: () => 19 * GIB })).toBe(false);
    expect(allow('arrangement.renderStart', render([at]), { freeBytes: undefined })).toBe(false);
  });
  it('a scratch root swapped for a link since boot: refused', () => {
    const fake: TrialRenderConfig = { ...RENDER, outPath: path.join(T, 'swapped') };
    fs.symlinkSync(path.join(T, 'trial'), fake.outPath);
    expect(classifyCoreMethod('arrangement.renderStart', render([path.join(OUT, 'Mix.wav')]), { ...CFG, render: fake }, new Map(), CTX).allow).toBe(false);
  });
  it('no stat at send (identity unknown) and the package closed: refused', () => {
    expect(allow('arrangement.renderStart', render([path.join(OUT, 'Mix.wav')]), { statId: undefined })).toBe(false);
    expect(allow('arrangement.renderStart', render([path.join(OUT, 'Mix.wav')]), { openPath: null })).toBe(false);
  });
  it('malformed requests: both forms, none, extra keys, bus keys at the top with outputs', () => {
    expect(allow('arrangement.renderStart', { path: path.join(OUT, 'a.wav'), outputs: [{ path: path.join(OUT, 'b.wav') }] })).toBe(false);
    expect(allow('arrangement.renderStart', {})).toBe(false);
    expect(allow('arrangement.renderStart', { ...render([path.join(OUT, 'a.wav')]), cacheDir: OUT })).toBe(false);
    expect(allow('arrangement.renderStart', { outputs: [{ path: path.join(OUT, 'a.wav'), dir: '/' }] })).toBe(false);
    expect(allow('arrangement.renderStart', { ...render([path.join(OUT, 'a.wav')]), busKeys: ['x'] })).toBe(false);
    expect(allow('arrangement.renderStart', { outputs: [] })).toBe(false);
  });
});

describe('what render mode keeps refusing', () => {
  it('arrangement writes, undo / redo and bus FX, even when an env extra names them', () => {
    for (const m of ['arrangement.applyOps', 'arrangement.setTrackMix', 'arrangement.insert', 'arrangement.patch', 'arrangement.build', 'arrangement.clear', 'arrangement.setSceneMix', 'arrangement.setBusMix', 'arrangement.setHearWithout', 'arrangement.syncAck', 'arrangement.undo', 'arrangement.redo', 'arrangement.undoRemoteBatch', 'arrangement.setBusFxParam', 'arrangement.setBusFxState', 'arrangement.showBusFxEditor', 'arrangement.render']) {
      expect({ m, allow: allow(m, {}) }).toEqual({ m, allow: false });
    }
  });
  it('plugin presets and parameters, other renders and bounces, project writes, intent undo', () => {
    for (const m of ['plugin.setParameter', 'plugin.setState', 'plugin.setRawState', 'plugin.loadFxpPreset', 'plugin.setCurrentProgram', 'plugin.load', 'scene.renderBasis', 'scene.renderCancel', 'track.freezeSwap', 'jobs.cancel', 'bounce.start', 'render.anything', 'project.saveAs', 'intent.undo', 'intent.redo', 'panelBus.setFxParam']) {
      expect({ m, allow: allow(m, {}) }).toEqual({ m, allow: false });
    }
  });
  it('render mode has exactly its ten rules', () => {
    expect(RENDER_MODE_RULES.size).toBe(10);
  });
});

describe('the process switch (env)', () => {
  const setEnv = (): void => {
    process.env[TRIAL_CORE_METHOD_ALLOW_ENV] = '1';
    process.env[TRIAL_CORE_EDIT_ALLOW_ENV] = 'mix';
    process.env[TRIAL_CORE_EDIT_PACKAGE_ENV] = PKG;
    process.env[TRIAL_CORE_RENDER_ALLOW_ENV] = 'arrangement';
    process.env[TRIAL_RENDER_OUT_ENV] = OUT;
  };
  /** The real disk may be under the floor: the volume's free space is faked (statfs only). */
  const space = (bytes: number): void => {
    _setTrialFreeBytesForTests(() => bytes);
  };
  const open = (): void => {
    const g = coreMethodGate('project.open', { path: PKG }, { stripKind });
    if (g.refused) throw new Error(g.refused.message);
    g.replied({ result: {} });
  };

  it('boot line, active; inert unset', () => {
    expect(trialRenderModeActive()).toBe(false);
    setEnv();
    const lines = logTrialCoreGuardBootLines();
    expect(lines.some((l) => l.includes(`${TRIAL_CORE_RENDER_ALLOW_ENV}=arrangement: render mode`) && l.includes(OUT))).toBe(true);
    expect(trialRenderModeActive()).toBe(true);
  });

  it('ignored in a packaged app (and every guard is off there)', () => {
    setEnv();
    mockPackaged.value = true;
    expect(trialRenderModeActive()).toBe(false);
  });

  it('ignored without edit mode, with one line', () => {
    setEnv();
    delete process.env[TRIAL_CORE_EDIT_ALLOW_ENV];
    delete process.env[TRIAL_CORE_EDIT_PACKAGE_ENV];
    const lines = logTrialCoreGuardBootLines();
    expect(trialRenderModeActive()).toBe(false);
    expect(lines.some((l) => l.includes(TRIAL_CORE_RENDER_ALLOW_ENV) && l.includes('render mode stays off'))).toBe(true);
  });

  itOnMac('a stem render: refused until the cache folder is noted, then allowed with the package open', () => {
    setEnv();
    space(100 * GIB);
    open();
    const ext = { stripKind, enabledExternals: (): number => 0 };
    expect(coreMethodGate('scene.renderOnly', stem(), ext).refused?.data.errorCode).toBe('TRIAL_METHOD_REFUSED');
    noteTrialCoreRenderCacheDir(CACHE);
    expect(coreMethodGate('scene.renderOnly', stem(), ext).refused).toBeNull();
    // the writer's resolver not passed: the chain is unknown, refused; an External on it: refused without the opt-in
    expect(coreMethodGate('scene.renderOnly', stem(), { stripKind }).refused).not.toBeNull();
    expect(coreMethodGate('scene.renderOnly', stem(), { stripKind, enabledExternals: () => 1 }).refused?.data.details.reason).toContain(TRIAL_RENDER_EXTERNALS_ENV);
    process.env[TRIAL_RENDER_EXTERNALS_ENV] = '1';
    expect(coreMethodGate('scene.renderOnly', stem(), { stripKind, enabledExternals: () => 1 }).refused).toBeNull();
    space(5 * GIB);
    expect(coreMethodGate('scene.renderOnly', stem(), ext).refused?.data.details.reason).toContain('GiB free');
    space(100 * GIB);
    noteTrialCoreRenderCacheDir(path.join(HOME, 'Library', 'Application Support', 'sas-core', 'render-cache-core'));
    expect(coreMethodGate('scene.renderOnly', stem(), ext).refused).not.toBeNull();
  });

  it('renderCancel is admitted only for a job id the guard saw start', () => {
    setEnv();
    space(100 * GIB);
    open();
    expect(coreMethodGate('arrangement.renderCancel', { jobId: 'arr-render-7' }).refused).not.toBeNull();
    const g = coreMethodGate('arrangement.renderStart', render([path.join(OUT, 'Mix.wav')]));
    expect(g.refused).toBeNull();
    if (!g.refused) g.replied({ result: { jobId: 'arr-render-7', outputs: 1 } });
    expect(coreMethodGate('arrangement.renderCancel', { jobId: 'arr-render-7' }).refused).toBeNull();
    expect(warn).toHaveBeenCalled();
  });

  it('r2: trialRenderFolderRefusal: null when not a trial run; refused with render mode off; only the root or guard folders', () => {
    expect(trialRenderFolderRefusal(OUT)).toBeNull();
    process.env[TRIAL_CORE_METHOD_ALLOW_ENV] = '1';
    expect(trialRenderFolderRefusal(OUT)).toEqual({ refused: expect.stringContaining(TRIAL_CORE_RENDER_ALLOW_ENV) });
    setEnv();
    expect(trialRenderFolderRefusal(path.join(OUT, 'bounce'))).toEqual({ refused: expect.stringContaining('neither') });
    expect(trialRenderFolderRefusal(path.join(T, 'trial'))).toEqual({ refused: expect.any(String) });
    expect(trialRenderFolderRefusal(path.join(os.userInfo().homedir, 'Desktop', 'SignalsAndSorcery-Album'))).toEqual({ refused: expect.stringMatching(/album|protected folder/) });
    space(100 * GIB);
    expect(trialRenderFolderRefusal(OUT)).toEqual({ ok: true });
    space(19 * GIB);
    expect(trialRenderFolderRefusal(OUT)).toEqual({ refused: expect.stringContaining('GiB free') });
  });

  it('r2: trialMakeRenderFolder makes one level only, in an admitted folder, never an existing name', () => {
    setEnv();
    space(100 * GIB);
    expect(() => trialMakeRenderFolder(path.join(T, 'trial', 'x'))).toThrow();
    expect(fs.existsSync(path.join(T, 'trial', 'x'))).toBe(false);
    expect(() => trialMakeRenderFolder(path.join(OUT, 'a', 'b'))).toThrow();
    expect(fs.existsSync(path.join(OUT, 'a'))).toBe(false);
    const made = trialMakeRenderFolder(path.join(OUT, 'made'));
    expect(made).toBe(path.join(OUT, 'made'));
    expect(() => trialMakeRenderFolder(path.join(OUT, 'made'))).toThrow();
    open();
    expect(coreMethodGate('arrangement.renderStart', render([path.join(OUT, 'made', 'Mix.wav')])).refused).toBeNull();
  });

  it('r3: madeFolderRefusal: the new folder must sit in the checked parent (path and dev:ino)', () => {
    const made = path.join(OUT, 'r3-made');
    fs.mkdirSync(made);
    expect(madeFolderRefusal(made, OUT, statId(OUT), realpath, statId)).toBeNull();
    expect(madeFolderRefusal(made, path.join(T, 'trial'), statId(path.join(T, 'trial')), realpath, statId)).toContain('not in the folder that was checked');
    expect(madeFolderRefusal(made, OUT, '1:2', realpath, statId)).toContain('replaced');
    expect(madeFolderRefusal(made, OUT, statId(OUT), () => path.join(T, 'elsewhere', 'r3-made'), statId)).toContain('not in the folder');
    expect(madeFolderRefusal(made, OUT, statId(OUT), () => null, statId)).toContain('does not resolve');
  });

  it('r3: trialMakeRenderFolder makes the folder at the checked parent\'s REAL path (an alias of the root is followed)', () => {
    setEnv();
    space(100 * GIB);
    const alias = path.join(T, 'out-alias');
    fs.symlinkSync(OUT, alias);
    const made = trialMakeRenderFolder(path.join(alias, 'via-alias'));
    expect(made).toBe(path.join(OUT, 'via-alias'));
    expect(fs.lstatSync(made).isDirectory()).toBe(true);
    fs.unlinkSync(alias);
  });

  it('r3: trialRemoveRenderFolder removes only a folder the guard made, while its dev:ino is the recorded one', () => {
    setEnv();
    space(100 * GIB);
    const made = trialMakeRenderFolder(path.join(OUT, 'to-discard'));
    fs.writeFileSync(path.join(made, 'Mix.wav'), '');
    expect(trialRemoveRenderFolder(made)).toBe(true);
    expect(fs.existsSync(made)).toBe(false);
    expect(trialRemoveRenderFolder(made)).toBe(false); // no longer recorded
    const manual = path.join(OUT, 'not-ours');
    fs.mkdirSync(manual);
    expect(trialRemoveRenderFolder(manual)).toBe(false);
    expect(fs.existsSync(manual)).toBe(true);
    const swapped = trialMakeRenderFolder(path.join(OUT, 'swapped-after'));
    replaceGeneratedFolder(swapped);
    expect(trialRemoveRenderFolder(swapped)).toBe(false);
    expect(fs.existsSync(swapped)).toBe(true);
  });

  it('r3: the free-space seam is for jest only', () => {
    const id = process.env.JEST_WORKER_ID;
    delete process.env.JEST_WORKER_ID;
    try {
      expect(() => _setTrialFreeBytesForTests(() => 1)).toThrow(/jest only/);
    } finally {
      process.env.JEST_WORKER_ID = id;
    }
  });

  it('a D-452 stat root set holds the fake roots (sanity of the fixture)', () => {
    expect(trialProtectedRootIds(trialProtectedRoots(HOME), statId).size).toBe(2);
  });
});
