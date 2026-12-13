/**
 * Workflow gates — reusable prerequisite checks.
 *
 * Section 8 gate table in docs-ai-planning/ai-orchestration-design.md.
 * Factory-style API: each export returns a `Gate` function that the
 * WorkflowEngine calls before executing the step it's attached to.
 *
 * Factories close over per-call configuration (timeouts, which step's output
 * to read the resolved sceneId from, etc.) so the step definitions stay
 * declarative.
 *
 * The four "new probe" gates (tracksLoaded, engineReady, graphReady,
 * renderAvailable) rely on existing infrastructure discovered during the
 * design validation — no C++ engine work is required:
 *   - tracks_loaded → engineLoadCoordinator + legacy getTrackLoadingState()
 *   - engine_ready  → waitForEngineReady() (engine-load-guard.ts)
 *   - graph_ready   → transportPrepare() + transportIsGraphReady() (already in engine-client.ts)
 *   - render_available → render-cache-service.getRenderStatus()
 */

import type { GateResult, WorkflowContext } from '../services/workflow-engine';
import { engineLoadCoordinator, type EngineLoadType } from '../services/engine-load-coordinator';
import { projectBindingService } from '../../music-engine/services/project-binding-service';

export type Gate = (ctx: WorkflowContext) => Promise<GateResult>;

// -----------------------------------------------------------------------------
// Composition helper
// -----------------------------------------------------------------------------

/**
 * Run gates in order. First failure short-circuits (and its reason / autoResolve
 * propagate out). Useful for composing multiple gates onto a single step.
 */
export function allOf(...gates: Gate[]): Gate {
  return async (ctx: WorkflowContext): Promise<GateResult> => {
    for (const g of gates) {
      const r = await g(ctx);
      if (!r.ready) return r;
    }
    return { ready: true };
  };
}

// -----------------------------------------------------------------------------
// Domain gates
// -----------------------------------------------------------------------------

/** Fails if no project is currently bound. */
export function projectBound(): Gate {
  return async () => {
    const project = projectBindingService.getCurrentProject();
    if (!project) {
      return {
        ready: false,
        reason:
          'No project bound. Call create_project (sas run create_project -p name="My Set") to make and bind a fresh project, then retry.',
      };
    }
    return { ready: true };
  };
}

/**
 * Fails if neither the explicit sceneName input nor the bound project's
 * activeSceneId is available.
 */
export function activeSceneResolved(opts: { inputKey?: string } = {}): Gate {
  const key = opts.inputKey ?? 'sceneName';
  return async (ctx) => {
    const project = projectBindingService.getCurrentProject();
    if (!project) {
      return {
        ready: false,
        reason:
          'No project bound. Call create_project (sas run create_project -p name="My Set") to make and bind a fresh project, then retry.',
      };
    }
    const explicit = (ctx.inputs as Record<string, unknown>)[key];
    if (explicit && typeof explicit === 'string' && explicit.length > 0) return { ready: true };
    if (project.activeSceneId) return { ready: true };
    return {
      ready: false,
      reason: `No active scene. Call scene_create or scene_activate first, or pass ${key} explicitly.`,
    };
  };
}

/**
 * Fails if the scene resolved by an earlier step has no tracks.
 *
 * Expects the earlier step's StepResult.data to include `sceneId: string`.
 */
export function sceneHasTracks(opts: { sceneIdFromStep: string }): Gate {
  return async (ctx) => {
    const stepResult = ctx.stepOutputs.get(opts.sceneIdFromStep);
    const sceneId = stepResult?.data?.sceneId as string | undefined;
    if (!sceneId) {
      return {
        ready: false,
        reason: `sceneHasTracks: step '${opts.sceneIdFromStep}' did not produce a sceneId`,
      };
    }
    const { getSharedEngine } = await import('../../audio-engine/engine-client');
    const engine = await getSharedEngine();
    const info = await engine.getSceneInfo(sceneId);
    if (!info.ok) {
      return { ready: false, reason: info.error ?? 'could not query scene' };
    }
    const trackIds = info.data?.trackIds ?? [];
    if (trackIds.length === 0) {
      return {
        ready: false,
        reason:
          'Scene has no tracks. Add tracks with dsl_track_create, add_instrument, or compose_scene before playing.',
      };
    }
    return { ready: true };
  };
}

// -----------------------------------------------------------------------------
// Infrastructure gates (new probes, design §8)
// -----------------------------------------------------------------------------

const DEFAULT_TRACKS_LOADED_TIMEOUT_MS = 30_000;
const DEFAULT_ENGINE_READY_TIMEOUT_MS = 5_000;
const DEFAULT_GRAPH_READY_TIMEOUT_MS = 3_000;

/**
 * Wait for every in-flight track load to complete before playback.
 *
 * Queries `engineLoadCoordinator`. Legacy load sites (synth-track loader
 * in setup-handlers.ts) have their own internal guard and do not yet
 * register with the coordinator — a follow-up PR wires those in. For
 * production v1 that's acceptable: the synth-track loader blocks the
 * engine path internally; the `tracks_loaded` gate here protects the
 * composite workflows from loads registered via the coordinator (which
 * new services will use as they're added).
 *
 * autoResolve loops because waitAll() snapshots the in-flight set at call
 * time. If new loads start during the wait (scene activation re-triggers
 * synth loads, for example), a single waitAll() returns true while
 * inFlightCount() is still > 0 on the re-check. Looping until the count
 * reaches zero or the master timeout elapses is the difference between
 * "play" working immediately after switching scenes vs. failing with the
 * embarrassing "X track load(s) in flight" error the user has to retry
 * past.
 */
