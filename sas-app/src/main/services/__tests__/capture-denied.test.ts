/**
 * @jest-environment node
 *
 * `SAS_HEADLESS_CONSENT=deny:capture`: nothing opens an audio input, by command or from the window, and nobody is asked.
 * The setting can only forbid: `allow:capture` and a grant let nothing through that is asked about.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockAsk = jest.fn<() => Promise<{ response: number }>>();
jest.mock('electron', () => ({
  dialog: { showMessageBox: () => mockAsk() },
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, isVisible: () => true }] },
  app: { isHidden: () => false },
}));

// What opens the input is stood in for: here counts only whether it is reached.
const mockRan = jest.fn((name: string) => ({ success: true, action: name, message: 'ran', events: [] }));
jest.mock('../../tools/core/core-tool-handlers', () => ({ CORE_TOOL_HANDLERS: {
  input_set_latency: async () => mockRan('input_set_latency'), input_monitoring_start: async () => mockRan('input_monitoring_start'),
} }));
jest.mock('../../tools/core/core-recording-store-handlers', () => ({
  setRecordingProjectSource: () => undefined, CORE_STORE_RECORDING_TOOL_HANDLERS: { recording_start: async () => mockRan('recording_start') },
}));

import { LOCAL_OWNER_ACTOR, type Actor } from '../../../shared/types/actor';
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import * as recording from '../../tools/recording-tools';
import { setApprovalPresence } from '../approval-gate';
import { ConsentLedger, parseHeadlessConsent } from '../consent-ledger';
import { coreIpcRefusal } from '../project-write-gate';
import { setCurrentCoreProject } from '../core-project-state';
import { ToolRegistry } from '../tool-registry';
import { coreState } from './fixtures/core-s4-fake-core';

const AGENT: Actor = { participantId: 'door:abc', kind: 'agent', surface: 'cli', verified: true, runId: 'run_1' };
const SETTING = 'SAS_HEADLESS_CONSENT=deny:capture';
const OPENS: [string, Record<string, unknown>][] = [
  ['recording_start', {}], ['input_set_latency', { probe: true }], ['input_set_latency', { probe: 'true' }], ['input_monitoring_start', {}],
];
const ran = (): string[] => mockRan.mock.calls.map(([name]) => name);
const recordingSwitch = process.env.SAS_STORE_RECORDING;
const call = (name: string, params: Record<string, unknown>): Promise<OperationResult> => ToolRegistry.getInstance().execute(name, params, { actor: AGENT });

beforeEach(() => {
  mockRan.mockClear();
  setCurrentCoreProject(coreState());
  process.env.SAS_STORE_RECORDING = '1';
  mockAsk.mockReset().mockResolvedValue({ response: 0 });
  ConsentLedger.resetForTests();
  setApprovalPresence({ isAttached: () => true, watchDetach: () => () => undefined });
  const registry = ToolRegistry.getInstance();
  registry.clear();
  for (const tool of [recording.recording_start, recording.input_set_latency, recording.input_monitoring_start]) {
    registry.register({ ...tool, emits: undefined, emitsNone: undefined });
  }
});
afterEach(() => {
  setApprovalPresence(null);
  setCurrentCoreProject(null);
  delete process.env.SAS_HEADLESS_CONSENT;
  process.env.SAS_STORE_RECORDING = recordingSwitch;
});

describe('deny:capture', () => {
  it.each(OPENS)('refuses %s %j by the name of the setting: nothing runs and nobody is asked', async (name, params) => {
    process.env.SAS_HEADLESS_CONSENT = 'deny:capture';
    expect(await call(name, params)).toMatchObject({ success: false, error: 'consent_denied', message: expect.stringContaining(SETTING) });
    expect([ran(), mockAsk.mock.calls.length]).toEqual([[], 0]);
  });

  it('takes a recording delay that is typed in', async () => {
    process.env.SAS_HEADLESS_CONSENT = 'deny:capture';
    expect(await call('input_set_latency', { samples: 512 })).toMatchObject({ success: true });
    expect(ran()).toEqual(['input_set_latency']);
  });

  it.each(['audioDevice:startInputMonitoring', 'audioDevice:autoSetInputGain', 'audioRouting:probeMicLatency'])('refuses the window %s, too', (channel) => {
    process.env.SAS_HEADLESS_CONSENT = 'deny:capture';
    expect(coreIpcRefusal(channel)).toMatchObject({ success: false, errorCode: 'consent_denied', error: expect.stringContaining(SETTING) });
    expect(coreIpcRefusal('audioDevice:setRecordingLatencyOffset')).toBeNull();
    delete process.env.SAS_HEADLESS_CONSENT;
    expect(coreIpcRefusal(channel)?.errorCode).not.toBe('consent_denied');
  });
});

describe('the setting only forbids', () => {
  it.each(OPENS.slice(0, 3))('allow:capture still asks before %s %j', async (name, params) => {
    process.env.SAS_HEADLESS_CONSENT = 'allow:capture';
    expect(await call(name, params)).toMatchObject({ success: false });
    expect([ran(), mockAsk.mock.calls.length]).toEqual([[], 1]);
    mockAsk.mockResolvedValue({ response: 1 });
    expect(await call(name, params)).toMatchObject({ success: true });
    expect([ran(), mockAsk.mock.calls.length]).toEqual([[name], 2]);
  });

  it('is reported as not understood, and nothing can be allowed ahead of time', () => {
    expect(parseHeadlessConsent('allow:capture').ignored).toEqual(['allow:capture']);
    const ledger = ConsentLedger.getInstance();
    for (const scope of ['session', 'run'] as const) {
      expect(() => ledger.grant({ participantId: AGENT.participantId, consentClass: 'capture', scope, runId: 'run_1', grantedBy: LOCAL_OWNER_ACTOR })).toThrow(/never granted ahead of time/);
    }
    expect(ledger.decide({ consentClass: 'capture', actor: AGENT, env: { SAS_HEADLESS_CONSENT: 'allow:capture' } }).decision).toBe('ask');
  });
});
