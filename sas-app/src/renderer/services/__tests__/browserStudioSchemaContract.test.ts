/**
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
});
