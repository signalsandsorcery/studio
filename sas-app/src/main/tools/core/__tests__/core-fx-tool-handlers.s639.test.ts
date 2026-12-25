/**
 * @jest-environment node
 *
 * S-639 B1 (D-499 headless parity): a track's effects by description on a project of the engine core, through the
 * registry, each step the OWNING PANEL's routed host method (recorded here: the host door is the core host handlers'
 * own suites' subject): dsl_fx_remove → removePlugin, dsl_fx_set_bypass → setTrackExternalFxEnabled,
 * dsl_load_fx_chain → removePlugin from the chain's end (clearExisting) then loadTrackExternalFx, rack_apply_random_fx
 * → loadTrackExternalFx per category. The legacy replies; a track no panel owns is refused in words; a host refusal
 * is the tool's failure; the music DB and the legacy engine are never touched (D-452, D-488).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
const mockUserData: { dir: string } = { dir: '/nonexistent' };
jest.mock('../../../../shared/paths', () => {
  const actual = jest.requireActual('../../../../shared/paths') as Record<string, unknown>;
  return { ...actual, getConsistentUserDataPath: () => mockUserData.dir };
});
jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn(), on: jest.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => mockUserData.dir, getVersion: () => '0.0.0-test', getName: () => 'sas-test', isPackaged: false, getAppPath: () => '/nonexistent' },
}));
/** The panel door: every host call the tools make, and what it answers (an Error: the host's refusal). */
const mockHost: { calls: Array<{ pluginId: string; method: string; args: unknown[] }>; groups: Array<string | undefined>; answer: (method: string, args: unknown[]) => unknown } = {
  calls: [],
  groups: [],
  answer: () => undefined,
};
jest.mock('../../../ipc-plugin-host', () => ({
  invokePluginHostMethod: async (pluginId: string, method: string, args: unknown[]): Promise<unknown> => {
    mockHost.calls.push({ pluginId, method, args });
    // the D26 group the host's write would join (core-plugin-hosting.ts hostingWrite: the call's context when set)
    const { currentCoreWrite } = jest.requireActual('../../../services/core-write-context') as typeof import('../../../services/core-write-context');
    mockHost.groups.push(currentCoreWrite()?.group);
    const a = mockHost.answer(method, args);
    if (a instanceof Error) throw a;
    return a;
  },
}));
/** The core's scan list (plugin-scan-cache.ts): the name → id the C++ engine's load-by-name looked up. */
const mockScan: { fx: Array<{ pluginId: string; name: string; type: string }>; instruments: Array<{ pluginId: string; name: string }>; fail?: boolean } = { fx: [], instruments: [] };
const SCAN_FX = [{ pluginId: 'VST3-Warm Room-1a2b3c4d-5e6f7a8b', name: 'Warm Room', type: 'vst3' }];
jest.mock('../../../services/plugin-scan-cache', () => ({
  pluginScanCache: {
    getAvailableFx: async (): Promise<Array<{ pluginId: string; name: string; type: string }>> => {
      if (mockScan.fail) throw new Error('scan cache unavailable');
      return mockScan.fx;
    },
    getInstrumentByName: async (n: string): Promise<{ pluginId: string; name: string } | undefined> => mockScan.instruments.find((i) => i.name.toLowerCase() === n.toLowerCase()),
  },
}));
const mockPreset: { byCategory: Record<string, string | null> } = { byCategory: {} };
jest.mock('../../rack-operations', () => ({
  getRandomPresetFromCategory: async (c: string): Promise<string | null> => mockPreset.byCategory[c] ?? null,
}));

import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import { PluginError } from '../../../../shared/types/plugin-sdk.types';
import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { JobManager } from '../../../services/job-manager';
import { installFakeCore, uninstallFakeCore, FakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tool-core-classification';

type Json = Record<string, unknown>;
const SYNTH = '@signalsandsorcery/synth-generator';
const BASS = '@signalsandsorcery/bass-generator';

class OwnedFake extends FakeCore {
  own(trackId: string, pluginId: string): void {
    const t = this.track(trackId);
    if (!t) throw new Error(`no track ${trackId}`);
    (t.track as Json).meta = { 'app.owner': pluginId };
  }
}

const registry = ToolRegistry.getInstance();
let dir: string;

function registerTools(): void {
  registry.clear();
  for (const name of CORE_ROUTED_TOOLS) {
    const def: ToolDefinition = {
      name,
      description: name,
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: async (): Promise<OperationResult> => {
        throw new Error(`the legacy handler of ${name} ran on a core project`);
      },
    };
    registry.register(def);
  }
}

const run = (name: string, params: Json = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'agent' });

