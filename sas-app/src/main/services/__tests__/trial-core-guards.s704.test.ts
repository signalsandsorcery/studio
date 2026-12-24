/**
 * @jest-environment node
 *
 * S-704 (plan S-699 §13.3 as amended by rev 6 §15.4): the trial guard's EDIT MODE, `SAS_TRIAL_CORE_EDIT_ALLOW=mix` with
 * `SAS_TRIAL_CORE_EDIT_PACKAGE=<path>`. It admits only the four mix writes (exact keys, finite ranges, a strip of the
 * open document; pan on a track; mute and solo on a track or bus), the bus strip on an existing bus, the two meter
 * streams, and the edit package's open / save / close. Undo and redo stay hard-denied; every other hard denial is
 * unchanged. Inert unset; ignored when packaged or without the allowlist.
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
  EDIT_MODE_HARD_DENY_OVERRIDES,
  EDIT_MODE_RULES,
  HARD_DENIED,
  TRIAL_CORE_EDIT_ALLOW_ENV,
  TRIAL_CORE_EDIT_PACKAGE_ENV,
  TRIAL_CORE_METHOD_ALLOW_ENV,
  TRIAL_CORE_UNFREEZE_ALLOW_ENV,
  TRIAL_METHOD_REFUSED,
  busStripVerdict,
  classifyCoreMethod,
  coreMethodGate,
  logTrialCoreGuardBootLines,
  mixSubmitVerdict,
  parseTrialEdit,
  trialEditAcceptedMixSeqs,
  trialEditBootLine,
  trialEditModeActive,
  trialEditOpenPath,
  _resetTrialCoreGuardsForTests,
  hasDotSegment,
  trialProtectedRootIds,
  trialUnderProtectedId,
  trialProtectedRoots,
  type TrialStatId,
  underTrialProtectedRoot,
  type TrialAllowConfig,
  type TrialEditContext,
  type TrialStripKind,
} from '../trial-core-guards';
import { notOnWindows } from '../../../test/helpers/not-on-windows';

const itOnMac = notOnWindows('edit mode is off there');

// Edit mode is refused on Windows (trial-core-guards.windows.test.ts): its own rules run here as on macOS.
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeAll(() => Object.defineProperty(process, 'platform', { ...realPlatform, value: 'darwin' }));
afterAll(() => Object.defineProperty(process, 'platform', realPlatform));

const ENVS = [TRIAL_CORE_METHOD_ALLOW_ENV, TRIAL_CORE_UNFREEZE_ALLOW_ENV, TRIAL_CORE_EDIT_ALLOW_ENV, TRIAL_CORE_EDIT_PACKAGE_ENV];
const PKG = '/private/tmp/s704/Jazz Funk.sasproject';
const OTHER_PKG = '/private/tmp/s704/Other.sasproject';
const TRACK = '0b7d4c1e-5a8f-4f61-9d0e-3c2b1a0f9e8d';
const BUS = '1c8e5d2f-6b9a-4a72-8e1f-4d3c2b1a0f9e';
const SCENE = '2d9f6e3a-7cab-4b83-9f2a-5e4d3c2b1a0f';
const STRANGER = '9f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0';
const KINDS: Record<string, TrialStripKind> = { [TRACK]: 'track', [BUS]: 'bus', [SCENE]: 'scene' };
const stripKind = (id: string): TrialStripKind | null => KINDS[id] ?? null;
const HOME = '/Users/someone';
const ROOTS = trialProtectedRoots(HOME);
const EDIT = { mode: 'mix' as const, packagePaths: new Set([PKG]), packagePath: PKG, protectedRoots: ROOTS };
const CFG: TrialAllowConfig = { extras: new Set(), unfreezeTrackId: null, edit: EDIT };
/** A send-time realpath over a pretend filesystem: every absolute path is its own real path. */
const identity = (p: string): string | null => p.replace(/\/+$/, '');
const CTX: TrialEditContext = { stripKind, openPath: PKG, realpath: identity };
const OFF: TrialAllowConfig = { extras: new Set(), unfreezeTrackId: null };

const mix = (command: string, params: Record<string, unknown>): Record<string, unknown> => ({ command, params, actor: 'user' });
const batch = (...intents: Array<{ command: string; params: Record<string, unknown> }>): Record<string, unknown> => ({ command: 'intent.batch', params: { intents }, actor: 'user' });
const allow = (method: string, params: Record<string, unknown>, ctx: TrialEditContext = CTX): boolean => classifyCoreMethod(method, params, CFG, new Map(), ctx).allow;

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

