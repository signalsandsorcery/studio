/**
 * Unit tests for the gates.ts factory library.
 *
 * These exercise the GateResult-shape contract. Integration behavior (gates
 * actually blocking a workflow) is covered by the per-workflow tests.
 */

import type { WorkflowContext } from '../../services/workflow-engine';
import {
  allOf,
  projectBound,
  activeSceneResolved,
  sceneHasTracks,
  tracksLoaded,
  engineReady,
  graphReady,
  renderAvailable,
} from '../gates';
import { engineLoadCoordinator } from '../../services/engine-load-coordinator';

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: jest.fn(),
  },
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(),
}));

jest.mock('../../services/engine-load-guard', () => ({
  checkEngineReadyForLoad: jest.fn(),
  waitForEngineReady: jest.fn(),
}));

jest.mock('../../services/render-cache-service', () => ({
  getRenderStatus: jest.fn(),
  ensureSceneRenderCached: jest.fn(),
}));

import { projectBindingService } from '../../../music-engine/services/project-binding-service';
import { getSharedEngine } from '../../../audio-engine/engine-client';
import { checkEngineReadyForLoad, waitForEngineReady } from '../../services/engine-load-guard';
import { getRenderStatus, ensureSceneRenderCached } from '../../services/render-cache-service';

const mockedGetProject = projectBindingService.getCurrentProject as jest.MockedFunction<
  typeof projectBindingService.getCurrentProject
>;
const mockedGetEngine = getSharedEngine as jest.MockedFunction<typeof getSharedEngine>;
const mockedCheckReady = checkEngineReadyForLoad as jest.MockedFunction<typeof checkEngineReadyForLoad>;
const mockedWaitReady = waitForEngineReady as jest.MockedFunction<typeof waitForEngineReady>;
const mockedGetRender = getRenderStatus as jest.MockedFunction<typeof getRenderStatus>;
const mockedEnsureRender = ensureSceneRenderCached as jest.MockedFunction<typeof ensureSceneRenderCached>;

function makeCtx(overrides: Partial<WorkflowContext> = {}): WorkflowContext {
  return {
    inputs: {},
    stepOutputs: new Map(),
    ...overrides,
  };
}

describe('gates: projectBound', () => {
  afterEach(() => jest.clearAllMocks());

  it('ready when a project is bound', async () => {
    mockedGetProject.mockReturnValue({ id: 'p1' } as never);
    const gate = projectBound();
    await expect(gate(makeCtx())).resolves.toEqual({ ready: true });
  });

  it('not ready with suggestion text when no project', async () => {
    mockedGetProject.mockReturnValue(null);
    const gate = projectBound();
    const r = await gate(makeCtx());
    expect(r.ready).toBe(false);
    expect(r.reason).toMatch(/No project bound/);
  });
});

describe('gates: activeSceneResolved', () => {
  afterEach(() => jest.clearAllMocks());

  it('ready when explicit sceneName is given', async () => {
    mockedGetProject.mockReturnValue({ id: 'p1' } as never);
    const r = await activeSceneResolved()(makeCtx({ inputs: { sceneName: 'Verse' } }));
    expect(r.ready).toBe(true);
  });

  it('ready when project has activeSceneId', async () => {
    mockedGetProject.mockReturnValue({ id: 'p1', activeSceneId: 's1' } as never);
    const r = await activeSceneResolved()(makeCtx());
    expect(r.ready).toBe(true);
  });

  it('not ready when neither is set', async () => {
    mockedGetProject.mockReturnValue({ id: 'p1' } as never);
    const r = await activeSceneResolved()(makeCtx());
    expect(r.ready).toBe(false);
    expect(r.reason).toMatch(/No active scene/);
  });
});

