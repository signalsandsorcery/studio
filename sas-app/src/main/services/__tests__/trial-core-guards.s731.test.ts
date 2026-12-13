/**
 * S-731 (#74, Mac A's trial-guard ruling): the song's action log under the trial guard.
 *   - the default listening mode REFUSES `actions.append` (a listening copy is never committed by the log);
 *   - S-704 edit mode allows it narrowly: only into the edit package, keys `entries` (1-256 objects with a string kind)
 *     and `actor`;
 *   - `actions.compact` is denied in every mode; neither can be added by an extra;
 *   - `actions.get` / `actions.info` are read-only queries.
 */
const mockPackaged = { value: false };
jest.mock('electron', () => ({
  app: {
    get isPackaged(): boolean {
      return mockPackaged.value;
    },
  },
}));

import {
  EDIT_MODE_RULES,
  EXPLICIT_ALLOW,
  TRIAL_ACTIONS_MAX_ENTRIES,
  classifyCoreMethod,
  parseTrialAllow,
  trialProtectedRoots,
  type TrialAllowConfig,
  type TrialEditContext,
} from '../trial-core-guards';

const PKG = '/private/tmp/s731/Song.sasproject';
const EDIT = { mode: 'mix' as const, packagePaths: new Set([PKG]), packagePath: PKG, protectedRoots: trialProtectedRoots('/Users/someone') };
const LISTEN: TrialAllowConfig = { extras: new Set(), unfreezeTrackId: null };
const EDITING: TrialAllowConfig = { ...LISTEN, edit: EDIT };
const identity = (p: string): string | null => p.replace(/\/+$/, '');
const OPEN: TrialEditContext = { stripKind: () => null, openPath: PKG, realpath: identity };
const OTHER: TrialEditContext = { stripKind: () => null, openPath: '/private/tmp/s731/Other.sasproject', realpath: identity };
const entry = { kind: 'intent', tool: 'mix_set_level', params: { levelDb: 4 } };

describe('actions.append under the trial guard', () => {
  it('the listening mode refuses it', () => {
    const v = classifyCoreMethod('actions.append', { entries: [entry], actor: 'app' }, LISTEN, new Map(), OPEN);
    expect(v.allow).toBe(false);
    expect(v.reason).toBe('not on the trial allowlist');
  });

  it('edit mode allows it into the edit package with the narrow keys only', () => {
    expect(classifyCoreMethod('actions.append', { entries: [entry], actor: 'app' }, EDITING, new Map(), OPEN)).toEqual({
      allow: true,
      reason: "actions.append (edit mode): the edit package's action log",
    });
    expect(classifyCoreMethod('actions.append', { entries: [entry] }, EDITING, new Map(), OPEN).allow).toBe(true);
    const max = Array.from({ length: TRIAL_ACTIONS_MAX_ENTRIES }, () => entry);
    expect(classifyCoreMethod('actions.append', { entries: max }, EDITING, new Map(), OPEN).allow).toBe(true);
  });

  it.each([
    ['another package open', { entries: [entry] }, OTHER],
    ['no entries', { entries: [] }, OPEN],
    ['too many entries', { entries: Array.from({ length: TRIAL_ACTIONS_MAX_ENTRIES + 1 }, () => entry) }, OPEN],
    ['an entry with no kind', { entries: [{ tool: 'x' }] }, OPEN],
    ['an entry that is not an object', { entries: ['x'] }, OPEN],
    ['an unexpected key', { entries: [entry], ifLastSeq: 3 }, OPEN],
    ['a non-string actor', { entries: [entry], actor: 7 }, OPEN],
    ['no entries key', { actor: 'app' }, OPEN],
  ])('edit mode refuses it with %s', (_why, params, ctx) => {
    const v = classifyCoreMethod('actions.append', params as Record<string, unknown>, EDITING, new Map(), ctx);
    expect(v.allow).toBe(false);
    expect(v.reason).toMatch(/^actions\.append \(edit mode\): /);
  });

  it('actions.compact is denied in every mode', () => {
    for (const cfg of [LISTEN, EDITING]) {
      expect(classifyCoreMethod('actions.compact', { throughSeq: 1, markerSeq: 2 }, cfg, new Map(), OPEN).allow).toBe(false);
    }
    expect(EDIT_MODE_RULES.has('actions.compact')).toBe(false);
  });

  it('neither write can be added by an extra', () => {
    const { cfg, ignored } = parseTrialAllow('1,actions.append,actions.compact', undefined, false);
    expect(cfg?.extras.has('actions.append')).toBe(false);
    expect(cfg?.extras.has('actions.compact')).toBe(false);
    expect(ignored).toHaveLength(2);
    expect(classifyCoreMethod('actions.append', { entries: [entry] }, cfg as TrialAllowConfig, new Map(), OPEN).allow).toBe(false);
  });

  it('the reads are queries', () => {
    expect(EXPLICIT_ALLOW.get('actions.get')).toBe('read-only query');
    expect(EXPLICIT_ALLOW.get('actions.info')).toBe('read-only query');
    expect(classifyCoreMethod('actions.get', { fromSeq: 1 }, LISTEN).allow).toBe(true);
  });
});
