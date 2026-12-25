/**
 * @jest-environment jsdom
 *
 * Contract test verifying Web Studio /v1/studio/* payloads match
 * sas-gateway/app/routes/studio.py Pydantic schemas:
 * - POST /v1/studio/projects -> { title } -> { meta: { id, title, current_generation, updated_at }, ... }
 * - GET  /v1/studio/projects -> { projects: [{ id, title, current_generation, updated_at }] }
 * - POST /v1/studio/projects/{id}/commit -> { expected_generation >= 1, summary, project, scenes, mixer_graph }
 * - POST /v1/studio/projects/{id}/blobs/presign-put -> { sha256, ext, kind, byte_size, content_type }
 * - PUT  /v1/studio/projects/{id}/blobs/{sha256}/peaks -> { peaks }
 */
import { randomUUID } from 'node:crypto';
import { importAudioBytes } from '../browserWavImport';
import { loadBrowserShim } from './loadBrowserShim';

interface ProjectReply { success: boolean; projectId?: string; projectName?: string; error?: string }
interface ShimApi {
  binding: {
    newProject: (args: { name: string }) => Promise<ProjectReply>;
    listProjects: () => Promise<{ success: boolean; projects: Array<{ id: string; name: string; kind: string; updatedAt: string }> }>;
  };
  pluginHost: { invoke: (pid: string, method: string, args: unknown[]) => Promise<unknown> };
  projectBinding: {
    saveTempo: (tempo: number) => Promise<{ success: boolean; bpm?: number; generation?: number; localOnly?: boolean }>;
  };
}

const signedIn = (): void => localStorage.setItem('sas-auth_token', JSON.stringify('test-jwt-token'));
const reply = (status: number, body: unknown): Response =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

const FAKE_SHA256 = 'a'.repeat(64);