describe('the mix writes (pure)', () => {
  it('each of the four, on the strips it names, in range, passes', () => {
    expect(mixSubmitVerdict(mix('mix.setLevel', { strip: TRACK, levelDb: -6 }), CTX)).toEqual(expect.objectContaining({ allow: true, edit: 'mix' }));
    for (const strip of [TRACK, BUS, SCENE]) expect(allow('intent.submit', mix('mix.setLevel', { strip, levelDb: -60 }))).toBe(true);
    expect(allow('intent.submit', mix('mix.setLevel', { strip: SCENE, levelDb: 6 }))).toBe(true);
    expect(allow('intent.submit', mix('mix.setPan', { strip: TRACK, pan: -1 }))).toBe(true);
    expect(allow('intent.submit', mix('mix.setPan', { strip: TRACK, pan: 1 }))).toBe(true);
    for (const strip of [TRACK, BUS]) {
      expect(allow('intent.submit', mix('mix.setMute', { strip, muted: true }))).toBe(true);
      expect(allow('intent.submit', mix('mix.setSolo', { strip, soloed: false }))).toBe(true);
    }
    // the envelope the app sends (actor, group, baseSeq)
    expect(allow('intent.submit', { ...mix('mix.setLevel', { strip: TRACK, levelDb: 0 }), group: 'g1', baseSeq: 12 })).toBe(true);
  });

  it('the lone shape admits the optional batch keys (batchId, firstBaseSeq, firstBaseEpoch), and no other', () => {
    expect(allow('intent.submit', { ...mix('mix.setLevel', { strip: TRACK, levelDb: -1 }), batchId: 'b1', firstBaseSeq: 4, firstBaseEpoch: 'e1' })).toBe(true);
    expect(allow('intent.submit', { ...mix('mix.setLevel', { strip: TRACK, levelDb: -1 }), batchId: 'b1', intents: [] })).toBe(false);
  });

  it('a command that is not a string (an array that stringifies to a mix command) is refused, lone or in a batch', () => {
    const arr = { command: ['mix.setLevel'], params: { strip: TRACK, levelDb: -1 } };
    expect(allow('intent.submit', batch({ command: 'mix.setLevel', params: { strip: TRACK, levelDb: -1 } }, arr as never))).toBe(false);
    expect(allow('intent.submit', batch(arr as never, { command: 'mix.setMute', params: { strip: TRACK, muted: true } }))).toBe(false);
    expect(allow('intent.submit', { ...arr, actor: 'user' })).toBe(false);
    expect(allow('intent.submit', batch({ command: { toString: (): string => 'mix.setLevel' }, params: { strip: TRACK, levelDb: -1 } } as never, { command: 'mix.setMute', params: { strip: TRACK, muted: true } }))).toBe(false);
  });

  it('params that are not a plain object (an array, a class instance, a prototype-chained object) are refused', () => {
    class P { strip = TRACK; levelDb = -1; }
    const chained = Object.create({ inherited: true }) as Record<string, unknown>;
    chained.strip = TRACK;
    chained.levelDb = -1;
    for (const params of [[TRACK, -1], new P(), chained]) {
      expect(allow('intent.submit', { command: 'mix.setLevel', params, actor: 'user' })).toBe(false);
    }
    expect(allow('intent.submit', { command: 'mix.setLevel', params: Object.assign(Object.create(null) as object, { strip: TRACK, levelDb: -1 }), actor: 'user' })).toBe(true);
  });

  it('a strip not in the open document (or no document) is refused', () => {
    expect(allow('intent.submit', mix('mix.setLevel', { strip: STRANGER, levelDb: -6 }))).toBe(false);
    expect(allow('intent.submit', mix('mix.setLevel', { strip: TRACK, levelDb: -6 }), { stripKind: () => null, openPath: PKG })).toBe(false);
    // the default context (no resolver) knows no strip: fail closed
    expect(classifyCoreMethod('intent.submit', mix('mix.setLevel', { strip: TRACK, levelDb: -6 }), CFG).allow).toBe(false);
  });

  it('pan on a bus or scene, scene mute, scene solo: refused', () => {
    expect(allow('intent.submit', mix('mix.setPan', { strip: BUS, pan: 0 }))).toBe(false);
    expect(allow('intent.submit', mix('mix.setPan', { strip: SCENE, pan: 0 }))).toBe(false);
    expect(allow('intent.submit', mix('mix.setMute', { strip: SCENE, muted: true }))).toBe(false);
    expect(allow('intent.submit', mix('mix.setSolo', { strip: SCENE, soloed: true }))).toBe(false);
  });

  it('NaN, ±Infinity, out of range, a string, a missing value: refused', () => {
    for (const levelDb of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 6.01, -60.01, 100, '-6', null]) {
      expect(allow('intent.submit', mix('mix.setLevel', { strip: TRACK, levelDb }))).toBe(false);
    }
    for (const pan of [Number.NaN, 1.01, -1.01, Number.POSITIVE_INFINITY, '0']) expect(allow('intent.submit', mix('mix.setPan', { strip: TRACK, pan }))).toBe(false);
    for (const muted of [1, 'true', null]) expect(allow('intent.submit', mix('mix.setMute', { strip: TRACK, muted }))).toBe(false);
    expect(allow('intent.submit', mix('mix.setSolo', { strip: TRACK, soloed: 0 }))).toBe(false);
    expect(allow('intent.submit', mix('mix.setLevel', { strip: TRACK }))).toBe(false);
  });

  it('an extra key, derived, a wrong value key, an extra envelope key: refused', () => {
    expect(allow('intent.submit', mix('mix.setLevel', { strip: TRACK, levelDb: -6, derived: true }))).toBe(false);
    expect(allow('intent.submit', mix('mix.setLevel', { strip: TRACK, levelDb: -6, derivedBasis: 3 }))).toBe(false);
    expect(allow('intent.submit', mix('mix.setLevel', { strip: TRACK, levelDb: -6, extra: 1 }))).toBe(false);
    expect(allow('intent.submit', mix('mix.setMute', { strip: TRACK, mute: true }))).toBe(false);
    expect(allow('intent.submit', mix('mix.setSolo', { strip: TRACK, solo: true }))).toBe(false);
    expect(allow('intent.submit', { ...mix('mix.setLevel', { strip: TRACK, levelDb: -6 }), derived: true })).toBe(false);
    expect(allow('intent.submit', { ...mix('mix.setLevel', { strip: TRACK, levelDb: -6 }), actor: 7 })).toBe(false);
  });

  it('mix.setVolumeAutomation and every other mix command: refused', () => {
    expect(allow('intent.submit', mix('mix.setVolumeAutomation', { strip: TRACK, points: [] }))).toBe(false);
    expect(allow('intent.submit', mix('mix.setVolumeAutomation', { strip: TRACK, points: [], derived: true }))).toBe(false);
    expect(allow('intent.submit', mix('mix.setSend', { strip: TRACK, levelDb: -6 }))).toBe(false);
  });

  it('a batch of only the four passes; a batch with anything else (or empty, or nested keys) is refused', () => {
    const lvl = { command: 'mix.setLevel', params: { strip: TRACK, levelDb: -3 } };
    const mute = { command: 'mix.setMute', params: { strip: BUS, muted: true } };
    expect(mixSubmitVerdict(batch(lvl, mute), CTX)).toEqual(expect.objectContaining({ allow: true, edit: 'mix' }));
    expect(allow('intent.submit', { ...batch(lvl, mute), batchId: 'b', firstBaseSeq: 3, firstBaseEpoch: 'e' })).toBe(true);
    const freeze = { command: 'meta.patch', params: { target: { kind: 'track', id: TRACK }, set: { 'app.freeze': { v: 1 } }, remove: [] } };
    expect(allow('intent.submit', batch(lvl, freeze))).toBe(false);
    expect(allow('intent.submit', batch(lvl, { command: 'track.rename', params: { trackId: TRACK, name: 'x' } }))).toBe(false);
    expect(allow('intent.submit', batch(lvl, { command: 'mix.setVolumeAutomation', params: { strip: TRACK, points: [] } }))).toBe(false);
    expect(allow('intent.submit', batch(lvl, { command: 'mix.setPan', params: { strip: SCENE, pan: 0 } }))).toBe(false);
    expect(allow('intent.submit', batch(lvl, { command: 'mix.setLevel', params: { strip: TRACK, levelDb: -3 }, derived: true } as never))).toBe(false);
    expect(allow('intent.submit', { command: 'intent.batch', params: { intents: [lvl], other: 1 }, actor: 'user' })).toBe(false);
    expect(allow('intent.submit', batch())).toBe(false);
  });

  it('the app.freeze re-base still passes in edit mode (its own rule, unchanged)', () => {
    const freeze = { command: 'meta.patch', params: { target: { kind: 'track', id: TRACK }, set: { 'app.freeze': { v: 1 } }, remove: [] } };
    expect(classifyCoreMethod('intent.submit', batch(freeze, freeze), CFG, new Map(), CTX)).toEqual(expect.objectContaining({ allow: true, uses: ['rebase'] }));
  });

  it('edit mode off: every mix write is refused exactly as at 46263d3b', () => {
    expect(classifyCoreMethod('intent.submit', mix('mix.setLevel', { strip: TRACK, levelDb: -6 }), OFF, new Map(), CTX).allow).toBe(false);
    expect(classifyCoreMethod('panelBus.setVolume', { panelBusId: BUS, volumeDb: -6 }, OFF, new Map(), CTX).allow).toBe(false);
    expect(classifyCoreMethod('scene.setLevelStreaming', { enabled: true }, OFF).allow).toBe(false);
    expect(classifyCoreMethod('project.save', {}, OFF, new Map(), CTX).allow).toBe(false);
    expect(classifyCoreMethod('project.close', {}, OFF, new Map(), CTX).allow).toBe(false);
    expect(classifyCoreMethod('project.open', { path: OTHER_PKG }, OFF).allow).toBe(true);
  });
});

