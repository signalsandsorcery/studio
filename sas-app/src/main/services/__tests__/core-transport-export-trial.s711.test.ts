/**
 * @jest-environment node
 *
 * S-711 r2 (red team HIGH): in a trial run (`SAS_TRIAL_CORE_METHOD_ALLOW`) `arrangement_export` checks its folder
 * app-side BEFORE any filesystem effect: no stem renders, no folder made. Render mode off refuses every export; render
 * mode admits only `SAS_TRIAL_RENDER_OUT` itself (the folder it then makes is the guard's, one level). The D-452 paths
 * are refused by their string: nothing under the real home is stat'ed, opened or made here.
 */
import { writeFloatWavSync } from '../arranger/__tests__/stempack-fixtures';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('electron', () => ({
  ipcMain: { handle: (): void => undefined, on: (): void => undefined, removeHandler: (): void => undefined },
}));

// a dev app (not packaged): the trial guards read their env; no Electron app object is needed for that here
jest.mock('../trial-dev-gate', () => ({
  ...(jest.requireActual('../trial-dev-gate') as object),
  isPackagedApp: (): boolean => false,
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FakeCore, installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { everySceneOnce, FakeCoreTransport } from './fixtures/core-s522-fake-transport';
import { activeCoreDocument } from '../core-document-runtime';
import { _setCoreArrangementClientForTests, _setCoreArrangementListingForTests, arrangementListing } from '../core-arrangement-doc';
import { _setCoreTransportEngineForTests } from '../core-arrangement-transport';
import { CORE_TRANSPORT_TOOL_HANDLERS } from '../../tools/core/core-transport-handlers';
import { JobManager } from '../job-manager';
import {
  TRIAL_CORE_EDIT_ALLOW_ENV,
  TRIAL_CORE_EDIT_PACKAGE_ENV,
  TRIAL_CORE_METHOD_ALLOW_ENV,
  TRIAL_CORE_RENDER_ALLOW_ENV,
  TRIAL_RENDER_OUT_ENV,
  _resetTrialCoreGuardsForTests,
  _setTrialFreeBytesForTests,
} from '../trial-core-guards';

// Edit mode is refused on Windows (trial-core-guards.windows.test.ts): its own rules run here as on macOS.
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeAll(() => Object.defineProperty(process, 'platform', { ...realPlatform, value: 'darwin' }));
afterAll(() => Object.defineProperty(process, 'platform', realPlatform));

const ARR = '77777777-7777-4777-8777-777777777777';
const H = CORE_TRANSPORT_TOOL_HANDLERS;
const ENVS = [TRIAL_CORE_METHOD_ALLOW_ENV, TRIAL_CORE_EDIT_ALLOW_ENV, TRIAL_CORE_EDIT_PACKAGE_ENV, TRIAL_CORE_RENDER_ALLOW_ENV, TRIAL_RENDER_OUT_ENV];
const GIB = 1024 ** 3;

let fake: FakeCoreTransport;
let T: string;
let OUT: string;
let PKG: string;
let ELSEWHERE: string;

async function job(id: unknown): Promise<{ status: string; result?: unknown; error?: string }> {
  const end = Date.now() + 5000;
  for (;;) {
    const j = JobManager.getInstance().getJob(String(id));
    if (j && (j.status === 'completed' || j.status === 'failed')) return j;
    if (Date.now() > end) throw new Error(`job ${String(id)} did not finish`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const trialEnv = (render: boolean): void => {
  process.env[TRIAL_CORE_METHOD_ALLOW_ENV] = '1';
  process.env[TRIAL_CORE_EDIT_ALLOW_ENV] = 'mix';
  process.env[TRIAL_CORE_EDIT_PACKAGE_ENV] = PKG;
  if (render) {
    process.env[TRIAL_CORE_RENDER_ALLOW_ENV] = 'arrangement';
    process.env[TRIAL_RENDER_OUT_ENV] = OUT;
  }
};

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  for (const e of ENVS) delete process.env[e];
  _resetTrialCoreGuardsForTests();
  T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's711-export-')));
  OUT = path.join(T, 'out');
  PKG = path.join(T, 'Song.sasproject');
  ELSEWHERE = path.join(T, 'elsewhere');
  for (const d of [OUT, PKG, ELSEWHERE]) fs.mkdirSync(d);
  installFakeCore(new FakeCore());
  _setCoreArrangementListingForTests(() => [arrangementListing(ARR)]);
  _setCoreArrangementClientForTests(everySceneOnce);
  fake = new FakeCoreTransport(() => activeCoreDocument()?.doc ?? null);
  fake.arrangements.add(ARR);
  fake.onOutputWritten = (outputPath): void => {
    expect(path.resolve(outputPath).startsWith(path.resolve(OUT) + path.sep)).toBe(true);
    writeFloatWavSync(outputPath, new Float32Array(2), 2, 48_000);
  };
  _setCoreTransportEngineForTests(fake);
});

afterEach(() => {
  for (const e of ENVS) delete process.env[e];
  _resetTrialCoreGuardsForTests();
  _setCoreTransportEngineForTests(null);
  _setCoreArrangementListingForTests(null);
  _setCoreArrangementClientForTests(null);
  uninstallFakeCore();
  jest.restoreAllMocks();
  fs.rmSync(T, { recursive: true, force: true });
});

describe('arrangement_export in a trial run', () => {
  it('render mode off: refused before anything (no stems, no folder)', async () => {
    trialEnv(false);
    const r = await H.arrangement_export({ path: OUT, stems: true });
    expect(r).toMatchObject({ success: false, error: 'TRIAL_METHOD_REFUSED' });
    expect(fake.methods()).toEqual([]);
    expect(fs.readdirSync(OUT)).toEqual([]);
  });

  it('the default folder (no path) is refused before anything', async () => {
    trialEnv(true);
    _setTrialFreeBytesForTests(() => 100 * GIB);
    const r = await H.arrangement_export({ stems: true });
    expect(r).toMatchObject({ success: false, error: 'TRIAL_METHOD_REFUSED' });
    expect(fake.methods()).toEqual([]);
  });

  it('a D-452 folder (refused by its string) and a folder outside the root: refused before anything', async () => {
    trialEnv(true);
    _setTrialFreeBytesForTests(() => 100 * GIB);
    const album = path.join(os.userInfo().homedir, 'Desktop', 'SignalsAndSorcery-Album');
    const appData = path.join(os.userInfo().homedir, 'Library', 'Application Support', 'signals-and-sorcery');
    for (const p of [album, appData, ELSEWHERE, path.join(OUT, 'sub')]) {
      const r = await H.arrangement_export({ path: p, stems: true });
      expect({ p, r }).toMatchObject({ p, r: { success: false, error: 'TRIAL_METHOD_REFUSED' } });
    }
    expect(fake.methods()).toEqual([]);
    expect(fs.readdirSync(ELSEWHERE)).toEqual([]);
    expect(fs.readdirSync(OUT)).toEqual([]);
  });

  it('under the free-space floor: refused before anything', async () => {
    trialEnv(true);
    _setTrialFreeBytesForTests(() => 10 * GIB);
    const r = await H.arrangement_export({ path: OUT, stems: true });
    expect(r).toMatchObject({ success: false, error: 'TRIAL_METHOD_REFUSED' });
    expect(fake.methods()).toEqual([]);
  });

  it('the scratch root: the guard makes the export folder in it, and the render writes there', async () => {
    trialEnv(true);
    _setTrialFreeBytesForTests(() => 100 * GIB);
    const r = await H.arrangement_export({ path: OUT, name: 'Song', outputs: ['mix', 'stems'] }) // J10: no master (no audio tool in jest);
    expect(r.success).toBe(true);
    const j = await job((r as { jobId?: string }).jobId ?? (r.changes as { jobId?: string }).jobId);
    expect(j.status).toBe('completed');
    const made = fs.readdirSync(OUT);
    expect(made.length).toBe(1);
    const start = fake.calls.find((c) => c.method === 'arrangement.renderStart');
    const outputs = (start?.params.outputs ?? []) as Array<{ path: string }>;
    expect(outputs.length).toBeGreaterThan(0);
    for (const o of outputs) expect(path.dirname(o.path)).toBe(path.join(OUT, made[0] as string));
  });

  it('r3: a render that fails removes the guard-made folder (by its recorded real path), and nothing else', async () => {
    trialEnv(true);
    _setTrialFreeBytesForTests(() => 100 * GIB);
    fs.writeFileSync(path.join(OUT, 'keep.txt'), 'x');
    fake.renderStatusFails = true;
    const r = await H.arrangement_export({ path: OUT, name: 'Song', outputs: ['mix', 'stems'] }) // J10: no master (no audio tool in jest);
    expect(r.success).toBe(true);
    const j = await job((r as { jobId?: string }).jobId ?? (r.changes as { jobId?: string }).jobId);
    expect(j.status).toBe('failed');
    expect(fake.methods()).toContain('arrangement.renderStart');
    expect(fs.readdirSync(OUT)).toEqual(['keep.txt']);
  });
});