describe('gates: sceneHasTracks', () => {
  afterEach(() => jest.clearAllMocks());

  it('ready when the resolved scene has tracks', async () => {
    const getSceneInfo = jest.fn().mockResolvedValue({
      ok: true,
      data: { trackIds: ['t1', 't2'] },
    });
    mockedGetEngine.mockResolvedValue({ getSceneInfo } as never);

    const stepOutputs = new Map();
    stepOutputs.set('resolve_scene', { success: true, data: { sceneId: 'abc' } });

    const r = await sceneHasTracks({ sceneIdFromStep: 'resolve_scene' })(
      makeCtx({ stepOutputs }),
    );
    expect(r.ready).toBe(true);
    expect(getSceneInfo).toHaveBeenCalledWith('abc');
  });

  it('not ready when step output missing sceneId', async () => {
    const r = await sceneHasTracks({ sceneIdFromStep: 'resolve_scene' })(makeCtx());
    expect(r.ready).toBe(false);
    expect(r.reason).toMatch(/did not produce a sceneId/);
  });

  it('not ready when trackIds is empty', async () => {
    mockedGetEngine.mockResolvedValue({
      getSceneInfo: jest.fn().mockResolvedValue({ ok: true, data: { trackIds: [] } }),
    } as never);

    const stepOutputs = new Map();
    stepOutputs.set('resolve_scene', { success: true, data: { sceneId: 'abc' } });

    const r = await sceneHasTracks({ sceneIdFromStep: 'resolve_scene' })(
      makeCtx({ stepOutputs }),
    );
    expect(r.ready).toBe(false);
    expect(r.reason).toMatch(/no tracks/i);
  });
});

describe('gates: tracksLoaded', () => {
  afterEach(() => {
    engineLoadCoordinator._resetForTests();
    jest.clearAllMocks();
  });

  it('ready when coordinator is empty', async () => {
    const r = await tracksLoaded()(makeCtx());
    expect(r.ready).toBe(true);
  });

  it('not ready but auto-resolvable when coordinator has pending', async () => {
    engineLoadCoordinator.beginLoad('synth');
    const r = await tracksLoaded({ timeoutMs: 50 })(makeCtx());
    expect(r.ready).toBe(false);
    expect(typeof r.autoResolve).toBe('function');
  });

  it('autoResolve waits for loads that start AFTER the initial snapshot', async () => {
    // Reproduces the "play right after switching scenes" failure: an initial
    // load is in flight when play_scene runs the gate; while the gate's
    // autoResolve waits, a new load registers (e.g. scene activation
    // re-triggers a synth load). Single-shot waitAll() returns true while
    // inFlightCount > 0, and the gate re-check fails. The looped autoResolve
    // must keep waiting until the count truly drops to zero.
    const initial = engineLoadCoordinator.beginLoad('synth');
    const r = await tracksLoaded({ timeoutMs: 1_000 })(makeCtx());
    expect(r.ready).toBe(false);
    expect(r.autoResolve).toBeDefined();

    // Schedule the work that mimics "new loads arriving during the wait":
    //   t=20ms  → finish initial load
    //   t=30ms  → new load registers
    //   t=60ms  → new load finishes
    let secondToken: { id: number } | null = null;
    setTimeout(() => engineLoadCoordinator.endLoad(initial), 20);
    setTimeout(() => {
      secondToken = engineLoadCoordinator.beginLoad('synth');
    }, 30);
    setTimeout(() => {
      if (secondToken) engineLoadCoordinator.endLoad(secondToken);
    }, 60);

    await r.autoResolve!();

    // Looping autoResolve must have caught both loads.
    expect(engineLoadCoordinator.inFlightCount()).toBe(0);
  });

  it('autoResolve stops looping when master timeout elapses', async () => {
    // A load that never finishes; autoResolve must give up at the timeout
    // instead of looping forever (re-check then surfaces the still-pending
    // count to the agent).
    engineLoadCoordinator.beginLoad('synth');
    const r = await tracksLoaded({ timeoutMs: 80 })(makeCtx());
    expect(r.ready).toBe(false);

    const startedAt = Date.now();
    await r.autoResolve!();
    const elapsed = Date.now() - startedAt;

    // Lower bound only: proves autoResolve actually waited for the timeout
    // (deterministic). No upper bound — a wall-clock ceiling here was flaky
    // under machine load; "gave up instead of looping forever" is already
    // proven by this promise resolving at all plus the pending count below.
    expect(elapsed).toBeGreaterThanOrEqual(60);
    expect(engineLoadCoordinator.inFlightCount()).toBeGreaterThan(0);
  });
});