describe('S-733 (mgmt ruling on #69): the alt-group pins in edit mode', () => {
  it('altGroups.setPinned stays refused in edit mode (session-only, but not a trial write); getState is a read', () => {
    expect(allow('altGroups.setPinned', { sceneId: SCENE, groupId: 'g', pinned: true })).toBe(false);
    expect(allow('altGroups.setPinned', { groupId: 'g', pinned: false })).toBe(false);
    expect(allow('altGroups.getState', { sceneId: SCENE })).toBe(true);
    expect(EDIT_MODE_RULES.has('altGroups.setPinned')).toBe(false);
  });
});

describe('the bus strip, the meters (pure)', () => {
  it('panelBus.setVolume / setMute / setSolo on an existing bus pass', () => {
    expect(busStripVerdict('panelBus.setVolume', { panelBusId: BUS, volumeDb: -6, actor: 'user' }, CTX)).toEqual(expect.objectContaining({ allow: true, edit: 'mix' }));
    expect(allow('panelBus.setMute', { panelBusId: BUS, muted: true, actor: 'user', group: 'g' })).toBe(true);
    expect(allow('panelBus.setSolo', { panelBusId: BUS, solo: false, actor: 'user' })).toBe(true);
  });

  it('a track, a scene or an unknown id is not a bus; bad values and extra keys are refused', () => {
    for (const id of [TRACK, SCENE, STRANGER]) expect(allow('panelBus.setVolume', { panelBusId: id, volumeDb: -6, actor: 'user' })).toBe(false);
    for (const volumeDb of [Number.NaN, 7, -61, Number.POSITIVE_INFINITY]) expect(allow('panelBus.setVolume', { panelBusId: BUS, volumeDb, actor: 'user' })).toBe(false);
    expect(allow('panelBus.setMute', { panelBusId: BUS, muted: 'yes', actor: 'user' })).toBe(false);
    expect(allow('panelBus.setSolo', { panelBusId: BUS, soloed: true, actor: 'user' })).toBe(false);
    expect(allow('panelBus.setVolume', { panelBusId: BUS, volumeDb: -6, derived: true })).toBe(false);
  });

  it('panelBus.create, routeTrack, destroy stay refused (a panel with no bus fails harmlessly); every hard bus write too', () => {
    for (const m of ['panelBus.create', 'panelBus.routeTrack', 'panelBus.destroy']) expect(allow(m, { panelBusId: BUS, sceneId: SCENE, trackId: TRACK })).toBe(false);
    for (const m of ['panelBus.setFxParam', 'panelBus.setFxState', 'panelBus.setFxEnabled', 'panelBus.loadFx', 'panelBus.setSidechain', 'panelBus.setMotion']) {
      expect(allow(m, { panelBusId: BUS })).toBe(false);
    }
  });

  it('scene.setLevelStreaming and panelBus.setLevelStreaming pass (S-703 meters)', () => {
    expect(allow('scene.setLevelStreaming', { enabled: true })).toBe(true);
    expect(allow('panelBus.setLevelStreaming', { enabled: false, intervalMs: 66 })).toBe(true);
  });
});

