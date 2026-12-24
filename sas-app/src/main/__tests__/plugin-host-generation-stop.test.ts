/**
 * @jest-environment node
 *
 * What a panel or a job asks the AI service for can be stopped: by the panel, by an agent, and by itself when the track is
 * deleted. A server of our own stands for the service. It sees whether the request was really cut off, and whether another
 * one comes.
 */
import * as http from 'http';
import type { AddressInfo } from 'net';

type MockFn = jest.Mock<any, any[]>;
const handlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
jest.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (typeof handlers)[string]) => { handlers[name] = fn; }, on: () => undefined },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  app: { isPackaged: false, getPath: () => '/tmp', getVersion: () => '0' },
}), { virtual: true });
jest.mock('../auth/clerk-oauth', () => ({ getValidAuthToken: async () => 'token', refreshAccessToken: jest.fn() }));
const mockFailed = jest.fn();
jest.mock('../services/analytics', () => ({ ...jest.requireActual<object>('../services/analytics'), trackGatewayRequest: (ok: boolean) => { if (!ok) mockFailed(); } }));
const mockHost: Record<string, unknown> = {
  _setActiveSceneId: jest.fn(), _setProjectId: jest.fn(), getActiveSceneId: () => null, _assertSceneMeterSupported: async () => undefined,
};
jest.mock('../services/plugin-registry', () => ({ PluginRegistry: { getInstance: () => ({ get: () => ({ host: mockHost }), notifySceneChanged: async () => undefined }) } }));
jest.mock('../../audio-engine/engine-client', () => ({ getSharedEngine: () => new Promise(() => undefined), onSharedEngineEvent: () => () => undefined }));
// The fake core's changes go out over the app's own event bus, as in the app.
jest.mock('../services/core-document-runtime', () => {
  const real = jest.requireActual<typeof import('../services/core-document-runtime')>('../services/core-document-runtime');
  return { ...real, _resetCoreDocumentRuntimeForTests: () => real._resetCoreDocumentRuntimeForTests(null) };
});
jest.mock('../services/plugin-host-impl', () => ({ PluginHostImpl: jest.fn() }));

import { registerPluginHostHandlers } from '../ipc-plugin-host';
import { geminiChatCompletion } from '../services/gateway-client';
import { startAsyncJob } from '../services/async-job-helper';
import { JobManager } from '../services/job-manager';
import { ToolRegistry } from '../services/tool-registry';
import { listGenerations } from '../services/generations';
import { jobTools } from '../tools/job-tools';
import { PLUGIN_ERROR_IPC_KEY } from '../../shared/plugin-error-ipc';
import { installFakeCore, uninstallFakeCore } from '../services/__tests__/fixtures/core-s4-fake-core';
import { FakeHostCore } from '../services/__tests__/fixtures/core-s5-fake-host';
import { IDS } from '../services/__tests__/fixtures/core-s3-transcripts';
import type { ToolDefinition } from '../../shared/types/tool-registry.types';

let server: http.Server;
let asked = 0;
let cutOff = 0;
let answer: (response: http.ServerResponse) => void;
const realFetch = global.fetch;
const until = async (true_: () => boolean): Promise<void> => {
  for (const end = Date.now() + 3000; !true_();) {
    if (Date.now() > end) throw new Error('it never came');
    await new Promise((r) => setTimeout(r, 5));
  }
};
const soon = (): Promise<void> => new Promise((r) => setTimeout(r, 60));
const invoke = (method: string, args: unknown[]): Promise<unknown> => handlers['pluginHost:invoke']({}, 'sas-bass', method, args, IDS.verse);
const errorOf = (reply: unknown): { code: string; details?: Record<string, unknown> } => (reply as Record<string, never>)[PLUGIN_ERROR_IPC_KEY];
const tool = (name: string, params: Record<string, unknown>) => (jobTools.find((t) => t.name === name) as ToolDefinition).handler(params);
const request = { model: 'm', messages: [{ role: 'user' as const, content: 'a bassline' }] };

