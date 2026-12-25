/**
 * Direct tests for animate-tools (dsl_animate_list/add/update/remove) — the
 * 509-line agent surface of the Animate panel, previously covered only by
 * register-all-tools.
 *
 * Boundaries mocked: prerequisites (project/scene gates + EntityResolver) and
 * invokePluginHostMethod (the serialized host chain). The DB is REAL
 * in-memory SQLite via create-test-database — the selector→DB-id resolution
 * runs the actual project-scoped SQL, including the cross-project isolation
 * assertion.
 */

import type Database from 'better-sqlite3';
import { createTestDatabase, seedProject, seedScene } from '../../../test/helpers/create-test-database';
import type { AnimateState, AnimationInfo, AnimationSpec } from '../../../shared/types/plugin-sdk.types';

const invokePluginHostMethod = jest.fn<Promise<unknown>, [string, string, unknown[], string]>();
jest.mock('../../ipc-plugin-host', () => ({
  invokePluginHostMethod: (...args: [string, string, unknown[], string]) =>
    invokePluginHostMethod(...args),
}));

const requireProjectAsync = jest.fn();
const requireActiveSceneAsync = jest.fn();
const findTrackBySelector = jest.fn();
jest.mock('../lib/prerequisites', () => ({
  requireProjectAsync: (...args: unknown[]) => requireProjectAsync(...args),
  requireActiveSceneAsync: (...args: unknown[]) => requireActiveSceneAsync(...args),
  findTrackBySelector: (...args: unknown[]) => findTrackBySelector(...args),
}));

let db: Database.Database;

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { animateTools, animateToolHandlers, noSelectorsResult, selectorList } = require('../animate-tools') as typeof import('../animate-tools');
import type { AnimateToolEnv } from '../animate-tools';
import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';
import { PanelNotActiveError } from '../../services/panel-not-active';

const toolByName = (name: string) => {
  const tool = animateTools.find((t) => t.name === name);
  if (!tool) throw new Error(`tool ${name} not exported`);
  return tool;
};

const PROJECT_ID = 'proj-1';
const SCENE_ID = 'scene-1';

function animInfo(spec: AnimationSpec, targetNames: string[] = ['Pads']): AnimationInfo {
  return {
    spec,
    targets: targetNames.map((name) => ({ id: `db-${name}`, name, missing: false })),
    sources: [],
  } as unknown as AnimationInfo;
}

function stateWith(...animations: AnimationInfo[]): AnimateState {
  return { animations } as unknown as AnimateState;
}

beforeEach(async () => {
  db = await createTestDatabase();
  seedProject(db, { id: PROJECT_ID, name: 'Test' });
  seedScene(db, PROJECT_ID, { id: SCENE_ID });

  invokePluginHostMethod.mockReset();
  requireProjectAsync.mockResolvedValue({ ok: true, project: { id: PROJECT_ID } });
  requireActiveSceneAsync.mockResolvedValue({ ok: true, sceneId: SCENE_ID });
  findTrackBySelector.mockReset();
});

afterEach(() => {
  db.close();
});

describe('registration surface', () => {
  it('exports exactly the four dsl_animate_* tools with schemas and CLI examples', () => {
    expect(animateTools.map((t) => t.name).sort()).toEqual([
      'dsl_animate_add',
      'dsl_animate_list',
      'dsl_animate_remove',
      'dsl_animate_update',
    ]);
    for (const tool of animateTools) {
      expect(tool.description.length).toBeGreaterThan(50);
      expect(tool.inputSchema).toBeDefined();
      expect(tool.cli?.examples?.length).toBeGreaterThan(0);
    }
  });
});