describe('gates: engineReady', () => {
  afterEach(() => jest.clearAllMocks());

  it('ready when engine reports ready', async () => {
    mockedCheckReady.mockReturnValue({ allowed: true } as never);
    const r = await engineReady()(makeCtx());
    expect(r.ready).toBe(true);
  });

  it('not ready with autoResolve when engine is busy', async () => {
    mockedCheckReady.mockReturnValue({ allowed: false, reason: 'CPU high' } as never);
    mockedWaitReady.mockResolvedValue(true);
    const gate = engineReady({ timeoutMs: 1 });
    const r = await gate(makeCtx());
    expect(r.ready).toBe(false);
    expect(r.reason).toMatch(/CPU high/);
    await r.autoResolve?.();
    expect(mockedWaitReady).toHaveBeenCalled();
  });
});

describe('gates: graphReady', () => {
  afterEach(() => jest.clearAllMocks());

  it('ready when engine.transportIsGraphReady returns true', async () => {
    mockedGetEngine.mockResolvedValue({
      transportIsGraphReady: jest.fn().mockResolvedValue({ ok: true, data: { graphReady: true } }),
      transportPrepare: jest.fn(),
    } as never);
    const r = await graphReady()(makeCtx());
    expect(r.ready).toBe(true);
  });

  it('not ready with autoResolve when graph not ready', async () => {
    const prepare = jest.fn().mockResolvedValue({ ok: true, data: { graphReady: true } });
    const isReady = jest
      .fn()
      .mockResolvedValueOnce({ ok: true, data: { graphReady: false } })
      .mockResolvedValue({ ok: true, data: { graphReady: true } });
    mockedGetEngine.mockResolvedValue({ transportIsGraphReady: isReady, transportPrepare: prepare } as never);

    const gate = graphReady({ timeoutMs: 500 });
    const r = await gate(makeCtx());
    expect(r.ready).toBe(false);
    await r.autoResolve?.();
    expect(prepare).toHaveBeenCalled();
  });
});

