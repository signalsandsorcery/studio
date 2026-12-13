/**
 * @jest-environment node
 *
 * S-639 B5 (D-499): dsl_midi_stutter / dsl_midi_reverse on a core project, through the registry: their ONE handler
 * body (fill-tools.ts, the shared route) with the core backend (core-midi-transform.ts): the notes read from the
 * document's clip, the legacy transform, ONE clip.editNotes replace in the call's plan group, the history entry in the
 * owning panel's own soundHistory. Never the music DB or the legacy engine.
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
import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { installFakeCore, uninstallFakeCore, FakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tool-core-classification';
import { TICKS_PER_QUARTER } from '../../../services/core-document';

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
let fakeCore: OwnedFake;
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
  fakeCore = fake;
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

const Q = TICKS_PER_QUARTER;

describe('dsl_midi_stutter / dsl_midi_reverse on a core project', () => {
  it('are routed; the stutter replaces the clip in ONE write and records the history in the owner panel', async () => {
    for (const t of ['dsl_midi_stutter', 'dsl_midi_reverse']) expect([t, classifyToolForCore(t)]).toEqual([t, { core: 'native', route: 'core' }]);
    fakeCore.clips.set(IDS.clipLead, [{ start: 0, dur: Q, pitch: 60, vel: 100 }, { start: 2 * Q, dur: Q, pitch: 64, vel: 90 }]);
    mockHost.answer = (m) => (m === 'getSceneData' ? null : undefined);
    const n = fakeCore.submits().length;
    const r = await run('dsl_midi_stutter', { track: IDS.lead, windowBeats: 1, repeats: 2 });
    expect(r).toMatchObject({ success: true, changes: { track: 'Synth Lead', trackId: IDS.lead, mode: 'stutter', windowBeats: 1, repeats: 2, notesBefore: 2 } });
    const after = fakeCore.clips.get(IDS.clipLead)!;
    expect(after.length).toBe((r.changes as { notesAfter: number }).notesAfter);
    expect(after.length).toBeGreaterThan(2);
    const sent = fakeCore.submits().slice(n);
    expect(sent.map((x) => String(x.command))).toEqual(['clip.editNotes']);
    expect(String(sent[0]!.group)).toMatch(/^plan:/);
    const set = mockHost.calls.find((c) => c.method === 'setSceneData');
    expect(set).toMatchObject({ pluginId: SYNTH, args: [IDS.verse, `track:${IDS.lead}:soundHistory`, expect.objectContaining({ entries: [expect.objectContaining({ label: 'stutter (1-beat ×2)' })] })] });
  });

  it('reverse mirrors the notes inside the window; an empty track is the legacy refusal; a bad window is refused first', async () => {
    fakeCore.clips.set(IDS.clipLead, [{ start: 0, dur: Q, pitch: 60, vel: 100 }, { start: 3 * Q, dur: Q, pitch: 67, vel: 90 }]);
    mockHost.answer = () => null;
    const r = await run('dsl_midi_reverse', { track: IDS.lead, windowBeats: 4 });
    expect(r).toMatchObject({ success: true, changes: { mode: 'reverse', windowBeats: 4, notesBefore: 2, notesAfter: 2 } });
    const byPitch = new Map(fakeCore.clips.get(IDS.clipLead)!.map((x) => [x.pitch, x.start / Q]));
    expect(byPitch.get(67)).toBeCloseTo(0, 6); // the last note now starts the window
    expect(byPitch.get(60)).toBeCloseTo(3, 6);
    fakeCore.clips.set(IDS.clipLead, []);
    expect(await run('dsl_midi_reverse', { track: IDS.lead })).toMatchObject({ success: false, error: 'Track has no MIDI' });
    expect(await run('dsl_midi_stutter', { track: IDS.lead, windowBeats: 0 })).toMatchObject({ success: false, error: 'windowBeats must be > 0' });
  });
});
