/**
 * @jest-environment jsdom
 *
 * Verifies Web Studio saveProject() commits full state (including plugin_snapshot)
 * to /v1/studio/projects/{id}/commit when signed in, and openProject(id) hydrates
 * scenes, bpm, and tracks on a fresh browser that has no local state for that project.
 */
import { loadBrowserShim } from './loadBrowserShim';
import { loadProjectState } from '../browserProjectPersistence';

interface ShimApi {
  binding: {
    newProject: (args: { name: string }) => Promise<{ success: boolean; projectId?: string; projectName?: string }>;
    openProject: (id: string) => Promise<{ success: boolean; projectId?: string; projectName?: string }>;
    saveProject: () => Promise<{ success: boolean; projectId?: string }>;
  };
  pluginHost: {
    invoke: (pid: string, method: string, args: unknown[]) => Promise<unknown>;
  };
}

const signedIn = (): void => localStorage.setItem('sas-auth_token', JSON.stringify('test-jwt-token'));
const reply = (status: number, body: unknown): Response =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

describe('Web Studio remote project save & open hydration', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('saveProject() commits scenes, bpm, and plugin_snapshot to /v1/studio/projects/{id}/commit', async () => {
    const commits: Array<Record<string, unknown>> = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === '/v1/studio/projects' && method === 'POST') {
        return reply(201, {
          meta: {
            id: 'cloud-proj-1',
            title: 'Cloud Song',
            current_generation: 1,
            updated_at: '2026-12-25T00:00:00Z',
          },
        });
      }
      if (url === '/v1/studio/projects/cloud-proj-1/commit' && method === 'POST') {
        commits.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return reply(200, { generation: 2 });
      }
      return reply(404, {});
    }) as typeof fetch;

    const api = loadBrowserShim<ShimApi>(signedIn);
    const created = await api.binding.newProject({ name: 'Cloud Song' });
    expect(created.success).toBe(true);
    expect(created.projectId).toBe('cloud-proj-1');

    await api.pluginHost.invoke('@signalsandsorcery/drum-generator', 'createTrack', [
      { name: 'Kick 1', role: 'kick' },
    ]);

    const saved = await api.binding.saveProject();
    expect(saved.success).toBe(true);
    expect(commits).toHaveLength(1);

    const body = commits[0];
    expect(body.expected_generation).toBe(1);
    expect(body.summary).toBe('Save project');
    expect(body.scenes).toMatchObject({
      active_scene_id: expect.any(String),
      scenes: expect.any(Object),
    });
    const mixer = body.mixer_graph as { plugin_snapshot?: { tracks: Array<{ name: string }> } };
    expect(mixer.plugin_snapshot?.tracks.some((t) => t.name === 'Kick 1')).toBe(true);
  });

  it('openProject(id) hydrates scenes, bpm, and plugin tracks on a fresh browser', async () => {
    const remoteDetail = {
      meta: {
        id: 'cloud-proj-2',
        title: 'From Desktop Browser',
        current_generation: 5,
        updated_at: '2026-12-25T12:00:00Z',
      },
      project: { title: 'From Desktop Browser', bpm: 128 },
      scenes: {
        active_scene_id: 'scene-remote-1',
        scenes: {
          'scene-remote-1': {
            id: 'scene-remote-1',
            name: 'Hook',
            bars: 4,
            timeSignature: '4/4',
            key: { tonic: 'A', mode: 'minor' },
            chords: ['A:min', 'F:maj', 'C:maj', 'G:maj'],
          },
        },
      },
      mixer_graph: {
        master: { eq_cutoff_hz: 20000, delay_mix: 0, gain: 1 },
        tracks: [],
        plugin_snapshot: {
          tracks: [
            {
              id: 'trk-remote-1',
              dbId: 'trk-remote-1',
              altGroupId: null,
              altGroupOrder: null,
              pluginId: '@signalsandsorcery/drum-generator',
              sceneId: 'scene-remote-1',
              name: 'Drums 1',
              role: 'kick',
              contentType: 'midi',
              volume: 0.75,
              pan: 0,
              muted: false,
              soloed: false,
              createdAt: '2026-12-25T12:00:00Z',
              updatedAt: '2026-12-25T12:00:00Z',
            },
          ],
          kv: {},
        },
      },
    };

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === '/v1/studio/projects/cloud-proj-2' && method === 'GET') {
        return reply(200, remoteDetail);
      }
      return reply(404, {});
    }) as typeof fetch;

    const api = loadBrowserShim<ShimApi>(signedIn);
    const opened = await api.binding.openProject('cloud-proj-2');
    expect(opened).toMatchObject({
      success: true,
      projectId: 'cloud-proj-2',
      projectName: 'From Desktop Browser',
    });

    const state = loadProjectState('cloud-proj-2');
    expect(state.bpm).toBe(128);
    expect(state.activeSceneId).toBe('scene-remote-1');
    expect(state.scenes['scene-remote-1']?.name).toBe('Hook');

    const tracks = await api.pluginHost.invoke('@signalsandsorcery/drum-generator', 'getSceneTracks', []);
    expect(Array.isArray(tracks)).toBe(true);
    expect((tracks as Array<{ name: string }>).map((t) => t.name)).toEqual(['Drums 1']);
  });
});
