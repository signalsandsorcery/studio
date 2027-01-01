/**
 * @jest-environment node
 *
 * S-700: the dev-only trial guards for an isolated app on the engine core. Each is inert unless its env var is set and
 * ignored in a packaged app. Also keeps docs/trial-core-method-allowlist.md (every core method's verdict) in step with
 * the code: `S700_WRITE_TABLE=1 npx jest <this file>` rewrites it.
 */
import * as fs from 'fs';
import * as path from 'path';

const mockPackaged = { value: false };
jest.mock('electron', () => ({
  app: {
    get isPackaged(): boolean {
      return mockPackaged.value;
    },
  },
}));

import {
  CORE_DORMANT_WAKE_METHODS,
  CORE_ENABLE_WAKE_METHODS,
  EDIT_MODE_RULES,
  RENDER_MODE_RULES,
  TRIAL_CORE_RENDER_ALLOW_ENV,
  TRIAL_RENDER_OUT_ENV,
  TRIAL_RENDER_EXTERNALS_ENV,
  EXPLICIT_ALLOW,
  HARD_DENIED,
  HARD_DENIED_NAMESPACES,
  TRIAL_CORE_EDIT_ALLOW_ENV,
  TRIAL_CORE_EDIT_PACKAGE_ENV,
  TRIAL_CORE_METHOD_ALLOW_ENV,
  TRIAL_CORE_UNFREEZE_ALLOW_ENV,
  TRIAL_METHOD_REFUSED,
  TRIAL_NO_CORE_PLUGIN_SCAN_ENV,
  TRIAL_NO_CORE_SCAN_BOOT_LINE,
  classifyCoreMethod,
  coreMethodGate,
  isHardDenied,
  logTrialCoreGuardBootLines,
  parseTrialAllow,
  rebaseSubmitVerdict,
  suppressCorePluginScan,
  trialCoreModeOn,
  NO_PLUGIN_SCAN_BOOT_LINE,
  _resetTrialCoreGuardsForTests,
  type TrialAllowConfig,
  type TrialAllowance,
  type TrialAllowanceState,
} from '../trial-core-guards';

const ENVS = [TRIAL_NO_CORE_PLUGIN_SCAN_ENV, TRIAL_CORE_METHOD_ALLOW_ENV, TRIAL_CORE_UNFREEZE_ALLOW_ENV];
const UUID = '0b7d4c1e-5a8f-4f61-9d0e-3c2b1a0f9e8d';
const OTHER = '9f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0';
const CFG: TrialAllowConfig = { extras: new Set(), unfreezeTrackId: UUID };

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

const freezeSet = (id: string): Record<string, unknown> => ({ command: 'meta.patch', params: { target: { kind: 'track', id }, set: { 'app.freeze': { v: 1, freezeHash: 'h' } }, remove: [] } });
const freezeRemove = (id: string): Record<string, unknown> => ({ command: 'meta.patch', params: { target: { kind: 'track', id }, set: {}, remove: ['app.freeze'] } });
const batch = (...intents: Record<string, unknown>[]): Record<string, unknown> => ({ command: 'intent.batch', params: { intents }, actor: 'app' });
const lone = (m: Record<string, unknown>): Record<string, unknown> => ({ ...m, actor: 'app' });

describe('guard 1: SAS_TRIAL_NO_CORE_PLUGIN_SCAN', () => {
  it('unset: inert, nothing logged', () => {
    expect(trialCoreModeOn()).toBe(false);
    expect(suppressCorePluginScan('x')).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('set: on; one line per suppressed scan', () => {
    process.env[TRIAL_NO_CORE_PLUGIN_SCAN_ENV] = '1';
    expect(suppressCorePluginScan('first')).toBe(true);
    expect(suppressCorePluginScan('second')).toBe(true);
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.filter((l) => l.includes('plugin.scan to the engine core suppressed'))).toHaveLength(2);
  });

  it('packaged: refused (stays off), and says why once; a value other than 1 is ignored', () => {
    process.env[TRIAL_NO_CORE_PLUGIN_SCAN_ENV] = '1';
    mockPackaged.value = true;
    expect(suppressCorePluginScan('x')).toBe(false);
    expect(trialCoreModeOn()).toBe(false);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('ignored in a packaged app'))).toHaveLength(1);
    mockPackaged.value = false;
    process.env[TRIAL_NO_CORE_PLUGIN_SCAN_ENV] = 'yes';
    expect(trialCoreModeOn()).toBe(false);
  });
});

