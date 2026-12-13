/**
 * @jest-environment node
 *
 * D-499: panel_duplicate_track on a core project, through the registry: the owning panel (`meta['app.owner']`) runs
 * its duplicateTrack (recorded here; the host handler's own suite is core-plugin-hosting.test.ts). A track no panel
 * owns is refused; the panel's warnings come back in the reply. Never the music DB or the legacy engine.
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

describe('panel_duplicate_track (core project)', () => {
  it('is routed; runs the owner\'s duplicateTrack and answers its copy with the warnings', async () => {
    expect(classifyToolForCore('panel_duplicate_track')).toEqual({ core: 'native', route: 'core' });
    mockHost.answer = (m) => (m === 'duplicateTrack' ? { id: 'c1', name: 'Synth Lead-copy', dbId: 'c1', role: 'synth', instrumentPluginId: null, instrumentName: null, warnings: ['no new preset'] } : undefined);
    const r = await run('panel_duplicate_track', { track: IDS.lead });
    expect(mockHost.calls).toEqual([{ pluginId: SYNTH, method: 'duplicateTrack', args: [IDS.lead] }]);
    expect(r).toMatchObject({ success: true, changes: { trackId: 'c1', name: 'Synth Lead-copy', sourceTrackId: IDS.lead, panel: SYNTH, sceneId: IDS.verse, warnings: ['no new preset'] } });
  });

  it('a track no panel owns is refused in words; the panel\'s refusal is the reply', async () => {
    const n = await run('panel_duplicate_track', { track: IDS.lead2 });
    expect(n.success).toBe(false);
    expect(mockHost.calls).toEqual([]);
    mockHost.answer = () => new PluginError('TRACK_LIMIT_EXCEEDED', 'reached the maximum of 16 tracks');
    const f = await run('panel_duplicate_track', { track: IDS.bass });
    expect(f).toMatchObject({ success: false, error: 'copy_failed' });
    expect(String(f.message)).toMatch(/maximum of 16 tracks/);
  });
});
