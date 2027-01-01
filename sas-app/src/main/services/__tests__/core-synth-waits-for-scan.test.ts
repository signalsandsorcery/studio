/**
 * @jest-environment node
 *
 * A tool or an agent asks for the default synth while the first plug-in scan of this computer still runs: the load
 * waits for the scan and is done once more, so the generated part has its sound. A scan that does not end is named.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { BridgeResult } from '../../../audio-engine/bridge-interface';
import { dispatchCoreHostMethod } from '../core-host-methods';
import { _resetCoreScanWaitForTests, _setCoreCreateRetryDelayForTests, _setCoreHostingEngineForTests, CREATE_LOAD_SCAN_WAIT_MS } from '../core-plugin-hosting';
import { setCurrentCoreProject } from '../core-project-state';
import { installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { FakeHostingCore, SYNTH_CLASS, SYNTH_ID } from './fixtures/core-hosting-fake';
import { IDS, PROJECT_REF_ID } from './fixtures/core-s3-transcripts';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the shared engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    getInstrumentByPluginId: jest.fn(async (id: unknown) => (id === 'Surge XT' ? { pluginId: 'Surge XT', name: 'Surge XT' } : undefined)),
    getInstrumentByName: jest.fn(async () => undefined),
    getByClassId: jest.fn(async () => undefined),
    getInstrumentPluginIdSet: jest.fn(async () => new Set(['Surge XT'])),
    getFxPluginIdSet: jest.fn(async () => new Set()),
    getFxByPluginId: jest.fn(async () => undefined),
  },
}));
let mockPhase: 'pending' | 'running' | 'settled' = 'pending';
let mockStart = 1;
jest.mock('../core-first-scan', () => ({ coreFirstScanPhase: () => mockPhase, coreFirstScanInFlight: () => null, coreFirstScanStart: () => mockStart }));

const mockWarm = jest.fn(async () => undefined);
jest.mock('../preset-retrieval-service', () => ({ semanticPatchesEnabled: () => true, getPresetRetrievalService: () => ({ warm: mockWarm }) }));

let fake: FakeHostingCore;
let loads: number;
let refusal: BridgeResult<unknown>;
let onWait: () => void;

const chain = (): Array<Record<string, unknown>> => {
  for (const d of fake.project.decks as Array<{ scenes: Array<{ tracks: Array<Record<string, unknown>> }> }>) {
    for (const s of d.scenes) for (const t of s.tracks) if (t.id === IDS.lead) return t.chain as Array<Record<string, unknown>>;
  }
  throw new Error('no track');
};
const load = (): Promise<unknown> =>
  dispatchCoreHostMethod({ pluginId: 'sas-synth', activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID }, 'loadSynthPlugin', [IDS.lead, 'Surge XT']) as Promise<unknown>;

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockPhase = 'pending';
  loads = 0;
  refusal = { ok: false, errorCode: 'SCAN_NOT_READY', error: 'no plugin scan has finished' };
  fake = new FakeHostingCore();
  chain().length = 0;
  installFakeCore(fake);
  _setCoreHostingEngineForTests(async () => ({
    coreHostingCall: async (method, params) => {
      if (method !== 'plugin.load') return fake.coreHostingCall(method, params);
      loads += 1;
      return mockPhase === 'settled' && refusal.errorCode === 'SCAN_NOT_READY' ? fake.coreHostingCall(method, { ...params, pluginId: SYNTH_ID }) : refusal;
    },
  }));
  onWait = () => { mockPhase = 'settled'; };
  _setCoreCreateRetryDelayForTests(async () => onWait());
});

afterEach(() => {
  uninstallFakeCore();
  _setCoreHostingEngineForTests(null);
  _setCoreCreateRetryDelayForTests(null);
  _resetCoreScanWaitForTests();
  jest.restoreAllMocks();
});

describe('the default synth, asked for while the first scan runs', () => {
  it('is on the track once the scan is done', async () => {
    await expect(load()).resolves.toBe(0);
    expect(chain().map((s) => s.identifier)).toEqual([SYNTH_CLASS]);
    expect(loads).toBe(2);
  });

  it('says that the list is not ready when the scan does not end in time, and asks the engine no second time', async () => {
    const start = Date.now();
    let now = start;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    onWait = () => { now += CREATE_LOAD_SCAN_WAIT_MS; };
    await expect(load()).rejects.toThrow('the list of installed plug-ins is not ready yet');
    expect(chain()).toEqual([]);
    expect(loads).toBe(1);
  });

  it('writes nothing into another project that was opened meanwhile', async () => {
    onWait = () => { mockPhase = 'settled'; setCurrentCoreProject(null); };
    await expect(load()).rejects.toMatchObject({ details: { reason: 'PROJECT_CHANGED_WHILE_WAITING' } });
    expect(loads).toBe(1);
  });

  it('does not wait for a plug-in that the finished list does not have', async () => {
    refusal = { ok: false, errorCode: 'PLUGIN_NOT_FOUND', error: 'not listed' };
    const waited = jest.fn(() => { mockPhase = 'settled'; });
    onWait = waited;
    await expect(load()).rejects.toMatchObject({ code: 'PLUGIN_NOT_FOUND' });
    expect(waited).not.toHaveBeenCalled();
    expect(loads).toBe(1);
  });
});

describe('what the choice of a sound reads', () => {
  const create = (loadSynth: boolean): Promise<unknown> =>
    dispatchCoreHostMethod({ pluginId: 'sas-synth', activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID }, 'createTrack', [{ name: 'Part', loadSynth }]) as Promise<unknown>;

  it('is read as soon as a track with the default synth is there, and not for a track without it', async () => {
    mockPhase = 'settled';
    mockWarm.mockClear();
    await create(false);
    expect(mockWarm).not.toHaveBeenCalled();
    await create(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockWarm).toHaveBeenCalledTimes(1);
  });
});