async function job(r: OperationResult): Promise<OperationResult> {
  const jobId = (r.changes as { jobId?: string } | undefined)?.jobId;
  if (!jobId) throw new Error(`no job: ${JSON.stringify(r)}`);
  for (let i = 0; i < 400; i++) {
    const j = JobManager.getInstance().getJob(jobId);
    if (j?.status === 'completed') return j.result as OperationResult;
    if (j?.status === 'failed') return { success: false, action: 'job', message: String(j.error), error: String(j.error) };
    await new Promise((res) => setTimeout(res, 5));
  }
  throw new Error('the job did not finish');
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's639-b1-'));
  mockUserData.dir = dir;
  const fake = new OwnedFake();
  fake.own(IDS.lead, SYNTH);
  fake.own(IDS.bass, BASS);
  installFakeCore(fake);
  mockHost.calls = [];
  mockHost.groups = [];
  mockHost.answer = () => undefined;
  mockPreset.byCategory = {};
  mockScan.fx = [...SCAN_FX];
  mockScan.instruments = [];
  mockScan.fail = false;
  registerTools();
});

afterEach(() => {
  uninstallFakeCore();
  registry.clear();
  fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('the ledger', () => {
  it('routes the four tools; the random chain pick reads the machine only', () => {
    for (const t of ['dsl_fx_remove', 'dsl_fx_set_bypass', 'dsl_load_fx_chain', 'rack_apply_random_fx']) expect([t, classifyToolForCore(t)]).toEqual([t, { core: 'native', route: 'core' }]);
    expect(classifyToolForCore('dsl_get_random_fx_chain')).toEqual({ core: 'native', route: 'as-is', why: 'machine' });
  });
});

describe('dsl_fx_remove / dsl_fx_set_bypass', () => {
  it("removes the selected effect through the owning panel's removePlugin; the legacy reply", async () => {
    const r = await run('dsl_fx_remove', { track: IDS.lead, fx: 'delay' });
    expect(r).toMatchObject({ success: true, message: 'Removed Delay from "Synth Lead"', changes: { trackId: IDS.lead, fxIndex: 2, fxName: 'Delay', fxFamily: 'delay' } });
    expect(mockHost.calls).toEqual([{ pluginId: SYNTH, method: 'removePlugin', args: [IDS.lead, 2] }]);
  });

  it('bypasses through setTrackExternalFxEnabled (enabled = !bypassed); a non-boolean is refused up front', async () => {
    const r = await run('dsl_fx_set_bypass', { track: 'Bass', fx: 'TAL', bypassed: true });
    expect(r).toMatchObject({ success: true, changes: { trackId: IDS.bass, fxIndex: 0, bypassed: true } });
    expect(mockHost.calls).toEqual([{ pluginId: BASS, method: 'setTrackExternalFxEnabled', args: [IDS.bass, 0, false] }]);
    expect(await run('dsl_fx_set_bypass', { track: 'Bass', fx: 'TAL', bypassed: 'yes' })).toMatchObject({ success: false, error: 'Invalid input' });
  });

  it("a host refusal is the tool's failure in the host's words; a track no panel owns is refused before any host call", async () => {
    mockHost.answer = () => new PluginError('ENGINE_ERROR', 'slot 1 of the track is not an external effect');
    const r = await run('dsl_fx_set_bypass', { track: IDS.lead, fx: 'delay', bypassed: true });
    expect(r).toMatchObject({ success: false, message: 'Failed to set bypass' });
    expect(String(r.error)).toMatch(/not an external effect/);
    mockHost.calls = [];
    expect(await run('dsl_fx_remove', { track: 'Drums', fx: 'sampler' })).toMatchObject({ success: false, error: 'track_not_owned' });
    expect(mockHost.calls).toEqual([]);
  });
});

describe('dsl_load_fx_chain / rack_apply_random_fx', () => {
  it('takes the effects away from the end of the chain and leaves the instrument, then loads the plugin the file is named after (an async job)', async () => {
    const chain = path.join(dir, 'Warm Room.RfxChain');
    fs.writeFileSync(chain, '<chain/>');
    const r = await job(await run('dsl_load_fx_chain', { track: IDS.lead, chainPath: chain, clearExisting: true }));
    expect(r).toMatchObject({ success: true, message: 'Loaded FX chain: Warm Room', changes: { chainFile: chain, presetName: 'Warm Room', fxCount: 1 } });
    expect(mockHost.calls.map((c) => [c.method, ...c.args])).toEqual([
      ['removePlugin', IDS.lead, 3],
      ['removePlugin', IDS.lead, 2],
      ['removePlugin', IDS.lead, 1],
      // 0 is the instrument: it stays, or the track is silent
      // the scan's id for the name (C++ loaded by name; the core's load takes the scan id)
      ['loadTrackExternalFx', IDS.lead, 'VST3-Warm Room-1a2b3c4d-5e6f7a8b'],
    ]);
  });

  it('a missing file is refused before the job; a refused remove stops the clear and loads nothing', async () => {
    expect(await run('dsl_load_fx_chain', { track: IDS.lead, chainPath: path.join(dir, 'nope.RfxChain') })).toMatchObject({ success: false, error: 'File does not exist' });
    const chain = path.join(dir, 'Warm Room.RfxChain');
    fs.writeFileSync(chain, '<chain/>');
    mockHost.answer = (m) => (m === 'removePlugin' ? new PluginError('ENGINE_ERROR', 'busy') : undefined);
    const r = await job(await run('dsl_load_fx_chain', { track: IDS.lead, chainPath: chain, clearExisting: true }));
    expect(r.success).toBe(false);
    expect(String(r.message)).toMatch(/NOT loaded/);
    expect(mockHost.calls.map((c) => c.method)).toEqual(['removePlugin']);
  });

  it('rack_apply_random_fx loads one preset per category it finds, and counts what loaded', async () => {
    mockPreset.byCategory = { EQ: '/fx/EQ/Clean.RfxChain', Delay: '/fx/Delay/Slap.RfxChain', Reverb: '/fx/Reverb/Hall.RfxChain' };
    mockScan.fx = [
      { pluginId: 'VST3-Clean-1', name: 'Clean', type: 'vst3' },
      { pluginId: 'VST3-Slap-2', name: 'Slap', type: 'vst3' },
      { pluginId: 'VST3-Hall-3', name: 'Hall', type: 'vst3' },
    ];
    mockHost.answer = (m, a) => (a[1] === 'VST3-Slap-2' ? new PluginError('VALIDATION_ERROR', 'the panel refused it') : { index: 1 });
    const r = await run('rack_apply_random_fx', { trackGuid: IDS.bass });
    // #617: the refused pick is named, never skipped in silence
    expect(r).toMatchObject({
      success: true,
      message: "Applied random FX presets (2 loaded); Delay 'Slap' couldn't be loaded (the panel refused it)",
      changes: { trackId: IDS.bass, loadedFx: ['EQ: Clean', 'Reverb: Hall'], fxCount: 2, notLoaded: [{ category: 'Delay', effect: 'Slap', available: true, reason: 'the panel refused it' }] },
    });
    expect(mockHost.calls.every((c) => c.pluginId === BASS && c.method === 'loadTrackExternalFx')).toBe(true);
    expect(await run('rack_apply_random_fx', {})).toMatchObject({ success: false, message: 'Track identifier required' });
  });

  it('#617: a pick no installed effect is named for (the Cockos map on core) is named "isn\'t available", never skipped', async () => {
    mockPreset.byCategory = { EQ: '/fx/Cockos/EQ/ReaEQ.RfxChain', Reverb: '/fx/Reverb/Hall.RfxChain' };
    mockScan.fx = [{ pluginId: 'VST3-Hall-3', name: 'Hall', type: 'vst3' }];
    mockHost.answer = (): unknown => ({ index: 1 });
    const some = await run('rack_apply_random_fx', { trackGuid: IDS.bass });
    expect(some).toMatchObject({ success: true, message: "Applied random FX presets (1 loaded); EQ 'ReaEQ' isn't available on this machine" });
    expect((some.changes as { notLoaded: unknown[] }).notLoaded).toEqual([{ category: 'EQ', effect: 'ReaEQ', available: false, reason: expect.stringMatching(/no installed effect is named 'ReaEQ'/) }]);
    mockPreset.byCategory = { EQ: '/fx/Cockos/EQ/ReaEQ.RfxChain', Delay: '/fx/Cockos/Delay/ReaDelay.RfxChain' };
    const none = await run('rack_apply_random_fx', { trackGuid: IDS.bass });
    expect(none).toMatchObject({ success: false, error: 'FX_NOT_AVAILABLE', message: "No random effect could be added: EQ 'ReaEQ' isn't available on this machine; Delay 'ReaDelay' isn't available on this machine" });
  });

  it('#617: dsl_load_fx_chain names an effect this machine does not have, and changes nothing', async () => {
    const chain = path.join(dir, 'ReaEQ.RfxChain');
    fs.writeFileSync(chain, '<chain/>');
    mockScan.fx = [];
    const r = await job(await run('dsl_load_fx_chain', { track: IDS.lead, chainPath: chain, clearExisting: true }));
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).toMatch(/The effect 'ReaEQ' isn't available: no installed effect is named 'ReaEQ'.*nothing was removed or loaded/);
    expect(mockHost.calls).toEqual([]);
  });

  it('the clear and the load run in ONE plan group: one undo step (red team B1 NIT)', async () => {
    const chain = path.join(dir, 'Warm Room.RfxChain');
    fs.writeFileSync(chain, '<chain/>');
    const r = await job(await run('dsl_load_fx_chain', { track: IDS.lead, chainPath: chain, clearExisting: true }));
    expect(r.success).toBe(true);
    expect(mockHost.calls.map((c) => c.method)).toEqual(['removePlugin', 'removePlugin', 'removePlugin', 'loadTrackExternalFx']);
    expect(mockHost.groups).toHaveLength(4);
    expect(mockHost.groups[0]).toMatch(/^plan:/);
    expect(new Set(mockHost.groups).size).toBe(1);
  });
});

describe('red team B3 NIT', () => {
  it('a scan-cache failure in dsl_load_fx_chain is the "nothing was removed or loaded" sentence', async () => {
    const chain = path.join(dir, 'Warm Room.RfxChain');
    fs.writeFileSync(chain, '<chain/>');
    mockScan.fail = true;
    const r = await job(await run('dsl_load_fx_chain', { track: IDS.lead, chainPath: chain, clearExisting: true }));
    expect(r.success).toBe(false);
    expect(String(r.message)).toMatch(/the plugin scan could not be read \(scan cache unavailable\); nothing was removed or loaded/);
    expect(mockHost.calls).toEqual([]);
  });
});

describe('fxIdForName (red team B1 NIT)', () => {
  it('two effects of one name resolve deterministically: VST3, then AU, then the lowest id', async () => {
    const { fxIdForName } = await import('../core-fx-tool-handlers');
    mockScan.fx = [
      { pluginId: 'AU-Space-x', name: 'Space', type: 'au' },
      { pluginId: 'VST3-Space-b', name: 'space', type: 'vst3' },
      { pluginId: 'VST3-Space-a', name: 'Space', type: 'vst3' },
      { pluginId: 'VST-Space', name: 'Space', type: 'vst' },
    ];
    expect(await fxIdForName('SPACE')).toEqual({ ok: true, pluginId: 'VST3-Space-a' });
    mockScan.fx.reverse();
    expect(await fxIdForName('Space')).toEqual({ ok: true, pluginId: 'VST3-Space-a' });
    mockScan.fx = [{ pluginId: 'VST-Space', name: 'Space', type: 'vst' }, { pluginId: 'AU-Space-x', name: 'Space', type: 'au' }];
    expect(await fxIdForName('Space')).toEqual({ ok: true, pluginId: 'AU-Space-x' });
    // an exact scan id wins over any name
    expect(await fxIdForName('VST-Space')).toEqual({ ok: true, pluginId: 'VST-Space' });
  });

  it('a missing name and an instrument name are refused in words, and load_fx_chain then removes nothing', async () => {
    const { fxIdForName } = await import('../core-fx-tool-handlers');
    mockScan.instruments = [{ pluginId: 'VST3-Surge XT-4e479fad-190e4fbd', name: 'Surge XT' }];
    expect(await fxIdForName('Nope')).toEqual({ ok: false, error: "no installed effect is named 'Nope' (sas run fx_list_plugins lists the installed effects)" });
    expect(await fxIdForName('surge xt')).toEqual({ ok: false, error: "'surge xt' is an instrument, not an effect; set it with rack_set_instrument" });
    const chain = path.join(dir, 'Surge XT.RfxChain');
    fs.writeFileSync(chain, '<chain/>');
    const r = await job(await run('dsl_load_fx_chain', { track: IDS.lead, chainPath: chain, clearExisting: true }));
    expect(r.success).toBe(false);
    expect(String(r.message)).toMatch(/is an instrument, not an effect.*nothing was removed or loaded/);
    expect(mockHost.calls).toEqual([]);
  });
});
