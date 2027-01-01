/**
 * @jest-environment node
 *
 * While the list of installed plug-ins is not there yet, nothing is decided from it: an instrument is never kept as an
 * effect, and an installed instrument is never called missing. A request the engine did not answer is uncertain
 * unless it never left this process.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { BridgeResult } from '../../../audio-engine/bridge-interface';
import { engineErrorResult, unansweredResult } from '../../../audio-engine/engine-client-core';
import { dispatchCoreHostMethod } from '../core-host-methods';
import {
  _resetCoreHostingForTests,
  _resetCoreScanWaitForTests,
  _setCoreCreateRetryDelayForTests,
  _setCoreHostingEngineForTests,
  _setScanReadBoundForTests,
  CREATE_LOAD_SCAN_WAIT_MS,
} from '../core-plugin-hosting';
import { installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { FakeHostingCore } from './fixtures/core-hosting-fake';
import { IDS, PROJECT_REF_ID } from './fixtures/core-s3-transcripts';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the shared engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));

/** `slow`: no answer inside the bound; `notReady`: answers at once from an empty list; `ready`: the finished list. */
let mockList: 'slow' | 'notReady' | 'ready' = 'ready';
let mockInstruments: string[] = [];
let mockFx: string[] = [];
const mockRead = <T>(v: T): Promise<T> => (mockList === 'slow' ? new Promise<T>(() => undefined) : Promise.resolve(v));
const mockFind = (ids: string[], id: unknown): { pluginId: string; name: string } | undefined =>
  mockList === 'ready' && ids.includes(String(id)) ? { pluginId: String(id), name: String(id) } : undefined;
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    get isCacheValid() {
      return mockList === 'ready';
    },
    getInstrumentByPluginId: (id: unknown) => mockRead(mockFind(mockInstruments, id)),
    getInstrumentByName: () => mockRead(undefined),
    getByClassId: () => mockRead(undefined),
    peekByClassId: () => undefined,
    getInstrumentPluginIdSet: () => mockRead(new Set(mockInstruments)),
    getFxPluginIdSet: () => mockRead(new Set(mockFx)),
    getFxByPluginId: (id: unknown) => mockRead(mockFind(mockFx, id)),
  },
}));
let mockStart = 1;
let mockPhase: 'pending' | 'settled' = 'settled';
jest.mock('../core-first-scan', () => ({
  coreFirstScanPhase: () => mockPhase,
  coreFirstScanInFlight: () => null,
  coreFirstScanStart: () => mockStart,
  coreFirstScanEndedWithin: async () => false,
}));

const PANEL = 'sas-synth';
const SYNTH_ID = 'VST3-Other Synth-1a2b3c4d-5e6f7a8b';
let fake: FakeHostingCore;
let answer: BridgeResult<unknown> | null;
let loads: number;

const host = (method: string, args: unknown[]): Promise<unknown> =>
  dispatchCoreHostMethod({ pluginId: PANEL, activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID }, method, args) as Promise<unknown>;
const lead = (): { chain: unknown[]; meta: Record<string, unknown> } => fake.track(IDS.lead)!.track as never;

/** The project is opened now: with the lead track's saved synth, or with an empty lead track. */
function open(emptyLead: boolean): void {
  if (emptyLead) lead().chain.length = 0;
  installFakeCore(fake);
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockList = 'ready';
  mockInstruments = [SYNTH_ID];
  mockFx = [];
  mockStart = 1;
  mockPhase = 'settled';
  answer = null;
  loads = 0;
  fake = new FakeHostingCore();
  lead().meta = { 'app.owner': PANEL };
  fake.scanIndex.set(SYNTH_ID, { classId: 'ab'.repeat(16), instrument: true, name: 'Other Synth' });
  _setScanReadBoundForTests(5);
  _setCoreHostingEngineForTests(async () => ({
    coreHostingCall: async (method, params) => {
      if (method === 'plugin.load') {
        loads += 1;
        if (answer) return answer;
      }
      return fake.coreHostingCall(method, params);
    },
  }));
});