describe('undo, redo and every other hard denial (pure)', () => {
  it('intent.undo / intent.redo stay refused in edit mode (rev 6 option (d))', () => {
    for (const m of ['intent.undo', 'intent.redo', 'arrangement.undo', 'arrangement.redo']) {
      expect(allow(m, { actor: 'user' })).toBe(false);
      expect(allow(m, { actor: 'user', baseSeq: 5 })).toBe(false);
    }
  });

  it('every hard-denied method except project.save / project.close is still refused in edit mode, whatever the params', () => {
    expect([...EDIT_MODE_HARD_DENY_OVERRIDES].sort()).toEqual(['project.close', 'project.save']);
    for (const m of HARD_DENIED.keys()) {
      if (EDIT_MODE_HARD_DENY_OVERRIDES.has(m)) continue;
      for (const params of [{}, { strip: TRACK, levelDb: 0 }, { panelBusId: BUS, volumeDb: 0 }, { path: PKG }]) {
        expect(classifyCoreMethod(m, params, CFG, new Map(), CTX).allow).toBe(false);
      }
    }
    for (const m of ['render.start', 'bounce.render', 'recording.start']) expect(allow(m, {})).toBe(false);
  });

  itOnMac('edit mode changes exactly the methods its rule table names (mutant: a new edit rule needs a row)', () => {
    const probes: Record<string, Record<string, unknown>> = {
      'intent.submit': mix('mix.setLevel', { strip: TRACK, levelDb: -1 }),
      'panelBus.setVolume': { panelBusId: BUS, volumeDb: -1 },
      'panelBus.setMute': { panelBusId: BUS, muted: true },
      'panelBus.setSolo': { panelBusId: BUS, solo: true },
      'scene.setLevelStreaming': { enabled: true },
      'panelBus.setLevelStreaming': { enabled: true },
      'project.open': { path: PKG },
      'project.save': {},
      'project.close': {},
      // S-731: the song's action log, into the edit package only.
      'actions.append': { entries: [{ kind: 'intent' }] },
    };
    expect(Object.keys(probes).sort()).toEqual([...EDIT_MODE_RULES.keys()].sort());
    for (const [m, p] of Object.entries(probes)) {
      expect(classifyCoreMethod(m, p, CFG, new Map(), CTX).allow).toBe(true);
    }
  });

  it('other writes stay refused: entity.setData, meta.patch of another key, scene writes, arrangement writes, saveAs, new, load', () => {
    expect(allow('intent.submit', mix('entity.setData', { target: { kind: 'track', id: TRACK }, key: 'k', ref: 'r' }))).toBe(false);
    expect(allow('intent.submit', mix('meta.patch', { target: { kind: 'track', id: TRACK }, set: { 'app.color': 1 }, remove: [] }))).toBe(false);
    expect(allow('intent.submit', mix('scene.setLength', { sceneId: SCENE, bars: 8 }))).toBe(false);
    for (const m of ['data.put', 'journal.put', 'arrangement.applyOps', 'project.saveAs', 'project.new', 'project.load', 'track.setMute', 'scene.setVolume']) {
      expect(allow(m, { path: PKG })).toBe(false);
    }
  });
});

