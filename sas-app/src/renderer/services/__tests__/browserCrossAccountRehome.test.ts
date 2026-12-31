/**
 * @jest-environment jsdom
 *
 * Regression guard for cross-account / stale cloud project UUIDs in browser storage:
 * 1. Renaming or saving a project whose UUID returns 403 Forbidden (owned by a previous Clerk
 *    session on the same browser) or 404 Not Found automatically re-homes the project under the
 *    currently signed-in account via POST /v1/studio/projects + POST .../commit, preserving all
 *    scenes and tracks and replacing the stale foreign UUID.
 * 2. Deleting a project whose UUID returns 403 Forbidden removes it cleanly from local storage.
 * 3. Opening a .sasplay file from disk marks the imported project `origin: 'local'` so renaming
 *    or saving it never issues PATCH/GET against another author's cloud UUID.
 */
import { loadBrowserShim } from './loadBrowserShim';
import { loadProjectState, saveProjectState } from '../browserProjectPersistence';
import { buildSasplayZip } from '../browserSasplayExport';

interface ShimApi {
  binding: {
    getState: () => Promise<{
      success: boolean;
      boundProject: { projectId: string; projectName: string; origin?: string } | null;
      projects: Array<{ id: string; name: string; origin?: string }>;
    }>;
    renameProject: (id: string, name: string) => Promise<{ success: boolean; projectId?: string; projectName?: string; error?: string }>;
    saveProject: () => Promise<{ success: boolean; projectId?: string; projectName?: string; filePath?: string }>;
    removeProject: (id: string) => Promise<{ success: boolean; error?: string }>;
    openProjectFile: () => Promise<{ success: boolean; projectId?: string; projectName?: string; error?: string }>;
  };
  pluginHost: {
    invoke: (pid: string, method: string, args: unknown[]) => Promise<unknown>;
  };
}

const FOREIGN_ID = '46e1a317-d9d3-4296-9fb9-f63c1f616547';
const REHOMED_ID = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d';

const reply = (status: number, body: unknown): Response =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

function seedForeignActiveProject(): void {
  localStorage.setItem('sas-auth_token', JSON.stringify('current-user-jwt'));
  localStorage.setItem(
    'sas-browser-projects',
    JSON.stringify([
      {
        id: FOREIGN_ID,
        name: 'Untitled Studio Project',
        kind: 'core',
        origin: 'cloud',
        updatedAt: '2026-12-25T22:47:37Z',
      },
    ]),
  );
  localStorage.setItem('sas-browser-active-project', FOREIGN_ID);
  saveProjectState(
    {
      projectId: FOREIGN_ID,
      bpm: 128,
      beatsPerBar: 4,
      activeSceneId: 'scene-1',
      scenes: {
        'scene-1': {
          id: 'scene-1',
          name: 'Intro Scene',
          genre: 'Synthwave',
          contractPrompt: 'Neon synthwave pulse',
          key: { tonic: 'A', mode: 'minor' },
          chords: ['A:min', 'F:maj', 'C:maj', 'G:maj'],
          bars: 8,
          timeSignature: '4/4',
          updatedAt: '2026-12-25T22:47:37Z',
        },
      },
      updatedAt: '2026-12-25T22:47:37Z',
    },
    localStorage,
  );
}

