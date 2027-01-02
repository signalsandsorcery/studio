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
    getState: () => Promise<{ success: boolean; boundProject: { projectId: string; projectName: string; origin?: string; formatVersion?: number } | null }>;
    newProject: (args: { name: string }) => Promise<ProjectReply>;
    openProject: (id: string) => Promise<ProjectReply>;
    saveProject: () => Promise<ProjectReply & { filePath?: string }>;
    saveProjectAs: (id?: string) => Promise<ProjectReply & { filePath?: string }>;
    renameProject: (id: string, name: string) => Promise<ProjectReply>;
    removeProject: (id: string) => Promise<{ success: boolean; error?: string }>;
    listProjects: () => Promise<{ success: boolean; projects: Array<{ id: string; name: string; kind: string; origin?: string; formatVersion?: number; updatedAt: string }> }>;
  };
  pluginHost: { invoke: (pid: string, method: string, args: unknown[]) => Promise<unknown> };
  projectBinding: {
    getCurrentProject: () => Promise<{ success: boolean; project: { id: string; tempo: number } }>;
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

    // The list maps each remote meta to the app's project record with origin + formatVersion.
    expect(await api.binding.listProjects()).toEqual({
      success: true,
      firstVisit: false,
      projects: [{ id: 'remote-proj-2', name: 'Schema Audit', kind: 'core', origin: 'cloud', formatVersion: 1, updatedAt: '2026-12-21T00:00:00Z', fileExists: true }],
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
    expect(body.project).toEqual({ title: 'Commit Audit', bpm: 132, formatVersion: 1, origin: 'web' });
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
      // A commit replaces the whole song: without its tracks the account would lose them.
      plugin_snapshot: { kv: {}, tracks: [expect.objectContaining({ name: 'Audit Kick' })] },
    });
  });

  it('supports cloud Save As (no ZIP), PATCH rename, DELETE cloud-first, and cross-device generation hydration', async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    let nextDeleteStatus = 200;
    const origPrompt = window.prompt;
    window.prompt = () => 'Cloud Copy';
    try {
      global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url, method, body });

        if (url === '/v1/studio/projects' && method === 'POST') {
          const title = (body as { title?: string })?.title ?? 'Untitled';
          const id = title === 'Cloud Copy' ? 'cloud-copy-2' : 'cloud-orig-1';
          return reply(201, { meta: { id, title, current_generation: 1, updated_at: '2026-12-25T00:00:00Z' } });
        }
        if (url === '/v1/studio/projects/cloud-copy-2/commit' && method === 'POST') {
          return reply(200, { generation: 2 });
        }
        if (url === '/v1/studio/projects/cloud-copy-2' && method === 'PATCH') {
          return reply(200, { meta: { id: 'cloud-copy-2', title: (body as { title: string }).title, current_generation: 2 } });
        }
        if (url === '/v1/studio/projects/cloud-copy-2' && method === 'DELETE') {
          return reply(nextDeleteStatus, nextDeleteStatus === 200 ? { deleted: true, id: 'cloud-copy-2' } : { detail: 'err' });
        }
        if (url === '/v1/studio/projects/cloud-orig-1' && method === 'GET') {
          return reply(200, {
            meta: { id: 'cloud-orig-1', title: 'Updated Elsewhere', current_generation: 5, updated_at: '2026-12-25T01:00:00Z' },
            project: { title: 'Updated Elsewhere', bpm: 148, formatVersion: 1, origin: 'web' },
            scenes: { active_scene_id: 'scene-remote', scenes: { 'scene-remote': { id: 'scene-remote', name: 'Remote Scene', bars: 4, timeSignature: '4/4', color: '#10B981', chords: ['C:maj'] } } },
            mixer_graph: { master: { eq_cutoff_hz: 20000, delay_mix: 0, gain: 1 }, tracks: [] },
          });
        }
        return reply(404, {});
      }) as typeof fetch;

      const api = loadBrowserShim<ShimApi>(signedIn);
      const orig = await api.binding.newProject({ name: 'Original' });
      expect(orig.projectId).toBe('cloud-orig-1');
      expect((await api.binding.getState()).boundProject).toMatchObject({ origin: 'cloud', formatVersion: 1 });

      // Cloud Save As creates new cloud project & commits immediately without .sasplay download
      const copy = await api.binding.saveProjectAs('cloud-orig-1');
      expect(copy).toMatchObject({ success: true, projectId: 'cloud-copy-2', projectName: 'Cloud Copy', filePath: 'Cloud' });
      expect(calls.some((c) => c.url === '/v1/studio/projects/cloud-copy-2/commit' && c.method === 'POST')).toBe(true);

      // Rename calls PATCH /v1/studio/projects/{id}
      const renamed = await api.binding.renameProject('cloud-copy-2', 'Renamed Cloud');
      expect(renamed).toEqual({ success: true, projectId: 'cloud-copy-2', projectName: 'Renamed Cloud' });
      expect(calls.some((c) => c.url === '/v1/studio/projects/cloud-copy-2' && c.method === 'PATCH')).toBe(true);

      // Re-opening cloud-orig-1 while cloud-copy-2 is active when server gen (5) > local (1) hydrates remote state
      const reopened = await api.binding.openProject('cloud-orig-1');
      expect(reopened.success).toBe(true);
      expect((await api.projectBinding.getCurrentProject()).project.tempo).toBe(148);

      // Failed DELETE refuses to silently remove locally
      nextDeleteStatus = 500;
      const failedDel = await api.binding.removeProject('cloud-copy-2');
      expect(failedDel.success).toBe(false);

      // Successful DELETE removes cloud + local
      nextDeleteStatus = 200;
      const okDel = await api.binding.removeProject('cloud-copy-2');
      expect(okDel.success).toBe(true);
    } finally {
      window.prompt = origPrompt;
    }
  });
});