describe('the package path rule (pure)', () => {
  itOnMac('project.open only on the edit package (a trailing slash is normalised)', () => {
    expect(allow('project.open', { path: PKG })).toBe(true);
    expect(allow('project.open', { path: `${PKG}/` })).toBe(true);
    expect(allow('project.open', { path: OTHER_PKG })).toBe(false);
    expect(allow('project.open', { path: 'Jazz Funk.sasproject' })).toBe(false);
    expect(allow('project.open', { path: PKG, extra: 1 })).toBe(false);
    expect(allow('project.open', {})).toBe(false);
  });

  it('a . or .. segment is refused before normalising, even when it lands on the package', () => {
    for (const p of ['/private/tmp/s704/./Jazz Funk.sasproject', '/private/tmp/s704/../s704/Jazz Funk.sasproject', `${PKG}/.`, `${PKG}/..`, '/private/./tmp/s704/Jazz Funk.sasproject']) {
      const v = classifyCoreMethod('project.open', { path: p }, CFG, new Map(), CTX);
      expect(v.allow).toBe(false);
      expect(v.reason).toContain('. or .. segment');
    }
    expect(hasDotSegment('/a/.b/c..d/e')).toBe(false);
    expect(hasDotSegment('/a/../b')).toBe(true);
  });

  itOnMac('at send time the request\'s real path must equal the package\'s; a path that does not resolve is refused', () => {
    // the request (the package's boot-time real form) no longer matches the package's real path (its link was re-pointed)
    const swapped: TrialAllowConfig = { ...CFG, edit: { ...EDIT, packagePaths: new Set(['/tmp/link.sasproject', '/private/real.sasproject']), packagePath: '/tmp/link.sasproject' } };
    const now = (p: string): string | null => (p === '/tmp/link.sasproject' ? '/private/other.sasproject' : identity(p));
    expect(classifyCoreMethod('project.open', { path: '/private/real.sasproject' }, swapped, new Map(), { ...CTX, realpath: now }).allow).toBe(false);
    // the request does not resolve (realpath throws)
    expect(allow('project.open', { path: PKG }, { ...CTX, realpath: (p) => (p === PKG ? null : identity(p)) })).toBe(false);
    // the package itself no longer resolves
    const pkgGone: TrialAllowConfig = { ...CFG, edit: { ...EDIT, packagePaths: new Set([PKG, '/real/pkg.sasproject']), packagePath: '/gone/pkg.sasproject' } };
    expect(classifyCoreMethod('project.open', { path: PKG }, pkgGone, new Map(), { ...CTX, realpath: (p) => (p.startsWith('/gone') ? null : identity(p)) }).allow).toBe(false);
    // no resolver at all: fail closed
    expect(allow('project.open', { path: PKG }, { stripKind, openPath: null })).toBe(false);
    // the given package path resolving to its real form: allowed
    const linked: TrialAllowConfig = { ...CFG, edit: { ...EDIT, packagePaths: new Set(['/tmp/link.sasproject', '/private/real.sasproject']), packagePath: '/tmp/link.sasproject' } };
    const rp = (p: string): string | null => (p.startsWith('/tmp/link.sasproject') || p === '/private/real.sasproject' ? '/private/real.sasproject' : null);
    expect(classifyCoreMethod('project.open', { path: '/tmp/link.sasproject' }, linked, new Map(), { ...CTX, realpath: rp }).allow).toBe(true);
    expect(classifyCoreMethod('project.open', { path: '/private/real.sasproject' }, linked, new Map(), { ...CTX, realpath: rp }).allow).toBe(true);
  });

  itOnMac('D-452: a path under the real home\'s live S&S data or album folders is refused (by string, or by its real path)', () => {
    expect(ROOTS).toEqual([
      `${HOME}/Library/Application Support/signals-and-sorcery`,
      `${HOME}/Desktop/SignalsAndSorcery-Album`,
      `/System/Volumes/Data${HOME}/Library/Application Support/signals-and-sorcery`,
      `/System/Volumes/Data${HOME}/Desktop/SignalsAndSorcery-Album`,
    ]);
    expect(underTrialProtectedRoot(`/System/Volumes/Data${HOME}/Desktop/SignalsAndSorcery-Album/x.sasproject`, ROOTS)).not.toBeNull();
    const live = `${HOME}/Library/Application Support/signals-and-sorcery/projects/x.sasproject`;
    const album = `${HOME}/Desktop/SignalsAndSorcery-Album/Jazz Funk.sasproject`;
    for (const p of [live, album]) {
      const cfg: TrialAllowConfig = { ...CFG, edit: { ...EDIT, packagePaths: new Set([p]), packagePath: p } };
      const seen: string[] = [];
      const v = classifyCoreMethod('project.open', { path: p }, cfg, new Map(), { ...CTX, realpath: (q) => { seen.push(q); return q; } });
      expect(v.allow).toBe(false);
      expect(v.reason).toMatch(/album|protected folder/);
      expect(seen).toEqual([]); // refused before any realpath
    }
    // the package's own string is fine, but the request resolves into the album
    const v = classifyCoreMethod('project.open', { path: PKG }, CFG, new Map(), { ...CTX, realpath: (q) => (q === PKG ? album : identity(q)) });
    expect(v.allow).toBe(false);
    expect(v.reason).toMatch(/album|protected folder/);
    // case-insensitive (APFS), the root itself, and a sibling that only shares a prefix
    expect(underTrialProtectedRoot(`${HOME}/desktop/signalsandsorcery-album/a`, ROOTS)).not.toBeNull();
    expect(underTrialProtectedRoot(`${HOME}/Desktop/SignalsAndSorcery-Album`, ROOTS)).not.toBeNull();
    expect(underTrialProtectedRoot(`${HOME}/Desktop/SignalsAndSorcery-Album-copy/a`, ROOTS)).toBeNull();
  });

  itOnMac('D-452 by file identity (MED-1): a firmlink-style alias (another string, the same dev:ino) is refused; an unrelated path passes; a stat error refuses', () => {
    const ALBUM_ID = '16777230:4242';
    const ALIAS = '/Volumes/Alias of Data/Album';
    const pkgAlias = `${ALIAS}/Jazz Funk.sasproject`;
    const ids = new Map<string, string>([[`${HOME}/Desktop/SignalsAndSorcery-Album`, ALBUM_ID], [ALIAS, ALBUM_ID]]);
    const statId: TrialStatId = (p) => ids.get(p) ?? `1:${p.length}-${p}`;
    const viaAlias: TrialAllowConfig = { ...CFG, edit: { ...EDIT, packagePaths: new Set([pkgAlias]), packagePath: pkgAlias, protectedIds: new Set([ALBUM_ID]) } };
    // the string check cannot see it (not under any root string) ...
    expect(underTrialProtectedRoot(pkgAlias, ROOTS)).toBeNull();
    // ... the identity of an ancestor can
    const v = classifyCoreMethod('project.open', { path: pkgAlias }, viaAlias, new Map(), { ...CTX, statId });
    expect(v.allow).toBe(false);
    expect(v.reason).toContain('file identity');
    expect(trialUnderProtectedId(pkgAlias, new Set([ALBUM_ID]), statId, false)).toBe(ALIAS);
    // an unrelated package with the same root ids: allowed
    const ok: TrialAllowConfig = { ...CFG, edit: { ...EDIT, protectedIds: new Set([ALBUM_ID]) } };
    expect(classifyCoreMethod('project.open', { path: PKG }, ok, new Map(), { ...CTX, statId }).allow).toBe(true);
    // a stat that throws (not "missing") at send: refused, fail closed
    const eacces: TrialStatId = (p) => {
      if (p === '/private/tmp') throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return statId(p);
    };
    const r = classifyCoreMethod('project.open', { path: PKG }, ok, new Map(), { ...CTX, statId: eacces });
    expect(r.allow).toBe(false);
    expect(r.reason).toContain('stat of the path or an ancestor failed');
    // even ENOENT at send refuses (the request resolved, so every level must stat)
    const gone: TrialStatId = (p) => {
      if (p === PKG) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return statId(p);
    };
    expect(classifyCoreMethod('project.open', { path: PKG }, ok, new Map(), { ...CTX, statId: gone }).allow).toBe(false);
    // root ids known but no stat at send: refused
    expect(classifyCoreMethod('project.open', { path: PKG }, ok, new Map(), CTX).allow).toBe(false);
  });

  it('project.save / close only while the edit package is the one the guard let open; params {}', () => {
    for (const m of ['project.save', 'project.close']) {
      expect(allow(m, {})).toBe(true);
      expect(allow(m, {}, { stripKind, openPath: null })).toBe(false);
      expect(allow(m, {}, { stripKind, openPath: OTHER_PKG })).toBe(false);
      expect(allow(m, { path: OTHER_PKG })).toBe(false);
    }
    expect(classifyCoreMethod('project.close', {}, CFG, new Map(), CTX).edit).toBe('close');
  });
});

