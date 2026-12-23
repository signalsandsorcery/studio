/**
 * @jest-environment node
 *
 * On Windows a trial's edit and render modes refuse to start, in words: the list of live folders a trial must never
 * write to names only the macOS ones. The read-only allowlist still works there. The other systems are unchanged.
 */
jest.mock('electron', () => ({ app: { isPackaged: false } }));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  TRIAL_CORE_EDIT_ALLOW_ENV,
  TRIAL_CORE_EDIT_PACKAGE_ENV,
  TRIAL_CORE_METHOD_ALLOW_ENV,
  TRIAL_CORE_RENDER_ALLOW_ENV,
  TRIAL_EDIT_UNPROTECTED_ON_WINDOWS,
  TRIAL_RENDER_OUT_ENV,
  _resetTrialCoreGuardsForTests,
  coreMethodGate,
  logTrialCoreGuardBootLines,
  trialAllowlistActive,
  trialEditModeActive,
  trialRenderModeActive,
} from '../trial-core-guards';

const ENVS = [TRIAL_CORE_METHOD_ALLOW_ENV, TRIAL_CORE_EDIT_ALLOW_ENV, TRIAL_CORE_EDIT_PACKAGE_ENV, TRIAL_CORE_RENDER_ALLOW_ENV, TRIAL_RENDER_OUT_ENV];
const saved = ENVS.map((k) => [k, process.env[k]] as const);
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
let dir = '';

function on(name: NodeJS.Platform): string[] {
  Object.defineProperty(process, 'platform', { ...platform, value: name });
  _resetTrialCoreGuardsForTests();
  return logTrialCoreGuardBootLines();
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'trial-windows-')));
  process.env[TRIAL_CORE_METHOD_ALLOW_ENV] = '1';
  process.env[TRIAL_CORE_EDIT_ALLOW_ENV] = 'mix';
  process.env[TRIAL_CORE_EDIT_PACKAGE_ENV] = path.join(dir, 'Song.sasproject');
  process.env[TRIAL_CORE_RENDER_ALLOW_ENV] = 'arrangement';
  process.env[TRIAL_RENDER_OUT_ENV] = dir;
});

afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  _resetTrialCoreGuardsForTests();
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Windows: edit and render mode stay off and the boot lines say why; the allowlist holds', () => {
  const lines = on('win32');
  expect(lines).toContain(`[TrialCoreGuards] ${TRIAL_EDIT_UNPROTECTED_ON_WINDOWS}`);
  expect(lines.some((l) => l.includes(TRIAL_CORE_RENDER_ALLOW_ENV) && l.includes('render mode stays off'))).toBe(true);
  expect([trialAllowlistActive(), trialEditModeActive(), trialRenderModeActive()]).toEqual([true, false, false]);
  const gate = coreMethodGate('project.save', {});
  expect(gate).not.toBeNull();
  expect(JSON.stringify(gate)).toContain('TRIAL_METHOD_REFUSED');
});

test('Windows without the edit switch says nothing about it', () => {
  delete process.env[TRIAL_CORE_EDIT_ALLOW_ENV];
  expect(on('win32').join()).not.toContain(TRIAL_EDIT_UNPROTECTED_ON_WINDOWS);
});

test('another system still gets edit mode', () => {
  const lines = on('linux');
  expect(lines.join()).not.toContain(TRIAL_EDIT_UNPROTECTED_ON_WINDOWS);
  expect(trialEditModeActive()).toBe(true);
});