export function tracksLoaded(
  opts: { timeoutMs?: number; types?: readonly EngineLoadType[] } = {},
): Gate {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TRACKS_LOADED_TIMEOUT_MS;
  return async () => {
    if (engineLoadCoordinator.inFlightCount() === 0) return { ready: true };

    return {
      ready: false,
      reason: `${engineLoadCoordinator.inFlightCount()} track load(s) in flight`,
      // Inherently transient — loads complete, just not always within the
      // gate's timeout. The workflow engine attaches `retryable: true` to
      // the failure remediation so the agent retries once instead of
      // surfacing the embarrassing "X track load(s) in flight" to the user.
      retryable: true,
      autoResolve: async () => {
        const startedAt = Date.now();
        // Loop until inFlightCount is truly zero or we hit the master cap.
        // Each waitAll() snapshots the current set; the loop catches loads
        // that started after the previous snapshot.
        while (engineLoadCoordinator.inFlightCount() > 0) {
          const remaining = timeoutMs - (Date.now() - startedAt);
          if (remaining <= 0) break;
          await engineLoadCoordinator.waitAll({
            types: opts.types,
            timeoutMs: remaining,
          });
        }
      },
    };
  };
}

/**
 * Audio engine CPU is low enough for playback / mutation.
 * Uses the existing waitForEngineReady helper from engine-load-guard.
 */
export function engineReady(opts: { timeoutMs?: number } = {}): Gate {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_ENGINE_READY_TIMEOUT_MS;
  return async () => {
    const { checkEngineReadyForLoad, waitForEngineReady } = await import(
      '../services/engine-load-guard'
    );
    const check = checkEngineReadyForLoad();
    if (check.allowed) return { ready: true };
    return {
      ready: false,
      reason: check.reason ?? `engine not ready for load`,
      retryable: true,
      autoResolve: async () => {
        await waitForEngineReady(timeoutMs);
      },
    };
  };
}

/**
 * The legacy engine transport graph is prepared and ready to play.
 * Uses transportPrepare() + transportIsGraphReady() already bound in
 * engine-client.ts.
 */
export function graphReady(opts: { timeoutMs?: number } = {}): Gate {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_GRAPH_READY_TIMEOUT_MS;
  return async () => {
    const { getSharedEngine } = await import('../../audio-engine/engine-client');
    const engine = await getSharedEngine();
    const check = await engine.transportIsGraphReady();
    if (check.ok && check.data?.graphReady) return { ready: true };
    return {
      ready: false,
      reason: 'The transport graph is not yet prepared.',
      retryable: true,
      autoResolve: async () => {
        await engine.transportPrepare();
        // Poll until ready or timeout.
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const r = await engine.transportIsGraphReady();
          if (r.ok && r.data?.graphReady) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      },
    };
  };
}

/**
 * Gate: a fresh render exists for the scene resolved by an earlier step.
 *
 * If stale / missing / none and autoRender is true, calls sceneRenderOnly
 * to cover the gap. The gate then re-checks.
 */
export function renderAvailable(opts: {
  sceneIdFromStep: string;
  /** Read `loopBars` from a step output instead of using opts.bars/default. */
  barsFromStep?: string;
  bpm?: number;
  bars?: number;
  autoRender?: boolean;
}): Gate {
  const autoRender = opts.autoRender ?? false;
  return async (ctx) => {
    const stepResult = ctx.stepOutputs.get(opts.sceneIdFromStep);
    // S-346: the render cache is keyed by the DB scene id (as the UI's loads
    // key it); a step that resolved a selector carries it as dbSceneId beside
    // the engine id, which renders.source_id used to receive.
    const sceneId = (stepResult?.data?.dbSceneId ?? stepResult?.data?.sceneId) as string | undefined;
    if (!sceneId) {
      return {
        ready: false,
        reason: `renderAvailable: step '${opts.sceneIdFromStep}' did not produce a sceneId`,
      };
    }

    const project = projectBindingService.getCurrentProject();
    const bpm = opts.bpm ?? project?.tempo ?? 120;
    let bars = opts.bars ?? 8;
    if (opts.barsFromStep) {
      const barsStep = ctx.stepOutputs.get(opts.barsFromStep);
      const stepBars = barsStep?.data?.loopBars;
      if (typeof stepBars === 'number') bars = stepBars;
    }

    const { getRenderStatus } = await import('../services/render-cache-service');
    const status = await getRenderStatus({ sceneId, bpm, bars });

    if (status.status === 'fresh') return { ready: true };

    const reason = `Render is ${status.status} for scene '${sceneId}' (bpm=${bpm}, bars=${bars})`;
    if (!autoRender) {
      return { ready: false, reason };
    }

    return {
      ready: false,
      reason,
      autoResolve: async () => {
        // ensureSceneRenderCached does the render AND writes the cache row,
        // so the gate's post-autoResolve re-check finds the row instead of
        // returning 'none' again. Throwing on failure lets the workflow
        // engine surface the real engine error ("gate auto-resolve threw:
        // <engine message>") instead of the stale "Render is none" reason.
        const { ensureSceneRenderCached } = await import('../services/render-cache-service');
        const result = await ensureSceneRenderCached({ sceneId, bpm, bars });
        if (result.status !== 'fresh') {
          throw new Error(result.error ?? 'sceneRenderOnly failed');
        }
      },
    };
  };
}