describe('parse', () => {
  it('unset: off and silent; package without the switch: ignored', () => {
    expect(parseTrialEdit(undefined, undefined, true, false)).toEqual({ edit: null, ignored: [] });
    expect(parseTrialEdit('', PKG, true, false).ignored).toEqual([`${TRIAL_CORE_EDIT_PACKAGE_ENV} applies only with ${TRIAL_CORE_EDIT_ALLOW_ENV}=mix`]);
  });

  itOnMac('set: on with the package (and its real path); packaged, no allowlist, not mix, no or relative path: ignored', () => {
    expect(parseTrialEdit('mix', PKG, true, false)).toEqual({ edit: { mode: 'mix', packagePaths: new Set([PKG]), packagePath: PKG, protectedRoots: [] }, ignored: [] });
    expect(parseTrialEdit('mix', '/tmp/x.sasproject/', true, false, () => '/private/tmp/x.sasproject').edit?.packagePaths).toEqual(new Set(['/tmp/x.sasproject', '/private/tmp/x.sasproject']));
    expect(parseTrialEdit('mix', PKG, true, true)).toEqual({ edit: null, ignored: [`${TRIAL_CORE_EDIT_ALLOW_ENV} is ignored in a packaged app`] });
    expect(parseTrialEdit('mix', PKG, false, false)).toEqual({ edit: null, ignored: [`${TRIAL_CORE_EDIT_ALLOW_ENV} applies only with ${TRIAL_CORE_METHOD_ALLOW_ENV}`] });
    expect(parseTrialEdit('1', PKG, true, false).edit).toBeNull();
    expect(parseTrialEdit('mix,undo', PKG, true, false).edit).toBeNull();
    expect(parseTrialEdit('mix', undefined, true, false).edit).toBeNull();
    expect(parseTrialEdit('mix', 'relative/x.sasproject', true, false).edit).toBeNull();
  });

  itOnMac('D-452 by identity at boot (MED-1): a missing root is skipped, another root stat error keeps edit mode off, an alias package is off', () => {
    const album = `${HOME}/Desktop/SignalsAndSorcery-Album`;
    const live = `${HOME}/Library/Application Support/signals-and-sorcery`;
    const enoent = (): never => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    const statOf = (table: Record<string, string | (() => never)>): TrialStatId => (p) => {
      const e = table[p];
      if (typeof e === 'function') return e();
      if (e !== undefined) return e;
      if (p.startsWith('/System/Volumes/Data/')) return enoent();
      return `1:${p}`;
    };
    // a root that does not exist is skipped; the one that does is kept
    const st = statOf({ [live]: enoent, [album]: '9:9' });
    expect(trialProtectedRootIds(ROOTS, st)).toEqual(new Set(['9:9']));
    const on = parseTrialEdit('mix', PKG, true, false, (p) => p, HOME, st);
    expect(on.edit?.protectedIds).toEqual(new Set(['9:9']));
    // a package whose ancestor is the album by identity (an alias string): off
    const alias = '/Volumes/Alias/Album';
    const off = parseTrialEdit('mix', `${alias}/Song.sasproject`, true, false, (p) => p, HOME, statOf({ [live]: enoent, [album]: '9:9', [alias]: '9:9' }));
    expect(off.edit).toBeNull();
    expect(off.ignored[0]).toMatch(/album|protected folder/);
    // a package not created yet: its missing levels are skipped at boot, the rest still checked
    const notYet = parseTrialEdit('mix', `${alias}/New.sasproject`, true, false, () => null, HOME, statOf({ [live]: enoent, [album]: '9:9', [alias]: '9:9', [`${alias}/New.sasproject`]: enoent }));
    expect(notYet.edit).toBeNull();
    // a root stat error other than missing: off (fail closed)
    const eacces = parseTrialEdit('mix', PKG, true, false, (p) => p, HOME, statOf({ [album]: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } }));
    expect(eacces.edit).toBeNull();
    expect(eacces.ignored[0]).toContain('EACCES');
  });

  itOnMac('D-452 at parse: a package under (or resolving under) the real home\'s folders, a dot segment, or an unreadable home: off', () => {
    const touched: string[] = [];
    const rp = (p: string): string | null => {
      touched.push(p);
      return p;
    };
    const album = `${HOME}/Desktop/SignalsAndSorcery-Album/Song.sasproject`;
    expect(parseTrialEdit('mix', album, true, false, rp, HOME).edit).toBeNull();
    expect(parseTrialEdit('mix', `${HOME}/Library/Application Support/signals-and-sorcery/projects/a.sasproject`, true, false, rp, HOME).edit).toBeNull();
    expect(touched).toEqual([]); // never resolved
    expect(parseTrialEdit('mix', '/tmp/link.sasproject', true, false, () => album, HOME).edit).toBeNull();
    expect(parseTrialEdit('mix', '/tmp/../tmp/x.sasproject', true, false, rp, HOME).edit).toBeNull();
    expect(parseTrialEdit('mix', PKG, true, false, rp, null).edit).toBeNull();
    expect(parseTrialEdit('mix', PKG, true, false, rp, HOME).edit).toEqual({ mode: 'mix', packagePaths: new Set([PKG]), packagePath: PKG, protectedRoots: ROOTS });
  });
});

