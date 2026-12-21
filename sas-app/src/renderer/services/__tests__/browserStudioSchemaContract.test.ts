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
import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { importAudioBytes } from '../browserWavImport';

const FAKE_SHA256 = 'a'.repeat(64);

describe('Web Studio <-> sas-gateway /v1/studio/* schema contract', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: {
        subtle: {
          digest: jest.fn(async () => new Uint8Array(32).fill(0xaa).buffer),
        },
      },
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('browserElectronApiShim aligns projects/newProject/openProject/commit with studio.py', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../browserElectronApiShim.ts'), 'utf8');
    // CreateProjectBody requires { title }
    expect(src).toContain('body: JSON.stringify({ title: name })');
    expect(src).not.toContain('body: JSON.stringify({ name, ...(payload ?? {}) })');
    // CommitProjectBody requires { expected_generation, summary, project, scenes, mixer_graph }
    expect(src).toContain('expected_generation: expectedGeneration,');
    expect(src).toContain('mixer_graph: {');
    expect(src).not.toContain('body: JSON.stringify({ patch: { bpm } })');
    // Reads nested meta from _detail_dict
    expect(src).toContain('const meta = created?.meta;');
    expect(src).toContain('remote.projects.map(mapRemoteProjectMeta)');
    // Skips remote fetch/commit for local-only IDs
    expect(src).toContain('!isLocalOnlyProjectId(id)');
    expect(src).toContain('isLocalOnlyProjectId(pid)');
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
    localStorage.clear();
    localStorage.setItem('sas-auth_token', JSON.stringify('test-jwt-token'));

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

    const shimPath = path.resolve(__dirname, '../browserElectronApiShim.ts');
    const rawSource = fs
      .readFileSync(shimPath, 'utf8')
      .replace(/\bimport\.meta\b/g, '({ env: {} })');
    const { outputText } = ts.transpileModule(rawSource, {
      fileName: shimPath,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        esModuleInterop: true,
      },
    });
    const shimDir = path.dirname(shimPath);
    const jestRequire = (id: string): unknown =>
      id.startsWith('.') ? require(path.resolve(shimDir, id)) : require(id);
    const cjsModule = { exports: {} as Record<string, unknown> };
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    new Function('require', 'module', 'exports', outputText)(jestRequire, cjsModule, cjsModule.exports);

    const api = (window as unknown as {
      electronAPI: {
        binding: { newProject: (args: { name: string }) => Promise<{ success: boolean; projectId: string }> };
        pluginHost: { invoke: (pid: string, method: string, args: unknown[]) => Promise<unknown> };
        projectBinding: { saveTempo: (tempo: number) => Promise<{ success: boolean; generation?: number }> };
      };
    }).electronAPI;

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