describe('gates: renderAvailable', () => {
  afterEach(() => jest.clearAllMocks());

  it('ready when render status is fresh', async () => {
    mockedGetRender.mockResolvedValue({ status: 'fresh', path: '/tmp/x.wav' } as never);
    mockedGetProject.mockReturnValue({ tempo: 120 } as never);
    const stepOutputs = new Map();
    stepOutputs.set('resolve_scene', { success: true, data: { sceneId: 'abc' } });
    const r = await renderAvailable({ sceneIdFromStep: 'resolve_scene' })(
      makeCtx({ stepOutputs }),
    );
    expect(r.ready).toBe(true);
  });

  it('not ready without autoResolve when autoRender is false', async () => {
    mockedGetRender.mockResolvedValue({ status: 'stale' } as never);
    mockedGetProject.mockReturnValue({ tempo: 120 } as never);
    const stepOutputs = new Map();
    stepOutputs.set('resolve_scene', { success: true, data: { sceneId: 'abc' } });
    const r = await renderAvailable({ sceneIdFromStep: 'resolve_scene' })(
      makeCtx({ stepOutputs }),
    );
    expect(r.ready).toBe(false);
    expect(r.autoResolve).toBeUndefined();
  });

  it('S-346: keys the cache by the step\'s DB scene id when it carries one (never the engine id)', async () => {
    mockedGetRender.mockResolvedValue({ status: 'missing' } as never);
    mockedGetProject.mockReturnValue({ tempo: 100 } as never);
    mockedEnsureRender.mockResolvedValue({ status: 'fresh', path: '/tmp/x.wav', rendered: true });

    const stepOutputs = new Map();
    stepOutputs.set('resolve_scene', { success: true, data: { sceneId: '1061', dbSceneId: 'db-dope' } });
    const r = await renderAvailable({ sceneIdFromStep: 'resolve_scene', autoRender: true })(makeCtx({ stepOutputs }));
    expect(mockedGetRender).toHaveBeenCalledWith({ sceneId: 'db-dope', bpm: 100, bars: 8 });
    await r.autoResolve?.();
    expect(mockedEnsureRender).toHaveBeenCalledWith({ sceneId: 'db-dope', bpm: 100, bars: 8 });
  });

  it('supplies autoResolve that calls ensureSceneRenderCached when autoRender=true', async () => {
    // autoResolve must call the helper that BOTH renders AND writes the
    // cache row — calling engine.sceneRenderOnly directly would render
    // audio but leave the renders table empty, so the gate's re-check
    // would still return 'none' (the bug this test guards against).
    mockedGetRender.mockResolvedValue({ status: 'missing' } as never);
    mockedGetProject.mockReturnValue({ tempo: 100 } as never);
    mockedEnsureRender.mockResolvedValue({
      status: 'fresh',
      path: '/tmp/x.wav',
      rendered: true,
    });

    const stepOutputs = new Map();
    stepOutputs.set('resolve_scene', { success: true, data: { sceneId: 'abc' } });
    const r = await renderAvailable({
      sceneIdFromStep: 'resolve_scene',
      autoRender: true,
    })(makeCtx({ stepOutputs }));
    expect(r.ready).toBe(false);
    expect(typeof r.autoResolve).toBe('function');
    await r.autoResolve?.();
    expect(mockedEnsureRender).toHaveBeenCalledWith({ sceneId: 'abc', bpm: 100, bars: 8 });
  });

  it('throws the real engine error from autoResolve when ensureSceneRenderCached fails', async () => {
    // Surfaces the actual failure (e.g. "Surge XT crashed") instead of the
    // gate's stale "Render is none" reason. The workflow engine wraps the
    // throw into "gate auto-resolve threw: <message>" so the agent sees
    // the real cause instead of a misleading cache-miss message.
    mockedGetRender.mockResolvedValue({ status: 'none' } as never);
    mockedGetProject.mockReturnValue({ tempo: 100 } as never);
    mockedEnsureRender.mockResolvedValue({
      status: 'failed',
      rendered: false,
      error: 'Surge XT crashed mid-render',
    });

    const stepOutputs = new Map();
    stepOutputs.set('resolve_scene', { success: true, data: { sceneId: 'abc' } });
    const r = await renderAvailable({
      sceneIdFromStep: 'resolve_scene',
      autoRender: true,
    })(makeCtx({ stepOutputs }));
    await expect(r.autoResolve?.()).rejects.toThrow('Surge XT crashed mid-render');
  });

  it('reads bars from a named step output when barsFromStep is set', async () => {
    // Reproduces the original render_to_performance regression: the gate
    // had a hardcoded 8-bar default, so a 4-bar scene was looked up in
    // the cache as (sceneId, 120, 8) and missed forever even after the
    // autoResolve render. After the fix the gate reads loopBars from the
    // resolve_scene step's output so cache + render agree.
    mockedGetRender.mockResolvedValue({ status: 'fresh', path: '/tmp/x.wav' } as never);
    mockedGetProject.mockReturnValue({ tempo: 120 } as never);
    const stepOutputs = new Map();
    stepOutputs.set('resolve_scene', {
      success: true,
      data: { sceneId: 'abc', loopBars: 4 },
    });

    const r = await renderAvailable({
      sceneIdFromStep: 'resolve_scene',
      barsFromStep: 'resolve_scene',
    })(makeCtx({ stepOutputs }));

    expect(r.ready).toBe(true);
    expect(mockedGetRender).toHaveBeenCalledWith(
      expect.objectContaining({ sceneId: 'abc', bars: 4 }),
    );
  });
});

describe('gates: allOf', () => {
  afterEach(() => jest.clearAllMocks());

  it('short-circuits on the first not-ready gate', async () => {
    const g1: ReturnType<typeof projectBound> = async () => ({ ready: true });
    const g2: ReturnType<typeof projectBound> = async () => ({ ready: false, reason: 'nope' });
    const g3 = jest.fn(async () => ({ ready: true }));
    const r = await allOf(g1, g2, g3)(makeCtx());
    expect(r.ready).toBe(false);
    expect(r.reason).toBe('nope');
    expect(g3).not.toHaveBeenCalled();
  });

  it('returns ready when all gates pass', async () => {
    const r = await allOf(
      async () => ({ ready: true }),
      async () => ({ ready: true }),
    )(makeCtx());
    expect(r.ready).toBe(true);
  });
});