beforeAll(async () => {
  server = http.createServer((_, response) => {
    asked += 1;
    response.on('close', () => { if (!response.writableEnded) cutOff += 1; });
    answer(response);
  });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  const { port } = server.address() as AddressInfo;
  global.fetch = ((_: string, { dispatcher: _not, ...init }: RequestInit & { dispatcher?: unknown }) => realFetch(`http://127.0.0.1:${port}/`, init)) as typeof fetch;
});
afterAll(() => {
  global.fetch = realFetch;
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  [asked, cutOff] = [0, 0];
  mockFailed.mockClear();
  answer = () => undefined; // it thinks for a long time
  for (const how of ['log', 'warn', 'error'] as const) jest.spyOn(console, how).mockImplementation(() => undefined);
  mockHost.generateWithLLM = () => geminiChatCompletion(request);
  const registry = ToolRegistry.getInstance();
  registry.clear();
  registry.register({ name: 'dsl_track_delete', description: 'x', inputSchema: { type: 'object', properties: { trackId: { type: 'string' }, track: { type: 'string' } }, required: [] }, handler: jest.fn() as MockFn } as unknown as ToolDefinition);
  registerPluginHostHandlers(() => null);
  installFakeCore(new FakeHostCore());
});
afterEach(() => { uninstallFakeCore(); jest.restoreAllMocks(); });

const generate = (trackId: string = IDS.bass): Promise<unknown> => invoke('generateWithLLM', [{}, { generationId: 'g1', trackId }]);

it('cuts the request off when the panel stops, and no other try follows', async () => {
  const reply = generate();
  await until(() => asked === 1);
  expect(listGenerations()).toEqual([{ id: 'g1', pluginId: 'sas-bass', method: 'generateWithLLM', trackId: IDS.bass, startedAt: expect.any(String) }]);
  expect(await handlers['pluginHost:stopGeneration']({}, 'sas-drum', 'g1')).toBe(false); // another panel's
  expect(await handlers['pluginHost:stopGeneration']({}, 'sas-bass', 'g1')).toBe(true);
  expect(errorOf(await reply)).toMatchObject({ code: 'CANCELLED', details: { reason: 'STOPPED' } });
  await until(() => cutOff === 1);
  await soon();
  expect([asked, mockFailed.mock.calls.length, listGenerations()]).toEqual([1, 0, []]);
});

it('stops by itself when the track is deleted, and leaves another track\'s alone', async () => {
  const [bass, drums] = [generate(), invoke('generateWithLLM', [{}, { generationId: 'g2', trackId: IDS.drums }])];
  await until(() => asked === 2);
  await invoke('deleteTrack', [IDS.bass]);
  expect(errorOf(await bass)).toMatchObject({ code: 'CANCELLED', details: { reason: 'TRACK_DELETED', trackId: IDS.bass } });
  await until(() => cutOff === 1);
  expect(listGenerations().map(({ id }) => id)).toEqual(['g2']);
  // A write that was on its way hears what happened, not that the track is somebody else's.
  expect(errorOf(await invoke('writeMidiClip', [IDS.bass, { startTime: 0, endTime: 1, tempo: 120, notes: [] }]))).toMatchObject({ code: 'TRACK_NOT_FOUND', details: { trackId: IDS.bass } });
  uninstallFakeCore(); // the project is closed
  expect(errorOf(await drums)).toMatchObject({ code: 'CANCELLED' });
});

it('ends the wait before another try', async () => {
  answer = (response) => { response.statusCode = 503; response.end('UNAVAILABLE'); };
  const reply = generate();
  await until(() => asked === 1);
  await soon(); // it waits now, for two seconds
  const from = Date.now();
  expect(await tool('cancel_job', { trackId: IDS.bass })).toMatchObject({ success: true, changes: { cancelled: ['g1'] } });
  expect(errorOf(await reply)).toMatchObject({ code: 'CANCELLED' });
  expect(asked).toBe(1);
  expect(Date.now() - from).toBeLessThan(1000);
});

it('cuts off what a job asks for, and the job stays cancelled whatever its work answers', async () => {
  let ended = false;
  const { changes } = startAsyncJob({ toolName: 'x', metadata: {}, etaSeconds: { min: 1, max: 1 }, blockingDownstream: [] }, async () => {
    await geminiChatCompletion(request).catch(() => undefined);
    ended = true;
    return { ok: true, data: {} };
  });
  const jobId = (changes as { jobId: string }).jobId;
  await until(() => asked === 1);
  expect(await tool('cancel_job', { jobId })).toMatchObject({ success: true, changes: { cancelled: [jobId] } });
  await until(() => ended && cutOff === 1);
  await soon();
  expect(JobManager.getInstance().getJob(jobId)?.status).toBe('cancelled');
  expect(await tool('cancel_job', { jobId })).toMatchObject({ success: false, error: 'already_finished' });
  expect(await tool('cancel_job', { jobId: 'nobody' })).toMatchObject({ success: false, error: 'not_found' });
  expect(await tool('cancel_job', {})).toMatchObject({ success: false, error: 'invalid_input' });
});

it('without a stop the answer comes as before', async () => {
  answer = (response) => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ usage: {}, usage_info: {}, choices: ['notes'] })); };
  expect(await generate()).toMatchObject({ choices: ['notes'] });
});