describe('the process state', () => {
  const setEdit = (pkg: string = PKG): void => {
    process.env[TRIAL_CORE_METHOD_ALLOW_ENV] = '1';
    process.env[TRIAL_CORE_EDIT_ALLOW_ENV] = 'mix';
    process.env[TRIAL_CORE_EDIT_PACKAGE_ENV] = pkg;
  };
  const gate = (m: string, p: Record<string, unknown>): ReturnType<typeof coreMethodGate> => coreMethodGate(m, p, { stripKind });

  it('unset: inert (everything is sent), edit mode off', () => {
    expect(trialEditModeActive()).toBe(false);
    expect(gate('intent.undo', {}).refused).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it('the edit switch without the allowlist: ignored (everything is sent), one line why', () => {
    process.env[TRIAL_CORE_EDIT_ALLOW_ENV] = 'mix';
    process.env[TRIAL_CORE_EDIT_PACKAGE_ENV] = PKG;
    expect(gate('plugin.load', {}).refused).toBeNull();
    expect(trialEditModeActive()).toBe(false);
    expect(warn.mock.calls.some((c) => String(c[0]).includes(`${TRIAL_CORE_EDIT_ALLOW_ENV} applies only with`))).toBe(true);
  });

  it('packaged: the whole guard is off (everything is sent)', () => {
    setEdit();
    mockPackaged.value = true;
    expect(gate('intent.undo', {}).refused).toBeNull();
    expect(trialEditModeActive()).toBe(false);
  });

  it('set: save is refused until the package open is answered; a close answered ends it; reopen works', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's704-open-')));
    try {
      const REAL = path.join(dir, 'Jazz Funk.sasproject');
      fs.mkdirSync(REAL);
      setEdit(REAL);
      expect(trialEditModeActive()).toBe(true);
      expect(gate('project.save', {}).refused?.data.errorCode).toBe(TRIAL_METHOD_REFUSED);
      expect(gate('project.open', { path: OTHER_PKG }).refused?.data.errorCode).toBe(TRIAL_METHOD_REFUSED);
      const open = gate('project.open', { path: REAL });
      if (open.refused) throw new Error(`open refused: ${open.refused.message}`);
      open.written();
      // written, not yet answered: still not open
      expect(gate('project.save', {}).refused).not.toBeNull();
      open.replied({ error: { code: -32000, message: 'NOT_A_PACKAGE' } });
      expect(trialEditOpenPath()).toBeNull();
      const open2 = gate('project.open', { path: `${REAL}/` });
      if (open2.refused) throw new Error('open refused');
      open2.replied({ result: { seq: 3 } });
      expect(trialEditOpenPath()).toBe(REAL);
      expect(gate('project.save', {}).refused).toBeNull();
      const close = gate('project.close', {});
      if (close.refused) throw new Error('close refused');
      close.replied({ result: { success: false } }); // not applied: still open
      expect(trialEditOpenPath()).toBe(REAL);
      close.replied({ result: { success: true } });
      expect(trialEditOpenPath()).toBeNull();
      expect(gate('project.save', {}).refused).not.toBeNull();
      expect(gate('project.close', {}).refused).not.toBeNull();
      const reopen = gate('project.open', { path: REAL });
      if (reopen.refused) throw new Error('reopen refused');
      reopen.replied({ result: {} });
      expect(gate('project.save', {}).refused).toBeNull();
      // a package that does not exist (realpath throws at send) is refused
      fs.rmSync(REAL, { recursive: true, force: true });
      expect(gate('project.open', { path: REAL }).refused?.data.details.reason).toContain('does not resolve');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('set: the package named by a symlink opens by either form; a symlink swapped since boot refuses the old real form', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's704-real-')));
    try {
      const real = path.join(dir, 'Song.sasproject');
      const other = path.join(dir, 'Other.sasproject');
      fs.mkdirSync(real);
      fs.mkdirSync(other);
      const link = path.join(dir, 'link.sasproject');
      fs.symlinkSync(real, link);
      setEdit(link);
      expect(gate('project.open', { path: real }).refused).toBeNull();
      expect(gate('project.open', { path: link }).refused).toBeNull();
      // re-point the link: the boot-time real form no longer resolves to the package
      fs.unlinkSync(link);
      fs.symlinkSync(other, link);
      expect(gate('project.open', { path: real }).refused?.data.details.reason).toContain('does not resolve to the package');
      expect(gate('project.open', { path: other }).refused).not.toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('set, D-452: a package under the REAL home\'s album or live data folder keeps edit mode off', () => {
    const realHome = os.userInfo().homedir;
    for (const pkg of [
      path.join(realHome, 'Desktop', 'SignalsAndSorcery-Album', 'S704 never.sasproject'),
      path.join(realHome, 'Library', 'Application Support', 'signals-and-sorcery', 'projects', 'S704 never.sasproject'),
    ]) {
      _resetTrialCoreGuardsForTests();
      warn.mockClear();
      setEdit(pkg); // the pure parse test proves nothing there is resolved
      expect(trialEditModeActive()).toBe(false);
      expect(warn.mock.calls.some((c) => String(c[0]).includes('or the album'))).toBe(true);
      // the allowlist itself stays on: a mix write is refused as without edit mode
      expect(gate('intent.submit', mix('mix.setLevel', { strip: TRACK, levelDb: -6 })).refused?.data.errorCode).toBe(TRIAL_METHOD_REFUSED);
    }
  });

  it('set: each accepted mix reply\'s seq is recorded (unchanged and refused replies are not); undo stays refused', () => {
    setEdit();
    const a = gate('intent.submit', mix('mix.setLevel', { strip: TRACK, levelDb: -6 }));
    const b = gate('panelBus.setMute', { panelBusId: BUS, muted: true, actor: 'user' });
    const c = gate('intent.submit', mix('mix.setMute', { strip: TRACK, muted: true }));
    const d = gate('intent.submit', mix('mix.setSolo', { strip: TRACK, soloed: true }));
    if (a.refused || b.refused || c.refused || d.refused) throw new Error('refused');
    a.written();
    a.replied({ result: { seq: 310, changed: true, scope: [] } });
    b.replied({ result: { seq: 311 } });
    c.replied({ result: { seq: 311, changed: false } });
    d.replied({ error: { code: -32000, message: 'SEQ_CONFLICT' } });
    expect(trialEditAcceptedMixSeqs()).toEqual([{ method: 'mix.setLevel', seq: 310 }, { method: 'panelBus.setMute', seq: 311 }]);
    const u = gate('intent.undo', { actor: 'user', baseSeq: 311 });
    expect(u.refused?.data).toEqual({ errorCode: TRIAL_METHOD_REFUSED, retryable: false, details: { method: 'intent.undo', reason: 'moves the undo history' } });
    expect(gate('intent.redo', { actor: 'user' }).refused?.data.errorCode).toBe(TRIAL_METHOD_REFUSED);
    // a refused mix write is refused before sending
    expect(gate('intent.submit', mix('mix.setPan', { strip: BUS, pan: 0 })).refused?.data.errorCode).toBe(TRIAL_METHOD_REFUSED);
  });

  it('set, no resolver passed: no strip is known (fail closed)', () => {
    setEdit();
    expect(coreMethodGate('intent.submit', mix('mix.setLevel', { strip: TRACK, levelDb: -6 })).refused?.data.errorCode).toBe(TRIAL_METHOD_REFUSED);
  });

  itOnMac('boot lines: the allowlist line, then the edit line naming the package; packaged: only the refusal', () => {
    setEdit();
    const lines = logTrialCoreGuardBootLines();
    expect(lines).toEqual([
      `[TrialCoreGuards] ${TRIAL_CORE_METHOD_ALLOW_ENV}: active, the engine core serves the trial allowlist only; no unfreeze`,
      trialEditBootLine({ mode: 'mix', packagePaths: new Set([PKG]) }),
    ]);
    expect(lines[1]).toContain(PKG);
    expect(lines[1]).toContain('undo/redo refused');
    mockPackaged.value = true;
    expect(logTrialCoreGuardBootLines()).toEqual([`[TrialCoreGuards] ${TRIAL_CORE_METHOD_ALLOW_ENV} is ignored in a packaged app`, `[TrialCoreGuards] ${TRIAL_CORE_EDIT_ALLOW_ENV} is ignored in a packaged app`]);
  });
});
