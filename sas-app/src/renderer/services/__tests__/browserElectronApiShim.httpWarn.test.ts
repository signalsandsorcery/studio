import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

interface ShimApi {
  binding: {
    listProjects: () => Promise<{ success: boolean; projects: Array<{ id: string; name: string }> }>;
    newProject: (payload?: Record<string, unknown>) => Promise<{
      success: boolean;
      projectId?: string;
      projectName?: string;
    }>;
  };
}

function mountRealShim(token: string): ShimApi {
  localStorage.clear();
  localStorage.setItem('sas-auth_token', JSON.stringify(token));
  const win = window as unknown as Record<string, unknown>;
  delete win.electronAPI;
  delete win.__SAS_PHASE3__;
  delete win.__SAS_CLERK_GET_TOKEN__;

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
  const cjsExports: Record<string, unknown> = {};
  const cjsModule = { exports: cjsExports };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function('require', 'module', 'exports', outputText)(
    jestRequire,
    cjsModule,
    cjsExports,
  );

  return win.electronAPI as ShimApi;
}

describe('browserElectronApiShim /v1/studio/* HTTP diagnostic warnings', () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    jest.restoreAllMocks();
  });

  it('emits structured console.warn("[studio-shim]", ...) on HTTP 422 while preserving local fallback', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    globalThis.fetch = jest.fn(async () =>
      ({
        ok: false,
        status: 422,
        json: async () => ({ error: 'Unprocessable Entity' }),
      }) as unknown as Response,
    );

    const api = mountRealShim('tok-test-123');
    const created = await api.binding.newProject({ name: 'Fallback Song' });
    expect(created.success).toBe(true);
    expect(created.projectId).toMatch(/^browser-/);
    expect(created.projectName).toBe('Fallback Song');

    expect(warnSpy).toHaveBeenCalledWith(
      '[studio-shim]',
      expect.objectContaining({ path: '/v1/studio/projects', method: 'POST', status: 422 }),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      '[studio-shim] newProject failed, using local fallback',
      expect.objectContaining({ error: expect.stringContaining('422') }),
    );

    const listed = await api.binding.listProjects();
    expect(listed.success).toBe(true);
    expect(listed.projects.some((p) => p.id === created.projectId)).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(
      '[studio-shim]',
      expect.objectContaining({ path: '/v1/studio/projects', method: 'GET', status: 422 }),
    );
  });
});
