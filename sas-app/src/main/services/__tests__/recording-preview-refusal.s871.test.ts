/**
 * @jest-environment node
 *
 * S-871 P12 (D-714, D-499): the preview records nothing, and every surface says so with ONE typed answer:
 *   - tools (HTTP /execute, MCP sas_run, chat, CLIs all run ToolRegistry.execute): recording_start / _stop /
 *     input_set_gain / the input settings refuse with `unsupported_in_core_project` + the preview's words, with or
 *     without a project open, before their handler (so no probe captures the microphone);
 *   - IPC: Auto-set, Calibrate, the input device and gain are refused with no project open too; the reply's `error`
 *     is words (Settings shows it as it is), the typed code is `errorCode`;
 *   - panel host methods: startTrackRecording answers PluginError NOT_IMPLEMENTED in the preview's words.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type { IpcMainInvokeEvent } from 'electron';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));

import { ToolRegistry } from '../tool-registry';
import { IntentLog } from '../intent-log';
import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';
import { CORE_LIBRARY_WRITE_CHANNELS, coreIpcRefusal, gateHostMethod, gateIpcListener, logCoreIpcRefusal, previewInputLevelRefusal, PREVIEW_RECORDING_IPC_CHANNELS } from '../project-write-gate';
import { CORE_LIBRARY_WRITE_REFUSED_TOOLS } from '../../tools/core/core-sample-handlers';
import { coreHostUnsupportedError } from '../plugin-host-core-classification';
import { setCurrentCoreProject } from '../core-project-state';
import { coreState } from './fixtures/core-s4-fake-core';
import { PREVIEW_SAMPLE_LIBRARY_HOST_METHODS, PREVIEW_SAMPLE_LIBRARY_TOOLS, RECORDING_PREVIEW_MESSAGE } from '../../../shared/preview/preview-limitations';
import http from 'http';
import net, { type AddressInfo } from 'net';
import { SASApiServer } from '../../api-server';

const EVENT = {} as IpcMainInvokeEvent;
// S-903 (review MED-1): input monitoring and the input level are refused too
const RECORDING_TOOLS = ['recording_start', 'recording_stop', 'input_set_gain', 'audio_set_input_device', 'audio_set_input_gain', 'input_monitoring_start', 'input_monitoring_stop', 'recording_get_input_level'];

function legacyTool(name: string): ToolDefinition & { handler: jest.Mock<() => Promise<OperationResult>> } {
  const handler = jest.fn(async (): Promise<OperationResult> => ({ success: true, action: name, message: 'legacy ran' }));
  return { name, description: `${name} (test)`, inputSchema: { type: 'object', properties: {}, required: [] }, handler } as ToolDefinition & {
    handler: jest.Mock<() => Promise<OperationResult>>;
  };
}

let registry: ToolRegistry;
let tools: Record<string, ReturnType<typeof legacyTool>>;

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registry = ToolRegistry.getInstance();
  registry.clear();
  tools = Object.fromEntries(RECORDING_TOOLS.map((name) => [name, legacyTool(name)]));
  for (const t of Object.values(tools)) registry.register(t);
});

afterEach(() => {
  setCurrentCoreProject(null);
  registry.clear();
  jest.restoreAllMocks();
});

function expectPreviewRefusal(r: OperationResult, action: string): void {
  expect(r).toMatchObject({
    success: false,
    action,
    error: 'unsupported_in_core_project',
    message: RECORDING_PREVIEW_MESSAGE,
    changes: { previewLimitation: 'recording' },
  });
  expect(r.remediation).toMatchObject({ category: 'engine_feature_unavailable', retryable: false });
}

describe('recording tools refuse the same way everywhere', () => {
  it('with no project open, before any handler (no microphone probe)', async () => {
    for (const name of RECORDING_TOOLS) {
      expectPreviewRefusal(await registry.execute(name, {}, { provenance: 'agent' }), name);
      expect(tools[name].handler).not.toHaveBeenCalled();
    }
  });

  it('with a core project open: the same code and words', async () => {
    setCurrentCoreProject(coreState());
    for (const name of RECORDING_TOOLS) {
      expectPreviewRefusal(await registry.execute(name, {}, { provenance: 'cli' }), name);
      expect(tools[name].handler).not.toHaveBeenCalled();
    }
  });
});

describe('listing (S-903 NIT): the recording tools are listed the same with or without a project', () => {
  it('left out of /actions in both states; marked unavailable in the preview words when asked', () => {
    const names = (): string[] => registry.listTools({ includeDeferred: true }).map((t) => t.name);
    for (const name of RECORDING_TOOLS) expect(names()).not.toContain(name);
    const marked = registry.listTools({ includeDeferred: true, includeUnavailable: true }).filter((t) => RECORDING_TOOLS.includes(t.name));
    expect(marked.map((t) => t.name).sort()).toEqual([...RECORDING_TOOLS].sort());
    for (const t of marked) expect(t.unavailable).toBe(RECORDING_PREVIEW_MESSAGE);
    setCurrentCoreProject(coreState());
    for (const name of RECORDING_TOOLS) expect(names()).not.toContain(name);
  });
});

describe('recording IPC refuses in words, the code in errorCode', () => {
  it('Auto-set, Calibrate, the input device and gain are refused with no project open; the handler never runs', async () => {
    expect([...PREVIEW_RECORDING_IPC_CHANNELS].sort()).toEqual(
      [
        'audioDevice:autoSetInputGain',
        'audioDevice:setInput',
        'audioDevice:setInputGain',
        'audioRouting:probeMicLatency',
        'audioDevice:startInputMonitoring',
        'audioDevice:stopInputMonitoring',
      ].sort()
    );
    for (const ch of PREVIEW_RECORDING_IPC_CHANNELS) {
      const handler = jest.fn((): string => 'captured the microphone');
      const words = RECORDING_PREVIEW_MESSAGE;
      await expect(gateIpcListener(ch, handler)(EVENT)).resolves.toEqual({
        success: false,
        ok: false,
        error: words,
        errorCode: 'unsupported_in_core_project',
        message: words,
        userMessage: words,
      });
      expect(handler).not.toHaveBeenCalled();
    }
  });

  it('on a core project the same channels answer the same words; the routing setup answers its own words', () => {
    setCurrentCoreProject(coreState());
    for (const ch of PREVIEW_RECORDING_IPC_CHANNELS) expect(coreIpcRefusal(ch)).toMatchObject({ error: RECORDING_PREVIEW_MESSAGE, errorCode: 'unsupported_in_core_project' });
    for (const ch of ['audioDevice:setBufferSize', 'audioRouting:applyConfig', 'audioRouting:useSystemDefault']) {
      const r = coreIpcRefusal(ch);
      expect(r?.errorCode).toBe('unsupported_in_core_project');
      expect(r?.error).toBe(r?.message);
      expect(r?.message).not.toMatch(/unsupported_in_core_project|audioDevice:|audioRouting:|new engine/);
    }
    // the switch is refused, but following the default is not: the refusal names the choice that does it
    expect(coreIpcRefusal('audioRouting:useSystemDefault')?.message).toContain('choose System default in the output device list');
  });

  it('every gate refusal carries words in `error` (never the bare code)', () => {
    setCurrentCoreProject(coreState());
    const r = coreIpcRefusal('reconcile:surface');
    expect(r?.errorCode).toBe('unsupported_in_core_project');
    expect(r?.error).toBe(r?.message);
    expect(r?.error).not.toBe('unsupported_in_core_project');
  });

  it('S-903 MED-1: input monitoring is refused in both states; the clip clear still reaches its handler on a core project', () => {
    for (const ch of ['audioDevice:startInputMonitoring', 'audioDevice:stopInputMonitoring']) {
      expect(coreIpcRefusal(ch)).toMatchObject({ error: RECORDING_PREVIEW_MESSAGE, errorCode: 'unsupported_in_core_project' });
    }
    setCurrentCoreProject(coreState());
    for (const ch of ['audioDevice:startInputMonitoring', 'audioDevice:stopInputMonitoring']) {
      expect(coreIpcRefusal(ch)).toMatchObject({ error: RECORDING_PREVIEW_MESSAGE, errorCode: 'unsupported_in_core_project' });
    }
    expect(coreIpcRefusal('audioDevice:clearInputClipIndicator')).toBeNull();
  });

  it('S-903 MED-1: the input level reads a silent inactive meter in the preview words (the code in errorCode)', () => {
    expect(previewInputLevelRefusal()).toEqual({
      peakDb: -120,
      peakLinear: 0,
      clipped: false,
      active: false,
      error: RECORDING_PREVIEW_MESSAGE,
      errorCode: 'unsupported_in_core_project',
    });
  });

  it('S-903 NIT: a preview channel refused with no project open is logged as refused in this preview', () => {
    const warn = console.warn as unknown as jest.Mock;
    const refusal = coreIpcRefusal('audioDevice:startInputMonitoring');
    expect(refusal).not.toBeNull();
    expect(logCoreIpcRefusal('audioDevice:startInputMonitoring', refusal!, Date.now() + 3_600_000)).toBe(true);
    expect(String(warn.mock.calls.at(-1)?.[0])).toContain('refused in this preview');
  });
});

describe('recording host methods', () => {
  it('S-903 LOW-2: the gate refuses them with no project open too, before any body runs', async () => {
    for (const method of ['prepareTrackRecording', 'startTrackRecording', 'stopTrackRecording', 'markRecordingChunkBoundary', 'getRecordingInputLevel']) {
      await expect(gateHostMethod('@signalsandsorcery/recorder', method)).rejects.toMatchObject({
        code: 'NOT_IMPLEMENTED',
        message: RECORDING_PREVIEW_MESSAGE,
        details: { method, family: 'recording', previewLimitation: 'recording' },
      });
    }
    // a non-recording, non-library unsupported method still runs its body with no project open (a core-project refusal)
    await expect(gateHostMethod('@signalsandsorcery/loops', 'notAClassifiedHostMethod')).resolves.toBe(false);
  });

  it('answer PluginError NOT_IMPLEMENTED in the preview words, with the typed reason', () => {
    for (const method of ['prepareTrackRecording', 'startTrackRecording', 'stopTrackRecording', 'markRecordingChunkBoundary', 'getRecordingInputLevel']) {
      const err = coreHostUnsupportedError('@signalsandsorcery/recorder', method);
      expect(err.code).toBe('NOT_IMPLEMENTED');
      expect(err.message).toBe(RECORDING_PREVIEW_MESSAGE);
      expect(err.details).toMatchObject({ reason: 'UNSUPPORTED_IN_CORE_PROJECT', method, family: 'recording', previewLimitation: 'recording' });
    }
  });
});

describe('HTTP /api/v1/execute (the sas CLIs and any HTTP agent)', () => {
  async function freePort(): Promise<number> {
    return new Promise((resolve) => {
      const probe = net.createServer().listen(0, '127.0.0.1', () => {
        const port = (probe.address() as AddressInfo).port;
        probe.close(() => resolve(port));
      });
    });
  }
  function post(port: number, data: unknown): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const payload = JSON.stringify(data);
      const req = http.request(`http://127.0.0.1:${port}/api/v1/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      }, (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => { body += chunk.toString(); });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on('error', reject);
      req.write(payload);
      req.end();
    });
  }

  it('recording_start answers 200 with the typed refusal and its words; the handler never runs', async () => {
    process.env.SAS_API_PORT = String(await freePort());
    process.env.SAS_API_AUTH = 'compat'; // the token has its own tests
    const server = new SASApiServer();
    try {
      server.start();
      await new Promise((resolve) => setTimeout(resolve, 200));
      const res = await post(server.getPort(), { action: 'recording_start', params: {} });
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as { success: boolean; data: OperationResult };
      expect(body.success).toBe(true);
      expectPreviewRefusal(body.data, 'recording_start');
      expect(tools.recording_start.handler).not.toHaveBeenCalled();
    } finally {
      server.stop();
      delete process.env.SAS_API_PORT;
      delete process.env.SAS_API_AUTH;
    }
  });
});

// S-903 AMEND 2 (the welcome-screen question): with no project open the sample-library writers' legacy bodies would
// write the v1 user-samples library. They refuse in every state, with the core project's answer.
describe('sample-library writers refuse with no project open (preview "Sample library")', () => {
  const LIBRARY_TOOLS = [...PREVIEW_SAMPLE_LIBRARY_TOOLS];

  it('names the library tools and their three IPC channels; a pack that is only files is not among them', () => {
    expect(LIBRARY_TOOLS.sort()).toEqual([...CORE_LIBRARY_WRITE_REFUSED_TOOLS].sort());
    expect([...CORE_LIBRARY_WRITE_CHANNELS].sort()).toEqual(['sample-library:import-directory', 'sample-library:sync', 'sample-pack:start-download']);
    expect([...PREVIEW_SAMPLE_LIBRARY_HOST_METHODS]).toEqual([]);
  });

  it('tools: refused before the legacy handler runs, with the sample-library item', async () => {
    for (const name of LIBRARY_TOOLS) {
      const legacy = legacyTool(name);
      registry.register(legacy);
      const r = await registry.execute(name, {}, { provenance: 'agent' });
      expect(r).toMatchObject({ success: false, action: name, error: 'library_import_not_on_new_engine', changes: { previewLimitation: 'sample-library' } });
      expect(r.remediation).toMatchObject({ retryable: false });
      expect(legacy.handler).not.toHaveBeenCalled();
    }
  });

  it('IPC: every library write channel is refused with no project open, before its handler', async () => {
    for (const ch of CORE_LIBRARY_WRITE_CHANNELS) {
      expect(coreIpcRefusal(ch)).toMatchObject({ success: false, errorCode: 'library_import_not_on_new_engine' });
      const handler = jest.fn(async () => ({ success: true }));
      const reply = (await gateIpcListener(ch, handler)(EVENT)) as { errorCode: string; error: string };
      expect(reply.errorCode).toBe('library_import_not_on_new_engine');
      expect(reply.error).not.toBe('library_import_not_on_new_engine');
      expect(handler).not.toHaveBeenCalled();
    }
    // the library READS still answer with no project open
    expect(coreIpcRefusal('sample-library:get-all')).toBeNull();
  });

  it('a user\'s own drum and instrument packs are imported, restored and removed with no project open', async () => {
    for (const name of ['user_sample_import', 'user_sample_restore', 'user_sample_remove', 'user_sample_put_back', 'user_sample_purge_removed', 'user_sample_disable_factory', 'user_sample_enable_factory']) {
      const tool = legacyTool(name);
      registry.register(tool);
      await registry.execute(name, {}, { provenance: 'user' });
      expect(tool.handler).toHaveBeenCalledTimes(1);
    }
    for (const ch of ['user-samples:commit', 'user-samples:restore', 'user-samples:remove-pack', 'user-samples:put-back', 'user-samples:purge-removed', 'user-samples:disable-factory-pack', 'user-samples:enable-factory-pack']) {
      expect(coreIpcRefusal(ch)).toBeNull();
    }
    await expect(gateHostMethod('@signalsandsorcery/drum-generator', 'openSampleImportWizard')).resolves.toBe(false);
  });
});