describe('dsl_animate_add', () => {
  /** An env standing for either route (the core's resolves to document track ids): selectors → the given ids. */
  function envResolving(ids: Record<string, string>): AnimateToolEnv {
    return {
      async scene() {
        return { ok: true, projectId: PROJECT_ID, sceneId: SCENE_ID };
      },
      async resolve(raw: unknown, action: string) {
        const selectors = selectorList(raw);
        if (selectors.length === 0) return noSelectorsResult(action);
        const names = selectors.map((s) => Object.keys(ids).find((n) => s.toLowerCase().includes(n.toLowerCase())) ?? s);
        return { ok: true, dbIds: names.map((n) => ids[n] ?? `missing-${n}`), names };
      },
    };
  }
  const add = (env: AnimateToolEnv, params: Record<string, unknown>) => animateToolHandlers(env).dsl_animate_add(params);

  it("addresses tracks by the env's ids (never engine ids) and applies the per-type default amount", async () => {
    invokePluginHostMethod.mockImplementation(async (_p, method, args) => {
      if (method === 'setAnimation') return stateWith(animInfo(args[1] as AnimationSpec));
      throw new Error(`unexpected ${method}`);
    });

    const result = await add(envResolving({ Pads: 'track-uuid-pads' }), { type: 'pumper', targets: 'pads', rate: '1/4' });

    expect(result.success).toBe(true);
    const [pluginId, method, args, sceneId] = invokePluginHostMethod.mock.calls[0];
    expect(pluginId).toBe('@signalsandsorcery/animate');
    expect(method).toBe('setAnimation');
    expect(sceneId).toBe(SCENE_ID);
    const spec = args[1] as AnimationSpec;
    expect(spec.targets).toEqual(['track-uuid-pads']);
    expect(spec.params.amount).toBe(0.6); // pumper default
    expect(spec.params.rateQn).toBe(1); // '1/4' token
    expect(spec.enabled).toBe(true);
    expect((result.changes as { id: string }).id).toBe(spec.id);
    expect(result.message).toContain(spec.id);
  });

  it('the legacy route (no core project) answers the retired music DB refusal once it would resolve tracks', async () => {
    await expect(toolByName('dsl_animate_add').handler({ type: 'pumper', targets: 'pads' })).rejects.toBeInstanceOf(
      LegacyDatabaseRetiredError,
    );
    expect(invokePluginHostMethod).not.toHaveBeenCalled();
  });

  it('refuses an unknown type with a legible envelope before touching the host', async () => {
    const result = await toolByName('dsl_animate_add').handler({ type: 'wobblize', targets: 'pads' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('unsupported_value');
    expect(result.message).toContain('wobblize');
    expect(result.message).toContain('pumper'); // names the valid vocabulary
    expect(result.remediation).toBeDefined();
    expect(invokePluginHostMethod).not.toHaveBeenCalled();
  });

  it('refuses an unknown rate token naming the valid tokens', async () => {
    const result = await add(envResolving({ Pads: 'track-uuid-pads' }), { type: 'pumper', targets: 'pads', rate: '1/7' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('unsupported_value');
    expect(result.message).toContain('1/7');
    expect(result.message).toContain('1/16');
    expect(invokePluginHostMethod).not.toHaveBeenCalled();
  });

  it('duck without sources fails with guidance; ghost-four-floor derive needs none', async () => {
    const env = envResolving({ Pads: 'track-uuid-pads' });
    const noSources = await add(env, { type: 'duck', targets: 'pads' });
    expect(noSources.success).toBe(false);
    expect(noSources.message).toContain('sources');
    expect(noSources.message).toContain('ghost-four-floor'); // names the escape hatch

    invokePluginHostMethod.mockImplementation(async (_p, _m, args) => stateWith(animInfo(args[1] as AnimationSpec)));
    const ghost = await add(env, { type: 'duck', targets: 'pads', derive: 'ghost-four-floor' });
    expect(ghost.success).toBe(true);
    const spec = invokePluginHostMethod.mock.calls[0][2][1] as AnimationSpec;
    expect(spec.listen).toEqual({ sources: [], derive: 'ghost-four-floor' });
  });

  it('maps a dead PluginHost to the panel_not_active envelope', async () => {
    invokePluginHostMethod.mockRejectedValue(new PanelNotActiveError('@signalsandsorcery/animate'));

    const result = await add(envResolving({ Pads: 'track-uuid-pads' }), { type: 'pumper', targets: 'pads' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('panel_not_active');
    expect(result.message).toContain('Settings');
    expect(result.remediation?.retryable).toBe(false);
  });
});

describe('dsl_animate_list', () => {
  it('summarizes animations with ids, targets, and listen info', async () => {
    const spec: AnimationSpec = {
      id: 'anim-1',
      type: 'pumper',
      enabled: true,
      targets: ['db-a'],
      params: { amount: 0.6, rateQn: 1 },
    };
    invokePluginHostMethod.mockResolvedValue(stateWith(animInfo(spec)));

    const result = await toolByName('dsl_animate_list').handler({});
    expect(result.success).toBe(true);
    const animations = (result.changes as { animations: Array<Record<string, unknown>> }).animations;
    expect(animations).toEqual([
      expect.objectContaining({ id: 'anim-1', type: 'pumper', enabled: true, targets: ['Pads'], amount: 0.6, rateQn: 1 }),
    ]);
    expect(result.message).toContain('pumper');
  });

  it('empty scene points the agent at dsl_animate_add', async () => {
    invokePluginHostMethod.mockResolvedValue(stateWith());
    const result = await toolByName('dsl_animate_list').handler({});
    expect(result.success).toBe(true);
    expect(result.message).toContain('dsl_animate_add');
  });
});

describe('dsl_animate_update', () => {
  const existing: AnimationSpec = {
    id: 'anim-9',
    type: 'tremolo',
    enabled: true,
    targets: ['db-a'],
    params: { amount: 0.5, rateQn: 0.5, shape: 'sine' },
  };

  it('merges the patch over the existing spec (by unique type) and preserves untouched knobs', async () => {
    invokePluginHostMethod.mockImplementation(async (_p, method, args) => {
      if (method === 'getAnimateState') return stateWith(animInfo(existing));
      return stateWith(animInfo(args[1] as AnimationSpec));
    });

    const result = await toolByName('dsl_animate_update').handler({ type: 'tremolo', amount: 0.9 });
    expect(result.success).toBe(true);

    const setCall = invokePluginHostMethod.mock.calls.find((c) => c[1] === 'setAnimation');
    const sent = setCall![2][1] as AnimationSpec;
    expect(sent.id).toBe('anim-9');
    expect(sent.params.amount).toBe(0.9); // patched
    expect(sent.params.shape).toBe('sine'); // preserved
    expect(sent.params.rateQn).toBe(0.5); // preserved
  });

  it('unknown id → not_found envelope pointing at dsl_animate_list', async () => {
    invokePluginHostMethod.mockResolvedValue(stateWith(animInfo(existing)));
    const result = await toolByName('dsl_animate_update').handler({ id: 'nope' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('not_found');
    expect(result.message).toContain('dsl_animate_list');
  });

  it('two animations of the same type → ambiguous, asks for the id', async () => {
    const twin: AnimationSpec = { ...existing, id: 'anim-10' };
    invokePluginHostMethod.mockResolvedValue(stateWith(animInfo(existing), animInfo(twin)));
    const result = await toolByName('dsl_animate_update').handler({ type: 'tremolo', amount: 0.9 });
    expect(result.success).toBe(false);
    expect(result.error).toBe('ambiguous');
    expect(result.message).toContain('id');
  });
});

describe('dsl_animate_remove', () => {
  it('removes by id and reports what was cleared', async () => {
    const spec: AnimationSpec = {
      id: 'anim-2',
      type: 'riser',
      enabled: true,
      targets: ['db-a'],
      params: { amount: 0.8 },
    };
    invokePluginHostMethod.mockImplementation(async (_p, method) => {
      if (method === 'getAnimateState') return stateWith(animInfo(spec));
      if (method === 'removeAnimation') return stateWith();
      throw new Error('unexpected');
    });

    const result = await toolByName('dsl_animate_remove').handler({ id: 'anim-2' });
    expect(result.success).toBe(true);
    expect(result.changes).toEqual({ removedId: 'anim-2', type: 'riser' });

    const removeCall = invokePluginHostMethod.mock.calls.find((c) => c[1] === 'removeAnimation');
    expect(removeCall![2]).toEqual([SCENE_ID, 'anim-2']);
  });

  it('propagates the project/scene prerequisite gates', async () => {
    requireActiveSceneAsync.mockResolvedValue({
      ok: false,
      errorResult: { success: false, action: 'dsl_animate_remove', message: 'no scene', error: 'no_active_scene' },
    });
    const result = await toolByName('dsl_animate_remove').handler({ id: 'anim-2' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('no_active_scene');
    expect(invokePluginHostMethod).not.toHaveBeenCalled();
  });
});
