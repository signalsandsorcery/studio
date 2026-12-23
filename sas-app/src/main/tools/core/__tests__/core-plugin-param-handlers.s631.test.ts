/**
 * @jest-environment node
 *
 * S-631 (D-497 parity, D-499 headless): an External plugin's parameters on a project of the engine core, through
 * the registry (fx_list_params, fx_set_param, dsl_fx_set_param) and the panel door (setSynthParameters), over a fake
 * core that answers the parameter wire as sas-engine-core cc8c526 does (ext_params.rs, C++'s shapes):
 *   - the list: Dry Level, Wet Level, then the automatable parameters by the legacy engine's names, range {0, 1};
 *   - a set: clamped to the range, `{success: true}`; out of range: C++'s "Failed to set parameter";
 *   - a slot that is not live: ENGINE_BUSY {reason: slotNotLive}; a child below 3.7: Dry and Wet only, and
 *     NOT_AVAILABLE {reason: pluginHostTooOld} for a plugin parameter.
 * The legacy handlers, the C++ path and the music DB are never touched (D-452).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const mockEngine: { current: unknown } = { current: null };
jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => {
    if (!mockEngine.current) throw new Error('no fake engine');
    return mockEngine.current;
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
/** S-578 R14's lift after a sound edit: a mock (true: a freeze was lifted; an Error: the lift failed). */
const mockLift = jest.fn(async (_trackId: string, _label: string): Promise<boolean> => false);
const mockFrozen = jest.fn(() => false);
jest.mock('../../../services/core-track-freeze', () => ({
  isCoreTrackFrozen: () => mockFrozen(),
  liftCoreFreezeAfterEdit: (trackId: string, label: string) => mockLift(trackId, label),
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

import type { BridgeResult, PluginParameterInfo } from '../../../../audio-engine/bridge-interface';
import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import { ToolRegistry } from '../../../services/tool-registry';
import { runInExecuteContext } from '../../../services/execute-context';
import { coreWriteContextFor, runInCoreWrite } from '../../../services/core-write-context';
import type { Actor } from '../../../../shared/types/actor';
import { IntentLog } from '../../../services/intent-log';
import { installFakeCore, uninstallFakeCore, FakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS, PROJECT_REF_ID } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { CORE_ROUTED_READS, CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tool-core-classification';
import { classifyHostMethodForCore } from '../../../services/plugin-host-core-classification';
import { dispatchCoreHostMethod } from '../../../services/core-host-methods';
import { coreParamFailure } from '../../../services/core-plugin-params';
import { hasCachedParamTable, invalidateParamCache } from '../../../services/plugin-host-mixins/instrument';
import { PluginError } from '../../../../shared/types/plugin-sdk.types';

type Json = Record<string, unknown>;
const SYNTH = '@signalsandsorcery/synth-generator';

/** The core's External row for the Bass track's slot 0 (ext_params.rs: Dry, Wet, then the automatable, by the legacy engine's names). */
class ParamFake extends FakeCore {
  readonly sets: Array<{ trackId: string; pluginIndex: number; paramIndex: number; value: number }> = [];
  /** The Undo step each value was said to be part of. */
  readonly groups: Array<string | undefined> = [];
  values = new Map<number, number>([[0, 0], [1, 1], [2, 0.5], [3, 0.2], [4, 0], [5, 0.7]]);
  /** 'live' | the core's not-live answers */
  mode: 'live' | 'notLive' | 'tooOld' = 'live';
  lists = 0;
  names = ['Dry Level', 'Wet Level', 'Cutoff', 'Resonance', 'Unnamed 5', 'Cutoff (2)'];

  own(trackId: string, pluginId: string): void {
    const t = this.track(trackId);
    if (!t) throw new Error(`no track ${trackId}`);
    (t.track as Json).meta = { 'app.owner': pluginId };
  }

  private rows(): PluginParameterInfo[] {
    const names = this.mode === 'tooOld' ? this.names.slice(0, 2) : this.names;
    return names.map((name, index) => ({ name, index, currentValue: this.values.get(index) ?? 0, rangeMin: 0, rangeMax: 1, automated: false }) as PluginParameterInfo);
  }

  async listPluginParameters(trackId: string, pluginIndex: number): Promise<BridgeResult<PluginParameterInfo[]>> {
    this.lists++;
    if (this.mode === 'notLive') return { ok: false, errorCode: 'ENGINE_BUSY', error: 'the slot is not live', details: { retryable: true, reason: 'slotNotLive' } };
    if (trackId !== IDS.bass || pluginIndex !== 0) return { ok: true, data: [] }; // C++: an unknown row lists []
    return { ok: true, data: this.rows() };
  }

  async setPluginParameter(trackId: string, pluginIndex: number, paramIndex: number, value: number, group?: string): Promise<BridgeResult<{ success: boolean }>> {
    if (this.mode === 'notLive') return { ok: false, errorCode: 'ENGINE_BUSY', error: 'the slot is not live', details: { retryable: true, reason: 'slotNotLive' } };
    if (this.mode === 'tooOld' && paramIndex >= 2) {
      return { ok: false, errorCode: 'NOT_AVAILABLE', error: 'pluginParameters not available', details: { what: 'pluginParameters', reason: 'pluginHostTooOld', retryable: false } };
    }
    if (trackId !== IDS.bass || pluginIndex !== 0 || paramIndex >= this.names.length) return { ok: false, error: 'Failed to set parameter' };
    const v = Math.min(1, Math.max(0, value));
    this.values.set(paramIndex, v);
    this.sets.push({ trackId, pluginIndex, paramIndex, value: v });
    this.groups.push(group);
    return { ok: true, data: { success: true } };
  }
}

let fake: ParamFake;
const registry = ToolRegistry.getInstance();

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

function host(method: string, args: unknown[], caps: string[] = ['requiresSurgeXT'], pluginId: string = SYNTH): Promise<unknown> {
  const p = dispatchCoreHostMethod(
    {
      pluginId,
      activeSceneId: IDS.verse,
      projectRef: PROJECT_REF_ID,
      assertCapability: (name) => {
        if (!caps.includes(name)) throw new PluginError('CAPABILITY_DENIED', `no ${name}`);
      },
    },
    method,
    args
  );
  if (p === null) throw new Error(`${method} is not routed`);
  return p;
}

beforeEach(() => {
  mockFrozen.mockReturnValue(false);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  mockUserData.dir = fs.mkdtempSync(path.join(os.tmpdir(), 's631-'));
  fake = new ParamFake();
  fake.own(IDS.bass, SYNTH);
  mockEngine.current = fake;
  installFakeCore(fake);
  invalidateParamCache();
  mockLift.mockReset();
  mockLift.mockResolvedValue(false);
  registerTools();
});

afterEach(() => {
  uninstallFakeCore();
  mockEngine.current = null;
  registry.clear();
  fs.rmSync(mockUserData.dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('the ledgers', () => {
  it('routes the three tools and setSynthParameters; dsl_sweep (automation, D-436) stays refused', () => {
    for (const t of ['fx_list_params', 'fx_set_param', 'dsl_fx_set_param']) expect([t, classifyToolForCore(t)]).toEqual([t, { core: 'native', route: 'core' }]);
    expect(CORE_ROUTED_READS.has('fx_list_params')).toBe(true);
    expect(classifyHostMethodForCore('setSynthParameters').core).toBe('route');
    expect(classifyToolForCore('dsl_sweep').core).toBe('unsupported');
  });
});

describe('fx_list_params / fx_set_param', () => {
  it("lists the core's rows as they are (Dry, Wet, then the legacy engine's names)", async () => {
    const r = await run('fx_list_params', { track: 'Bass', pluginIndex: 0 });
    expect(r).toMatchObject({ success: true, message: "Plugin 0 on 'Bass' has 6 parameter(s)", changes: { trackId: IDS.bass, pluginIndex: 0 } });
    expect(((r.changes as Json).parameters as PluginParameterInfo[]).map((p) => p.name)).toEqual(fake.names);
  });

  it('sets by index (the core clamps); an index past the list is the core\'s refusal in words', async () => {
    const r = await run('fx_set_param', { track: 'Bass', pluginIndex: 0, paramIndex: 3, value: 1.7 });
    expect(r).toMatchObject({ success: true, changes: { trackId: IDS.bass, pluginIndex: 0, paramIndex: 3, value: 1.7 } });
    expect(fake.sets).toEqual([{ trackId: IDS.bass, pluginIndex: 0, paramIndex: 3, value: 1 }]);
    const bad = await run('fx_set_param', { track: 'Bass', pluginIndex: 0, paramIndex: 40, value: 0.5 });
    expect(bad).toMatchObject({ success: false, message: 'Failed to set parameter: Failed to set parameter' });
    expect(bad.remediation?.category).toBe('validation_failed');
    expect(await run('fx_set_param', { track: 'Bass', pluginIndex: -1, paramIndex: 0, value: 0 })).toMatchObject({ success: false, error: 'Invalid pluginIndex' });
  });

  it('a track with no plugin is refused before the engine; a slot that is not live is busy (retryable)', async () => {
    expect(await run('fx_list_params', { track: IDS.lead2, pluginIndex: 0 })).toMatchObject({ success: false, error: 'track_has_no_plugin' });
    expect(fake.lists).toBe(0);
    fake.mode = 'notLive';
    const r = await run('fx_set_param', { track: 'Bass', pluginIndex: 0, paramIndex: 2, value: 0.1 });
    expect(r).toMatchObject({ success: false, error: 'slotNotLive' });
    expect(r.remediation).toMatchObject({ category: 'engine_unreachable', retryable: true });
  });

  it('a plugin host below 3.7: Dry and Wet listed only; a plugin parameter NOT_AVAILABLE, not retryable', async () => {
    fake.mode = 'tooOld';
    const l = await run('fx_list_params', { track: 'Bass', pluginIndex: 0 });
    expect(((l.changes as Json).parameters as PluginParameterInfo[]).map((p) => p.name)).toEqual(['Dry Level', 'Wet Level']);
    const r = await run('fx_set_param', { track: 'Bass', pluginIndex: 0, paramIndex: 2, value: 0.1 });
    expect(r).toMatchObject({ success: false, error: 'pluginHostTooOld' });
    expect(r.remediation).toMatchObject({ category: 'engine_feature_unavailable', retryable: false });
    expect(await run('fx_set_param', { track: 'Bass', pluginIndex: 0, paramIndex: 1, value: 0.4 })).toMatchObject({ success: true });
  });
});

describe('the Undo step of a set value', () => {
  const set = (value: number, options: Json = {}): Promise<OperationResult> =>
    registry.execute('fx_set_param', { track: 'Bass', pluginIndex: 0, paramIndex: 2, value }, { provenance: 'agent', ...options });

  it('a value on its own names no step, so one movement is one step however many calls it took', async () => {
    for (const value of [0.1, 0.2, 0.3]) expect(await set(value)).toMatchObject({ success: true });
    expect(fake.groups).toEqual([undefined, undefined, undefined]);
  });

  it('on a frozen track it joins the step in which its call lifts the freeze', async () => {
    mockFrozen.mockReturnValue(true);
    expect(await set(0.1)).toMatchObject({ success: true });
    expect(fake.groups).toEqual([expect.stringMatching(/^plan:call-/)]);
  });

  it('inside a plan it joins the step of the plan, each value the same', async () => {
    const plan = coreWriteContextFor({ kind: 'agent', participantId: 'agent:test' } as Actor, 'int_plan');
    await runInExecuteContext({ provenance: 'agent', actor: { kind: 'agent', participantId: 'agent:test' } as Actor, intentId: 'int_plan' }, () => runInCoreWrite(plan, async () => {
      for (const value of [0.1, 0.2]) expect(await set(value)).toMatchObject({ success: true });
    }));
    expect(fake.groups).toEqual(['plan:call-int_plan', 'plan:call-int_plan']);
  });
});

describe('fx_set_param and a frozen track (S-578 R14)', () => {
  it('lifts the freeze after the set lands', async () => {
    mockLift.mockResolvedValue(true);
    const r = await run('fx_set_param', { track: 'Bass', pluginIndex: 0, paramIndex: 2, value: 0.4 });
    expect(r).toMatchObject({ success: true });
    expect((r.changes as Json).warnings).toBeUndefined();
    expect(mockLift).toHaveBeenCalledWith(IDS.bass, 'parameter change');
    expect(fake.sets).toHaveLength(1);
  });

  it('a failed lift is a warning; the set stands', async () => {
    mockLift.mockRejectedValue(new Error('The parameter change was applied, but "Bass" is still frozen'));
    const r = await run('fx_set_param', { track: 'Bass', pluginIndex: 0, paramIndex: 2, value: 0.4 });
    expect(r).toMatchObject({ success: true, changes: { warnings: [expect.stringMatching(/still frozen/)] } });
    expect(fake.values.get(2)).toBe(0.4);
  });

  it('a refused set lifts nothing', async () => {
    await run('fx_set_param', { track: 'Bass', pluginIndex: 0, paramIndex: 40, value: 0.4 });
    expect(mockLift).not.toHaveBeenCalled();
  });
});

describe('dsl_fx_set_param', () => {
  it("picks the FIRST name containing the needle (the legacy rule), then sets it; the legacy reply's shape", async () => {
    const r = await run('dsl_fx_set_param', { track: 'Bass', fx: '0', paramName: 'cutoff', value: 0.25 });
    expect(r).toMatchObject({ success: true, changes: { trackId: IDS.bass, fxIndex: 0, paramIndex: 2, paramName: 'Cutoff', value: 0.25 } });
    expect(r.message).toMatch(/^Set Cutoff on .* = 0\.25$/);
    expect(fake.sets.slice(-1)).toEqual([{ trackId: IDS.bass, pluginIndex: 0, paramIndex: 2, value: 0.25 }]);
  });

  it("resolves an External by the name the app recorded for its slot (app.plugins), the scan's name", async () => {
    const t = (fake as unknown as { track(id: string): { track: Json } | null }).track(IDS.bass);
    if (!t) throw new Error('no bass');
    t.track.meta = { ...(t.track.meta as Json), 'app.plugins': { [IDS.slotBassSynth]: { pluginId: 'VST3-TAL BassLine 101-1a2b3c4d-5e6f7a8b', name: 'TAL BassLine 101', kind: 'instrument' } } };
    const { peekCoreDocumentStore } = await import('../../../services/core-document-runtime');
    await peekCoreDocumentStore()?.resync();
    const r = await run('dsl_fx_set_param', { track: 'Bass', fx: 'TAL BassLine 101', paramName: 'resonance', value: 0.5 });
    expect(r).toMatchObject({ success: true, changes: { fxIndex: 0, fxName: 'TAL BassLine 101', paramIndex: 3, paramName: 'Resonance' } });
  });

  it('an unknown name lists what there is; neither index nor name is refused up front', async () => {
    const r = await run('dsl_fx_set_param', { track: 'Bass', fx: '0', paramName: 'flange', value: 0.25 });
    expect(r).toMatchObject({ success: false, error: 'Parameter not found' });
    expect((r.changes as Json).availableParameters).toHaveLength(6);
    expect(await run('dsl_fx_set_param', { track: 'Bass', fx: '0', value: 0.25 })).toMatchObject({ success: false, error: 'Invalid input' });
    expect(fake.sets).toEqual([]);
  });
});

describe('setSynthParameters (the panel door)', () => {
  it('resolves exact, then normalized names, writes each, and caches the table per slot', async () => {
    await host('setSynthParameters', [IDS.bass, { Cutoff: 0.3, resonance: 0.6 }]);
    expect(fake.sets.map((s) => [s.paramIndex, s.value])).toEqual([
      [2, 0.3],
      [3, 0.6],
    ]);
    // a short list (under 64) is not cached: the next call lists again
    await host('setSynthParameters', [IDS.bass, { 'Cutoff (2)': 0.9 }]);
    expect(fake.lists).toBe(2);
    expect(fake.sets.slice(-1)).toEqual([{ trackId: IDS.bass, pluginIndex: 0, paramIndex: 5, value: 0.9 }]);
  });

  it('relative mode rides on the live value, clamped to the range', async () => {
    await host('setSynthParameters', [IDS.bass, { Resonance: 0.9 }, 0, { relative: true }]);
    expect(fake.sets).toEqual([{ trackId: IDS.bass, pluginIndex: 0, paramIndex: 3, value: 1 }]);
  });

  it('refuses: an unknown name (strict), a track the panel does not own, no capability, a slot that is not live', async () => {
    await expect(host('setSynthParameters', [IDS.bass, { Flange: 0.1 }])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(host('setSynthParameters', [IDS.lead, { Cutoff: 0.1 }])).rejects.toMatchObject({ code: 'NOT_OWNED' });
    await expect(host('setSynthParameters', [IDS.bass, { Cutoff: 0.1 }], [])).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
    fake.mode = 'notLive';
    await expect(host('setSynthParameters', [IDS.bass, { Cutoff: 0.1 }])).rejects.toMatchObject({ code: 'ENGINE_ERROR', details: { reason: 'slotNotLive', retryable: true } });
    expect(fake.sets).toEqual([]);
  });

  it('AMEND A2: an External listing only Dry and Wet (a host too old or missing) is the unavailable refusal, not Unknown parameter(s)', async () => {
    fake.mode = 'tooOld';
    await expect(host('setSynthParameters', [IDS.bass, { Cutoff: 0.1 }])).rejects.toMatchObject({
      code: 'NOT_IMPLEMENTED',
      details: { reason: 'hostRowsOnly', retryable: false },
      message: expect.stringMatching(/too old or not running/),
    });
    expect(fake.sets).toEqual([]);
  });

  it("NIT: invalidateParamCache(trackId) clears a core project's table (core:<trackId>:<slot>)", async () => {
    fake.names = ['Dry Level', 'Wet Level', ...Array.from({ length: 70 }, (_, i) => `P${i}`)];
    await host('setSynthParameters', [IDS.bass, { P3: 0.5 }]);
    expect(hasCachedParamTable(`core:${IDS.bass}:${IDS.slotBassSynth}`)).toBe(true);
    invalidateParamCache(IDS.bass);
    expect(hasCachedParamTable(`core:${IDS.bass}:${IDS.slotBassSynth}`)).toBe(false);
  });
});

describe('coreParamFailure', () => {
  it('classifies the core refusals', () => {
    expect(coreParamFailure({ ok: false, errorCode: 'ENGINE_BUSY', error: 'x', details: { reason: 'slotNotLive' } })).toMatchObject({ kind: 'busy', reason: 'slotNotLive', retryable: true });
    expect(coreParamFailure({ ok: false, errorCode: 'NOT_AVAILABLE', error: 'x', details: { reason: 'noPluginHost' } })).toMatchObject({ kind: 'unavailable', retryable: false });
    expect(coreParamFailure({ ok: false, error: 'Failed to set parameter' })).toMatchObject({ kind: 'refused', retryable: false });
    expect(coreParamFailure({ ok: false, error: 'socket closed' })).toMatchObject({ kind: 'engine', retryable: true });
  });
});