describe('cross-account 403 project recovery in browserElectronApiShim', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('renameProject re-homes a 403 foreign cloud UUID into the signed-in account and preserves scenes + tracks', async () => {
    const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ method, url, body });

      if (url === `/v1/studio/projects/${FOREIGN_ID}`) {
        return reply(403, { detail: 'Forbidden.' });
      }
      if (url === '/v1/studio/projects' && method === 'POST') {
        return reply(201, {
          meta: {
            id: REHOMED_ID,
            title: body?.title ?? 'westjet-publish-1',
            current_generation: 1,
            updated_at: '2026-12-30T23:55:00Z',
          },
        });
      }
      if (url === `/v1/studio/projects/${REHOMED_ID}/commit` && method === 'POST') {
        return reply(200, { generation: 2 });
      }
      return reply(404, {});
    }) as typeof fetch;

    const api = loadBrowserShim<ShimApi>(seedForeignActiveProject);
    await api.pluginHost.invoke('@signalsandsorcery/drum-generator', 'createTrack', [
      { name: 'Driving Kick', role: 'kick' },
    ]);

    const renamed = await api.binding.renameProject(FOREIGN_ID, 'westjet-publish-1');
    expect(renamed).toEqual({
      success: true,
      projectId: REHOMED_ID,
      projectName: 'westjet-publish-1',
    });

    // Stale foreign UUID was replaced by the newly owned cloud project
    const bindingState = await api.binding.getState();
    expect(bindingState.boundProject).toMatchObject({
      projectId: REHOMED_ID,
      projectName: 'westjet-publish-1',
      origin: 'cloud',
    });
    expect(bindingState.projects.map((p) => p.id)).toEqual([REHOMED_ID]);

    // Original scene & track data carried over intact
    const migratedState = loadProjectState(REHOMED_ID, localStorage);
    expect(migratedState.bpm).toBe(128);
    expect(migratedState.scenes['scene-1']).toMatchObject({
      name: 'Intro Scene',
      genre: 'Synthwave',
      bars: 8,
    });

    const commitCall = calls.find((c) => c.url === `/v1/studio/projects/${REHOMED_ID}/commit`);
    expect(commitCall).toBeDefined();
    const mixer = commitCall?.body?.mixer_graph as { plugin_snapshot?: { tracks: Array<{ name: string }> } };
    expect(mixer?.plugin_snapshot?.tracks).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'Driving Kick' })]),
    );
  });

  it('saveProject re-homes a 403 foreign cloud UUID into the signed-in account', async () => {
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === `/v1/studio/projects/${FOREIGN_ID}`) {
        return reply(403, { detail: 'Forbidden.' });
      }
      if (url === '/v1/studio/projects' && method === 'POST') {
        return reply(201, {
          meta: {
            id: REHOMED_ID,
            title: 'Untitled Studio Project',
            current_generation: 1,
            updated_at: '2026-12-30T23:56:00Z',
          },
        });
      }
      if (url === `/v1/studio/projects/${REHOMED_ID}/commit` && method === 'POST') {
        return reply(200, { generation: 2 });
      }
      return reply(404, {});
    }) as typeof fetch;

    const api = loadBrowserShim<ShimApi>(seedForeignActiveProject);
    const saved = await api.binding.saveProject();
    expect(saved).toMatchObject({
      success: true,
      projectId: REHOMED_ID,
      filePath: 'Cloud',
    });
    const bindingState = await api.binding.getState();
    expect(bindingState.boundProject?.projectId).toBe(REHOMED_ID);
  });

  it('removeProject removes a 403 foreign cloud UUID from local storage instead of failing', async () => {
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === `/v1/studio/projects/${FOREIGN_ID}` && method === 'DELETE') {
        return reply(403, { detail: 'Forbidden.' });
      }
      return reply(404, {});
    }) as typeof fetch;

    const api = loadBrowserShim<ShimApi>(seedForeignActiveProject);
    const removed = await api.binding.removeProject(FOREIGN_ID);
    expect(removed.success).toBe(true);
    const bindingState = await api.binding.getState();
    expect(bindingState.projects.some((p) => p.id === FOREIGN_ID)).toBe(false);
  });

  it('openProjectFile marks imported .sasplay projects as origin=local so rename does not PATCH foreign UUIDs', async () => {
    const calls: string[] = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push(`${method} ${url}`);
      return reply(403, { detail: 'Forbidden.' });
    }) as typeof fetch;

    const zip = buildSasplayZip({
      projectId: 'imported-uuid-from-friend',
      projectName: 'Friend Song',
      bpm: 120,
      beatsPerBar: 4,
      tracks: [],
    });

    const origCreateElement = document.createElement.bind(document);
    jest.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
      const el = origCreateElement(tagName);
      if (tagName.toLowerCase() === 'input') {
        const input = el as HTMLInputElement;
        input.click = () => {
          const file = new File([zip.bytes as BlobPart], 'Friend.sasplay', { type: 'application/octet-stream' });
          Object.defineProperty(file, 'arrayBuffer', { value: async () => zip.bytes.buffer.slice(zip.bytes.byteOffset, zip.bytes.byteOffset + zip.bytes.byteLength) });
          Object.defineProperty(input, 'files', { value: [file], configurable: true });
          input.dispatchEvent(new Event('change'));
        };
      }
      return el;
    }) as typeof document.createElement);

    try {
      const api = loadBrowserShim<ShimApi>(() => {
        localStorage.setItem('sas-auth_token', JSON.stringify('current-user-jwt'));
      });
      const opened = await api.binding.openProjectFile();
      expect(opened).toMatchObject({ success: true, projectId: 'imported-uuid-from-friend' });

      calls.length = 0;
      const renamed = await api.binding.renameProject('imported-uuid-from-friend', 'My Local Remix');
      expect(renamed).toEqual({
        success: true,
        projectId: 'imported-uuid-from-friend',
        projectName: 'My Local Remix',
      });
      expect(calls.filter((c) => c.includes('/v1/studio/projects'))).toEqual([]);
    } finally {
      jest.restoreAllMocks();
    }
  });
});