describe('guard 1: started with --no-plugin-scan', () => {
  const argv = process.argv;
  afterEach(() => { process.argv = argv; });

  it('an ordinary start of the packaged app scans, and so does one with a flag that only looks like it', () => {
    mockPackaged.value = true;
    for (const args of [[], ['--no-plugin-scan=0'], ['--no-plugin-scans'], ['/music/--no-plugin-scan.sasproject']]) {
      process.argv = ['/Applications/Studio', ...args];
      expect(suppressCorePluginScan('x')).toBe(false);
    }
    process.argv = ['--no-plugin-scan'];
    expect(trialCoreModeOn()).toBe(false); // the program's own name is no argument
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([true, false])('with it nothing is scanned (packaged: %s), and the start says so', (packaged) => {
    mockPackaged.value = packaged;
    process.argv = ['/Applications/Studio', '--no-plugin-scan'];
    expect(suppressCorePluginScan('first scan')).toBe(true);
    expect(String(warn.mock.calls[0]![0])).toContain('--no-plugin-scan: plugin.scan to the engine core suppressed (first scan)');
    expect(logTrialCoreGuardBootLines()).toEqual([NO_PLUGIN_SCAN_BOOT_LINE]);
  });
});

const SPENT = (...a: TrialAllowance[]): TrialAllowanceState => new Map(a.map((x) => [x, 'spent' as const]));

describe('guard 2: the allowlist (pure)', () => {
  it('hard-denied methods are refused, whatever the extras say', () => {
    const cfg: TrialAllowConfig = { extras: new Set(['plugin.load', 'deck.setBPM']), unfreezeTrackId: UUID };
    for (const m of ['plugin.load', 'plugin.loadBuiltIn', 'plugin.remove', 'plugin.setEnabled', 'plugin.listParameters', 'track.freezeSwap',
      'render.start', 'render.list', 'bounce.render', 'recording.adopt', 'scene.renderOnly', 'arrangement.renderStart', 'audio.useSystemDefaultDevice',
      'plugin.scan', 'scene.getOrCreate', 'panelBus.setFxParam', 'panelBus.setFxState', 'panelBus.setFxEnabled', 'arrangement.setBusFxParam',
      'arrangement.setBusFxState', 'arrangement.setBusFxEnabled', 'masterMonitor.setFxState', 'masterMonitor.setFxEnabled', 'plugin.showEditor',
      'plugin.hasEditor', 'arrangement.showBusFxEditor', 'masterMonitor.showFxEditor', 'plugin.setWarm', 'plugin.setStateRef', 'intent.undo',
      'intent.redo', 'track.setDormant', 'audio.setOutputDevice', 'deck.setOutputDevice', 'track.setOutputDevice', 'project.load', 'project.new',
      'project.save', 'project.saveAs', 'project.close', 'project.rename', 'plugin.getState', 'plugin.getRawState', 'plugin.getStateDigests']) {
      expect(isHardDenied(m)).not.toBeNull();
      expect(classifyCoreMethod(m, {}, cfg).allow).toBe(false);
    }
    expect(classifyCoreMethod('deck.setBPM', {}, cfg).allow).toBe(true);
  });

  it('every method that wakes a dormant track is hard-denied', () => {
    for (const m of [...CORE_DORMANT_WAKE_METHODS, ...CORE_ENABLE_WAKE_METHODS]) expect(isHardDenied(m)).not.toBeNull();
  });

  it('S-733: altGroups.getState is a default read; altGroups.setPinned (mgmt ruling on #69: refused, edit mode included) is not', () => {
    expect(classifyCoreMethod('altGroups.getState', { sceneId: UUID }, CFG)).toEqual(expect.objectContaining({ allow: true, reason: 'read-only query' }));
    expect(classifyCoreMethod('altGroups.getState', {}, CFG).allow).toBe(true);
    for (const m of ['altGroups.setPinned']) {
      expect(classifyCoreMethod(m, { sceneId: UUID, groupId: 'g', pinned: true }, CFG).allow).toBe(false);
      expect(isHardDenied(m)).toBeNull();
    }
  });

  it('P4a (S-871, D-679): intent.history is a read the guard allows; intent.undo / intent.redo stay hard-denied', () => {
    expect(classifyCoreMethod('intent.history', { limit: 10 }, CFG)).toEqual(expect.objectContaining({ allow: true }));
    expect(isHardDenied('intent.history')).toBeNull();
    for (const m of ['intent.undo', 'intent.redo']) {
      expect(classifyCoreMethod(m, {}, CFG).allow).toBe(false);
      expect(isHardDenied(m)).not.toBeNull();
    }
  });

  it('only the named queries, transport and open/snapshot are allowed; writes and unknown methods are not', () => {
    for (const m of ['transport.getState', 'track.list', 'project.info', 'goals.info', 'transport.isPlaying', 'system.methods',
      'project.open', 'project.snapshot', 'transport.play', 'transport.stop', 'transport.setPosition', 'scene.activate', 'deck.assignScene', 'system.version', 'ping']) {
      expect(classifyCoreMethod(m, {}, CFG)).toEqual(expect.objectContaining({ allow: true }));
    }
    for (const m of ['track.setMute', 'track.setName', 'track.setVolume', 'data.put', 'deck.setBPM', 'track.getFutureThing', 'future.listAll', 'system.telemetry']) {
      expect(classifyCoreMethod(m, {}, CFG).allow).toBe(false);
    }
  });

  it('track.unfreezeSwap: only the named uuid, only once, keepDisabled absent or [], meta app.freeze only', () => {
    expect(classifyCoreMethod('track.unfreezeSwap', { trackId: UUID }, CFG)).toEqual({ allow: true, reason: 'the one named unfreeze', uses: ['unfreeze'] });
    expect(classifyCoreMethod('track.unfreezeSwap', { trackId: UUID, keepDisabled: [], meta: { remove: ['app.freeze'] } }, CFG).allow).toBe(true);
    expect(classifyCoreMethod('track.unfreezeSwap', { trackId: UUID }, CFG, SPENT('unfreeze')).allow).toBe(false);
    expect(classifyCoreMethod('track.unfreezeSwap', { trackId: UUID }, CFG, new Map([['unfreeze', 'reserved']])).allow).toBe(false);
    expect(classifyCoreMethod('track.unfreezeSwap', { trackId: OTHER }, CFG).allow).toBe(false);
    expect(classifyCoreMethod('track.unfreezeSwap', { trackId: UUID }, { extras: new Set(), unfreezeTrackId: null }).allow).toBe(false);
    expect(classifyCoreMethod('track.unfreezeSwap', { trackId: UUID, keepDisabled: [2] }, CFG).reason).toBe('keepDisabled must be absent or []');
    expect(classifyCoreMethod('track.unfreezeSwap', { trackId: UUID, meta: { remove: ['app.freeze', 'app.busDuck'] } }, CFG).allow).toBe(false);
    expect(classifyCoreMethod('track.unfreezeSwap', { trackId: UUID, meta: { set: { 'app.color': 1 } } }, CFG).allow).toBe(false);
  });

  it('the re-base: a pure app.freeze batch (and a lone one) passes, and spends the one re-base', () => {
    expect(rebaseSubmitVerdict(batch(freezeSet(UUID), freezeSet(OTHER)), null)).toEqual(expect.objectContaining({ allow: true, uses: ['rebase'] }));
    expect(classifyCoreMethod('intent.submit', lone(freezeSet(OTHER)), CFG).allow).toBe(true);
    // the named unfreeze's own app.freeze remove, for that uuid only
    expect(rebaseSubmitVerdict(batch(freezeSet(OTHER), freezeRemove(UUID)), UUID).uses).toEqual(['rebase', 'freezeRemove']);
    expect(rebaseSubmitVerdict(lone(freezeRemove(OTHER)), UUID).allow).toBe(false);
    expect(rebaseSubmitVerdict(lone(freezeRemove(UUID)), null).allow).toBe(false);
  });

  it('the re-base: at most one app.freeze-set request per run; the named remove at most once', () => {
    expect(rebaseSubmitVerdict(batch(freezeSet(UUID), freezeSet(OTHER)), UUID, SPENT('rebase')).allow).toBe(false);
    expect(rebaseSubmitVerdict(lone(freezeRemove(UUID)), UUID, SPENT('rebase')).allow).toBe(true);
    expect(rebaseSubmitVerdict(lone(freezeRemove(UUID)), UUID, SPENT('freezeRemove')).allow).toBe(false);
  });

  it('the re-base: a mixed batch is refused (mute, rename, fader, anything)', () => {
    for (const other of [
      { command: 'track.setMute', params: { trackId: OTHER, mute: true } },
      { command: 'track.rename', params: { trackId: OTHER, name: 'x' } },
      { command: 'track.setVolume', params: { trackId: OTHER, db: -3 } },
    ]) {
      const v = rebaseSubmitVerdict(batch(freezeSet(UUID), other), UUID);
      expect(v.allow).toBe(false);
      expect(v.reason).toContain('intent 1');
    }
    expect(classifyCoreMethod('intent.submit', lone({ command: 'track.setMute', params: {} }), CFG).allow).toBe(false);
  });

  it('the re-base: a meta patch of another key only (or app.freeze plus another key, or a scene) is refused', () => {
    const onlyOther = { command: 'meta.patch', params: { target: { kind: 'track', id: UUID }, set: { 'app.color': 'red' }, remove: [] } };
    expect(rebaseSubmitVerdict(lone(onlyOther), UUID).allow).toBe(false);
    expect(rebaseSubmitVerdict(batch(freezeSet(UUID), onlyOther), UUID).allow).toBe(false);
    const both = { command: 'meta.patch', params: { target: { kind: 'track', id: UUID }, set: { 'app.freeze': {}, 'app.busDuck': {} }, remove: [] } };
    expect(rebaseSubmitVerdict(lone(both), UUID).allow).toBe(false);
    const scene = { command: 'meta.patch', params: { target: { kind: 'scene', id: UUID }, set: { 'app.freeze': {} }, remove: [] } };
    expect(rebaseSubmitVerdict(lone(scene), UUID).allow).toBe(false);
    expect(rebaseSubmitVerdict(batch(), UUID).allow).toBe(false);
  });

  it('parse: unset off; any value on (0 too); packaged refused; narrow-rule and hard-denied extras ignored', () => {
    expect(parseTrialAllow(undefined, undefined, false).cfg).toBeNull();
    expect(parseTrialAllow('1', UUID, false).cfg).toEqual({ extras: new Set(), unfreezeTrackId: UUID });
    expect(parseTrialAllow('0', undefined, false).cfg).toEqual({ extras: new Set(), unfreezeTrackId: null });
    expect(parseTrialAllow('1', UUID, true)).toEqual({ cfg: null, ignored: [`${TRIAL_CORE_METHOD_ALLOW_ENV} is ignored in a packaged app`] });
    const p = parseTrialAllow('deck.setBPM, plugin.load ,intent.submit,track.unfreezeSwap,bounce.render', undefined, false);
    expect(p.cfg).toEqual({ extras: new Set(['deck.setBPM']), unfreezeTrackId: null });
    expect(p.ignored).toHaveLength(4);
    expect(parseTrialAllow(undefined, UUID, false).cfg).toBeNull();
  });
});

describe('guard 2: the process state', () => {
  it('unset: every method is sent', () => {
    expect(coreMethodGate('plugin.load', {}).refused).toBeNull();
    expect(coreMethodGate('track.unfreezeSwap', { trackId: OTHER }).refused).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it('set: a refusal is typed and logged; the named unfreeze is spent once written', () => {
    process.env[TRIAL_CORE_METHOD_ALLOW_ENV] = '1';
    process.env[TRIAL_CORE_UNFREEZE_ALLOW_ENV] = UUID;
    const r = coreMethodGate('plugin.load', { trackId: UUID, pluginId: 'Surge XT' });
    expect(r.refused?.data).toEqual({ errorCode: TRIAL_METHOD_REFUSED, retryable: false, details: { method: 'plugin.load', reason: expect.any(String) } });
    expect(warn.mock.calls.some((c) => String(c[0]).includes('plugin.load refused before sending'))).toBe(true);
    expect(coreMethodGate('transport.play', {}).refused).toBeNull();
    const g = coreMethodGate('track.unfreezeSwap', { trackId: UUID });
    expect(g.refused).toBeNull();
    // reserved while in flight: a second one is refused
    expect(coreMethodGate('track.unfreezeSwap', { trackId: UUID }).refused?.data.details.reason).toContain('once only');
    if (!g.refused) g.written();
    expect(coreMethodGate('track.unfreezeSwap', { trackId: UUID }).refused?.data.details.reason).toContain('once only');
  });

  it('set: an unfreeze never written (socket down) is not spent', () => {
    process.env[TRIAL_CORE_METHOD_ALLOW_ENV] = '1';
    process.env[TRIAL_CORE_UNFREEZE_ALLOW_ENV] = UUID;
    const g = coreMethodGate('track.unfreezeSwap', { trackId: UUID });
    if (!g.refused) g.unsent();
    const again = coreMethodGate('track.unfreezeSwap', { trackId: UUID });
    expect(again.refused).toBeNull();
  });

  it('set: the re-base batch passes once per run', () => {
    process.env[TRIAL_CORE_METHOD_ALLOW_ENV] = '0';
    const g = coreMethodGate('intent.submit', batch(freezeSet(UUID), freezeSet(OTHER)));
    expect(g.refused).toBeNull();
    if (!g.refused) g.written();
    expect(coreMethodGate('intent.submit', lone(freezeSet(UUID))).refused?.data.details.reason).toContain('already sent');
  });

  it('packaged: refused, so inert (everything is sent)', () => {
    process.env[TRIAL_CORE_METHOD_ALLOW_ENV] = '1';
    mockPackaged.value = true;
    expect(coreMethodGate('plugin.load', {}).refused).toBeNull();
    expect(warn.mock.calls.some((c) => String(c[0]).includes('ignored in a packaged app'))).toBe(true);
  });
});

describe('boot lines', () => {
  it('none when no switch is set', () => {
    expect(logTrialCoreGuardBootLines()).toEqual([]);
  });

  it('the scan guard and the allowlist (naming the one unfreeze uuid) when set', () => {
    process.env[TRIAL_NO_CORE_PLUGIN_SCAN_ENV] = '1';
    process.env[TRIAL_CORE_METHOD_ALLOW_ENV] = '1';
    process.env[TRIAL_CORE_UNFREEZE_ALLOW_ENV] = UUID;
    const lines = logTrialCoreGuardBootLines();
    expect(lines[0]).toBe(TRIAL_NO_CORE_SCAN_BOOT_LINE);
    expect(lines[1]).toBe(`[TrialCoreGuards] ${TRIAL_CORE_METHOD_ALLOW_ENV}: active, the engine core serves the trial allowlist only; one unfreeze of ${UUID}`);
  });

  it('packaged: only the refusals', () => {
    process.env[TRIAL_NO_CORE_PLUGIN_SCAN_ENV] = '1';
    process.env[TRIAL_CORE_METHOD_ALLOW_ENV] = '1';
    mockPackaged.value = true;
    const lines = logTrialCoreGuardBootLines();
    expect(lines).toEqual([`[TrialCoreGuards] ${TRIAL_CORE_METHOD_ALLOW_ENV} is ignored in a packaged app`]);
  });
});

// ---------- every core method's verdict, as a committed table ----------

const FIXTURE = path.join(__dirname, 'fixtures', 'core-methods-47ec4151.txt');
const TABLE = path.resolve(__dirname, '../../../../docs/trial-core-method-allowlist.md');

function coreMethods(): Array<{ name: string; origin: string }> {
  return fs.readFileSync(FIXTURE, 'utf8').split('\n').filter((l) => l.trim() !== '' && !l.startsWith('#')).map((l) => {
    const [name, origin] = l.split(' ');
    return { name: name ?? '', origin: origin ?? '' };
  });
}

function renderTable(): string {
  const verdicts: string[] = [];
  const editChanged: string[] = [];
  const renderChanged: string[] = [];
  const rows = coreMethods().map(({ name, origin }) => {
    const params: Record<string, unknown> = name === 'track.unfreezeSwap' ? { trackId: UUID } : name === 'intent.submit' ? lone(freezeSet(UUID)) : {};
    const v = classifyCoreMethod(name, params, CFG);
    let verdict = v.allow ? 'allow' : isHardDenied(name) ? 'deny (hard)' : 'deny';
    let reason = v.reason;
    if (name === 'track.unfreezeSwap') {
      verdict = 'allow once';
      reason = `only for the uuid in ${TRIAL_CORE_UNFREEZE_ALLOW_ENV}, once (spent when written), keepDisabled absent or [], meta app.freeze only; any other call is refused`;
    } else if (name === 'intent.submit') {
      verdict = 'allow narrowly';
      reason = 'only when EVERY intent (a lone one or an intent.batch\'s) is a track meta.patch setting app.freeze only (at most ONE such request per run: the first-open re-base), or the named unfreeze\'s own app.freeze remove for that uuid (once); any other intent (mute, rename, fader, another key, a scene) refuses the whole request';
    }
    const edit = EDIT_MODE_RULES.get(name) ?? (name === 'intent.undo' || name === 'intent.redo' ? 'same: still hard-denied (rev 6, option (d))' : 'same');
    const render =
      RENDER_MODE_RULES.get(name) ??
      (name.startsWith('arrangement.') && !EXPLICIT_ALLOW.has(name) ? 'deny: every other arrangement method is refused in render mode (an extra cannot add it)' : 'same');
    verdicts.push(verdict);
    if (!edit.startsWith('same')) editChanged.push(name);
    if (RENDER_MODE_RULES.has(name)) renderChanged.push(name);
    const cell = (t: string): string => t.replace(/\|/g, '\\|');
    return `| \`${name}\` | ${origin} | ${verdict} | ${cell(reason)} | ${cell(edit)} | ${cell(render)} |`;
  });
  const extraHard = [...HARD_DENIED.keys()].filter((m) => !coreMethods().some((c) => c.name === m));
  const count = (re: RegExp): number => verdicts.filter((v) => re.test(v)).length;
  return [
    '# Trial core method allowlist (S-700)',
    '',
    `Generated by \`src/main/services/__tests__/trial-core-guards.s700.test.ts\` from \`src/main/services/trial-core-guards.ts\` (run it with`,
    '`S700_WRITE_TABLE=1` to rewrite this file; the test fails while the two differ).',
    '',
    `With \`${TRIAL_CORE_METHOD_ALLOW_ENV}\` set to any non-empty value (\`1\`, \`0\` too, or a comma list of extras; dev only, ignored`,
    'in a packaged app or a process without Electron) the app refuses, before sending, every request this table does not',
    'allow to any peer not known to be the C++ engine (the core, or an unknown port), with `TRIAL_METHOD_REFUSED` and one',
    'log line. A method not in this table (a future one) is refused. Extras can add "deny" rows only; "deny (hard)" rows,',
    '`intent.submit` and `track.unfreezeSwap` can never be added.',
    '',
    'The method list is the core\'s at sas-engine-core l2-package 47ec4151 (683ea085 plus `altGroups.getState`,',
    '`altGroups.setPinned` and `intent.history`): `served` = `control.rs` `methods()` (its own',
    'vec plus every module `METHODS` / `CORE_METHODS` it extends) and the wire server\'s own (`log_methods.rs`,',
    '`telemetry.rs`); `catalogue:<Tag>` = `crates/wire/src/catalogue.rs` (the C++ reference; a catalogue-only row is not',
    'served by the core).',
    '',
    `Counts: ${rows.length} methods; ${count(/^allow/)} allowed (${count(/^allow once$/)} once, ${count(/^allow narrowly$/)} narrowly); ${count(/^deny \(hard\)$/)} hard-denied; ${count(/^deny$/)} denied by default.`,
    '',
    `Hard-denied whole namespaces: ${[...HARD_DENIED_NAMESPACES.keys()].map((n) => `\`${n}.*\``).join(', ')}. Hard-denied names not in the list (refused if any caller sends them; most are model commands, not wire methods, at 47ec4151): ${extraHard.map((m) => `\`${m}\``).join(', ') || 'none'}.`,
    '',
    `Edit mode (S-704; \`${TRIAL_CORE_EDIT_ALLOW_ENV}=mix\` with \`${TRIAL_CORE_EDIT_PACKAGE_ENV}=<absolute package path>\`, only while the allowlist is`,
    'on, ignored in a packaged app): the last column. It changes the verdict of',
    `${editChanged.length} methods (${editChanged.map((m) => `\`${m}\``).join(', ')}: the mix writes, the bus strip, the two meter streams, the package's open, save and close, and S-731's \`actions.append\` into the edit package's action log) and no other; \`project.save\` and`,
    '`project.close` are the only hard-denied names it admits (under the package path rule). `intent.undo` / `intent.redo`',
    'stay hard-denied (plan rev 6, option (d)).',
    '',
    `Render mode (S-711; \`${TRIAL_CORE_RENDER_ALLOW_ENV}=arrangement\` with \`${TRIAL_RENDER_OUT_ENV}=<absolute scratch folder>\`, only while edit mode`,
    'is on, ignored in a packaged app): the last column. It admits',
    `${renderChanged.length} methods (${renderChanged.map((m) => `\`${m}\``).join(', ')}): layer stem registration into the edit package, the`,
    'arrangement transport and its render lock and meters, and arrangement renders whose every output is under the scratch',
    'folder. `scene.renderOnly`, `arrangement.renderStart` and `arrangement.renderCancel` are the only hard-denied names it',
    'admits; every other `arrangement.*` method that is not a default read is refused and cannot be added by an extra.',
    '',
    'Headless use of render mode (D-499; no UI needed): set the allowlist, edit mode and render mode, with the scratch',
    `folder holding the isolated copy's home (the core's render cache, \`<home>/Library/Application Support/sas-core/render-cache-core\`,`,
    'must resolve under it, or every stem render is refused), then drive the tools:',
    '',
    '| Env | Value |',
    '|---|---|',
    `| \`${TRIAL_CORE_METHOD_ALLOW_ENV}\` | \`1\` |`,
    `| \`${TRIAL_CORE_EDIT_ALLOW_ENV}\` | \`mix\` |`,
    `| \`${TRIAL_CORE_EDIT_PACKAGE_ENV}\` | the duplicate package (absolute) |`,
    `| \`${TRIAL_CORE_RENDER_ALLOW_ENV}\` | \`arrangement\` |`,
    `| \`${TRIAL_RENDER_OUT_ENV}\` | an existing absolute scratch folder, not holding the real home or a D-452 folder |`,
    `| \`${TRIAL_RENDER_EXTERNALS_ENV}\` | optional, \`1\`: stem renders may instantiate the track's enabled External plugins (fresh instances, core render_job.rs prepare_fresh_all); unset, a stem render of a track with one is refused |`,
    '',
    'Bounds: an arrangement render writes at most 64 outputs, a tail of 0-30 s, finite start / end >= 0, and only with',
    'at least 20 GiB free on the scratch folder\'s volume (a stem render too). A render output\'s folder is the scratch',
    'folder itself or a folder the guard made in it (real path and dev:ino, checked at every send).',
    '',
    '**The app guard is the only line.** A production core\'s LivePathGuard does not refuse the album or the app-data',
    'folders; nothing but this guard stands between a trial render and them.',
    '',
    '`sas run arrangement_start` (renders and registers the layer stems: `scene.renderOnly`), `arrangement_play` /',
    '`arrangement_stop` / `arrangement_seek` / `arrangement_set_loop`, `arrangement_status`, and `arrangement_export` with',
    `\`path\` set to \`${TRIAL_RENDER_OUT_ENV}\` itself (any other folder, or no path, is refused before anything is written; the guard makes the export folder in it). Boot line: \`[TrialCoreGuards] ${TRIAL_CORE_RENDER_ALLOW_ENV}=arrangement: render mode, ...\`.`,
    '',
    '| Method | Origin | Verdict | Why | Edit mode (mix) | Render mode (arrangement) |',
    '|---|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}

describe('the method table', () => {
  it('classifies every core method, and the committed table matches the code', () => {
    const table = renderTable();
    if (process.env.S700_WRITE_TABLE === '1') fs.writeFileSync(TABLE, table);
    expect(coreMethods().length).toBe(320);
    expect(fs.readFileSync(TABLE, 'utf8')).toBe(table);
  });

  it('every named allow is a real core method', () => {
    const names = new Set(coreMethods().map((c) => c.name));
    for (const m of EXPLICIT_ALLOW.keys()) expect(names.has(m)).toBe(true);
    for (const m of EDIT_MODE_RULES.keys()) expect(names.has(m)).toBe(true);
    for (const m of RENDER_MODE_RULES.keys()) expect(names.has(m)).toBe(true);
  });
});