describe('Web Studio <-> sas-gateway /v1/studio/* schema contract', () => {
  const originalFetch = global.fetch;
  const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');

  beforeEach(() => {
    // Only the digest is fixed. The rest of `crypto` stays real: a project write draws its revision id from
    // crypto.randomUUID, and without it the shim refuses the write.
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: {
        randomUUID,
        subtle: {
          digest: jest.fn(async () => new Uint8Array(32).fill(0xaa).buffer),
        },
      },
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalCrypto) Object.defineProperty(globalThis, 'crypto', originalCrypto);
    else delete (globalThis as { crypto?: unknown }).crypto;
  });

  it('the real shim creates and lists cloud projects in the gateway shapes, and keeps a local-only project off the gateway', async () => {
    const meta = { id: 'remote-proj-2', title: 'Schema Audit', current_generation: 1, updated_at: '2026-12-21T00:00:00Z' };
    const calls: Array<{ url: string; method: string; body: unknown; authorization: unknown }> = [];
    let createFails = false;
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (!url.startsWith('/v1/studio/projects')) return reply(404, {});
      calls.push({
        url,
        method,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        authorization: (init?.headers as Record<string, string> | undefined)?.Authorization,
      });
      if (url === '/v1/studio/projects' && method === 'POST') return createFails ? reply(500, {}) : reply(201, { meta });
      if (url === '/v1/studio/projects' && method === 'GET') return reply(200, { projects: [meta] });
      return reply(404, {});
    }) as typeof fetch;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const api = loadBrowserShim<ShimApi>(signedIn);

    // CreateProjectBody is { title } and nothing else, sent as the signed-in user. The reply's nested meta names
    // the project.
    const created = await api.binding.newProject({ name: 'Schema Audit' });
    expect(calls).toEqual([
      { url: '/v1/studio/projects', method: 'POST', body: { title: 'Schema Audit' }, authorization: 'Bearer test-jwt-token' },
    ]);
    expect(created).toEqual(expect.objectContaining({ success: true, projectId: 'remote-proj-2', projectName: 'Schema Audit' }));

    // The list maps each remote meta to the app's project record.
    expect(await api.binding.listProjects()).toEqual({
      success: true,
      firstVisit: false,
      projects: [{ id: 'remote-proj-2', name: 'Schema Audit', kind: 'core', updatedAt: '2026-12-21T00:00:00Z' }],
    });

    // When the gateway cannot create the project, it is made on this device, and its edits never go to the gateway.
    createFails = true;
    const local = await api.binding.newProject({ name: 'Offline Audit' });
    expect(local.success).toBe(true);
    expect(local.projectId).toMatch(/^browser-/);
    calls.length = 0;
    expect(await api.projectBinding.saveTempo(96)).toEqual({ success: true, localOnly: true, bpm: 96 });
    expect(calls).toEqual([]);
    warn.mockRestore();
  });

  it('importAudioBytes sends PresignBlobPutBody and uploads peaks by sha256', async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ url, method, body: init?.body });

      if (url.endsWith('/blobs/presign-put')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            sha256: FAKE_SHA256,
            key: `u/1/studio/p1/blobs/${FAKE_SHA256}.wav`,
            upload_url: 'https://storage.example/upload',
            deduplicated: false,
          }),
        } as Response;
      }
      return { ok: true, status: 200, json: async () => ({ sha256: FAKE_SHA256, peaks_count: 32 }) } as Response;
    }) as typeof fetch;

    const bytes = new Uint8Array([128, 200, 64, 192]);
    const res = await importAudioBytes('kick.wav', bytes, {
      projectId: 'p1',
      gatewayBase: 'https://api.example',
      authHeader: { Authorization: 'Bearer test' },
      kind: 'stem',
    });

    expect(res.uploaded).toBe(true);
    expect(res.storage).toBe('remote');

    const presignCall = calls.find((c) => c.url.endsWith('/blobs/presign-put'));
    expect(JSON.parse(String(presignCall?.body))).toEqual({
      sha256: FAKE_SHA256,
      ext: 'wav',
      kind: 'stem',
      byte_size: 4,
      content_type: 'audio/wav',
    });
    expect(calls.some((c) => c.url === 'https://storage.example/upload' && c.method === 'PUT')).toBe(true);
    expect(
      calls.some((c) => c.url === `https://api.example/v1/studio/projects/p1/blobs/${FAKE_SHA256}/peaks` && c.method === 'PUT'),
    ).toBe(true);
  });

  it('importAudioBytes skips PUT when backend returns deduplicated: true', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ url, method });

      if (url.endsWith('/blobs/presign-put')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            sha256: FAKE_SHA256,
            key: `u/1/studio/p1/blobs/${FAKE_SHA256}.wav`,
            upload_url: '',
            deduplicated: true,
          }),
        } as Response;
      }
      return { ok: true, status: 200, json: async () => ({ sha256: FAKE_SHA256, peaks_count: 32 }) } as Response;
    }) as typeof fetch;

    const bytes = new Uint8Array([128, 200, 64, 192]);
    const res = await importAudioBytes('kick.wav', bytes, {
      projectId: 'p1',
      gatewayBase: 'https://api.example',
      authHeader: { Authorization: 'Bearer test' },
    });

    expect(res.uploaded).toBe(true);
    expect(calls.filter((c) => c.method === 'PUT').length).toBe(1);
    expect(calls.some((c) => c.url.endsWith(`/blobs/${FAKE_SHA256}/peaks`))).toBe(true);
  });

  it('saveTempo() sends CommitProjectBody with expected_generation, project, scenes, and mixer_graph', async () => {
    const commitPayloads: Array<Record<string, unknown>> = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === '/v1/studio/projects' && method === 'POST') {
        return {
          ok: true,
          status: 201,
          json: async () => ({
            meta: {
              id: 'remote-proj-1',
              title: 'Commit Audit',
              current_generation: 3,
              updated_at: '2026-12-21T00:00:00Z',
            },
          }),
        } as Response;
      }
      if (url === '/v1/studio/projects/remote-proj-1/commit' && method === 'POST') {
        const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
        commitPayloads.push(parsed);
        return {
          ok: true,
          status: 200,
          json: async () => ({ generation: 4 }),
        } as Response;
      }
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }) as typeof fetch;

    const api = loadBrowserShim<ShimApi>(signedIn);

    const created = await api.binding.newProject({ name: 'Commit Audit' });
    expect(created.success).toBe(true);
    expect(created.projectId).toBe('remote-proj-1');

    await api.pluginHost.invoke('@signalsandsorcery/drum-generator', 'createTrack', [
      { name: 'Audit Kick', role: 'kick' },
    ]);

    const tempoRes = await api.projectBinding.saveTempo(132);
    expect(tempoRes).toEqual({ success: true, bpm: 132, generation: 4 });

    expect(commitPayloads).toHaveLength(1);
    const body = commitPayloads[0];
    expect(Object.keys(body).sort()).toEqual([
      'expected_generation',
      'mixer_graph',
      'project',
      'scenes',
      'summary',
    ]);
    expect(body.expected_generation).toBe(3);
    expect(body.project).toEqual({ title: 'Commit Audit', bpm: 132 });
    expect(typeof body.summary).toBe('string');
    expect((body.summary as string).length).toBeGreaterThan(0);
    expect((body.summary as string).length).toBeLessThanOrEqual(500);
    expect(body.scenes).toMatchObject({
      active_scene_id: expect.any(String),
      scenes: expect.any(Object),
    });
    // Documented current stub: buildRemoteCommitBody hardcodes mixer_graph.tracks: [] and static master
    expect(body.mixer_graph).toEqual({
      master: { eq_cutoff_hz: 20000, delay_mix: 0, gain: 1 },
      tracks: [],
    });
  });
});