afterEach(() => {
  uninstallFakeCore();
  _setCoreHostingEngineForTests(null);
  _setCoreCreateRetryDelayForTests(null);
  _setScanReadBoundForTests(null);
  _resetCoreHostingForTests();
  _resetCoreScanWaitForTests();
  jest.restoreAllMocks();
});

describe('a plug-in the list cannot place yet', () => {
  for (const list of ['slow', 'notReady'] as const) {
    for (const method of ['loadSynthPlugin', 'loadTrackExternalFx']) {
      it(`${method}: is not loaded, and the caller may try again (${list})`, async () => {
        mockList = list;
        open(true);
        await expect(host(method, [IDS.lead, SYNTH_ID])).rejects.toMatchObject({ details: { reason: 'SCAN_NOT_READY', retryable: true } });
        expect(loads).toBe(0);
        expect(lead().chain).toEqual([]);
      });
    }
  }

  it('is refused as an effect once the list says it is an instrument', async () => {
    open(true);
    await expect(host('loadTrackExternalFx', [IDS.lead, SYNTH_ID])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(loads).toBe(0);
  });

  it('is kept as an instrument once the list is there', async () => {
    open(true);
    await expect(host('loadSynthPlugin', [IDS.lead, SYNTH_ID])).resolves.toBe(0);
    expect(Object.values(lead().meta['app.plugins'] as Record<string, unknown>)).toMatchObject([{ pluginId: SYNTH_ID, kind: 'instrument' }]);
  });
});

describe('the "missing" mark of an instrument', () => {
  for (const list of ['slow', 'notReady'] as const) {
    it(`is not set while the list is not there (${list})`, async () => {
      mockList = list;
      open(false);
      const d = await host('getTrackInstrument', [IDS.lead]);
      expect(d).toMatchObject({ name: 'Surge XT' });
      expect(d).not.toHaveProperty('missing');
    });
  }

  it('is set when the finished list does not have it', async () => {
    open(false);
    await expect(host('getTrackInstrument', [IDS.lead])).resolves.toMatchObject({ name: 'Surge XT', missing: true });
  });
});

describe('a load that ended without a code', () => {
  const load = (): Promise<unknown> => host('loadSynthPlugin', [IDS.lead, SYNTH_ID]);
  beforeEach(() => open(true));

  it('is uncertain when the engine never answered', async () => {
    answer = unansweredResult(new Error('Engine shutdown'));
    await expect(load()).rejects.toMatchObject({ code: 'TIMEOUT' });
  });

  it('is definite when it never left, and when the engine refused it', async () => {
    answer = unansweredResult(new Error('Socket write failed for plugin.load: closed'));
    await expect(load()).rejects.toMatchObject({ code: 'PLUGIN_NOT_FOUND' });
    answer = engineErrorResult({ code: -32603, message: 'Failed to load plugin' });
    await expect(load()).rejects.toMatchObject({ code: 'PLUGIN_NOT_FOUND' });
  });
});

it('a scan that one engine start never began does not cut short the wait of the next start', async () => {
  let now = Date.now();
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  let waits = 0;
  _setCoreCreateRetryDelayForTests(async () => {
    waits += 1;
    now += CREATE_LOAD_SCAN_WAIT_MS;
  });
  mockPhase = 'pending';
  answer = { ok: false, errorCode: 'SCAN_NOT_READY', error: 'no plugin scan has finished' };
  open(true);
  const load = (): Promise<unknown> => host('loadSynthPlugin', [IDS.lead, SYNTH_ID]);
  await expect(load()).rejects.toThrow('not ready yet');
  expect(waits).toBe(1);
  await expect(load()).rejects.toThrow('not ready yet');
  expect(waits).toBe(1); // the same start: already waited for
  mockStart = 2;
  await expect(load()).rejects.toThrow('not ready yet');
  expect(waits).toBe(2);
});
