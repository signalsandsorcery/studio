/**
 * S-639 B4 (D-499 headless parity): `anchor_mix` (anchor-mix-tools.ts) on a project of the engine core. The legacy
 * recipe (anchor-mix-service.ts) and reply, from the document instead of the music DB:
 *   - the census: the active scene's tracks (id, name, role, owner, fader), the kick candidates as the legacy picks them;
 *   - the measurement: the core's `scene.renderOnly {trackIds: [anchor], neutralizeVolume, no RMS, no limit}` under the
 *     render lock, its `peakDb` (up to four kick candidates, the loudest effective one anchors);
 *   - the anchor's panel-bus fader (the document's bus level) folded in; Animate fades (the Animate panel's `animate`
 *     scene data) leave their tracks alone; the headroom clamp is global (anchor-mix-math.ts, shared);
 *   - the apply: ONE batch of `mix.setLevel` (one undo step, all or nothing; the legacy moved track by track and
 *     could leave some behind), in the call's plan group. No DB write (D-488): the document holds the faders.
 * Transition scenes are refused, as the legacy refuses them.
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { AnchorMixPlan } from '../../../shared/types/anchor-mix.types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { dbToSlider } from '../../../shared/utils/volume-conversion';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { coreScenes, type CoreDocument, type CoreScene } from '../../services/core-document';
import { submitCoreIntents } from '../../services/core-write-context';
import { findTrackBySelector } from '../lib/prerequisites';

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;

/** The render the measurement needs (the shared engine's `sceneRenderOnly`, which the core serves). */
export interface CoreAnchorMixEngine {
  sceneRenderOnly(
    sceneId: string,
    options: Record<string, unknown>
  ): Promise<{ ok: boolean; error?: string; errorCode?: string; data?: { success?: boolean; peakDb?: number; errorMessage?: string; error?: string } }>;
}

interface Seams {
  engine(): Promise<CoreAnchorMixEngine>;
  sampleRate(): Promise<number>;
  withRenderLock<T>(fn: () => Promise<T>): Promise<T>;
}

const RENDER_TIMEOUT_MS = 10 * 60 * 1000;

const realSeams: Seams = {
  async engine() {
    const { getSharedEngine } = await import('../../../audio-engine/engine-client');
    return (await getSharedEngine()) as unknown as CoreAnchorMixEngine;
  },
  async sampleRate() {
    const { getEngineSampleRate } = await import('../../services/engine-sample-rate');
    return getEngineSampleRate();
  },
  async withRenderLock<T>(fn: () => Promise<T>): Promise<T> {
    const { getTransitionRenderLock } = await import('../../services/transition-render-lock');
    return getTransitionRenderLock().withLock(() => fn(), { kind: 'anchor-mix', silent: true, timeoutMs: RENDER_TIMEOUT_MS });
  },
};

let seams: Seams = realSeams;

/** Tests: the render, the sample rate and the lock. */
export function _setCoreAnchorMixSeamsForTests(s: Partial<Seams> | null): void {
  seams = s ? { ...realSeams, ...s } : realSeams;
}

function activeScene(doc: CoreDocument): CoreScene | null {
  const active = doc.session.decks['loop-a'].activeSceneId;
  const all = coreScenes(doc.project);
  return all.find((s) => s.scene.id === active)?.scene ?? all[0]?.scene ?? null;
}

/** The legacy fader-neutral, bit-honest measurement (anchor-mix-service.ts measureRawPeakDb), on the core. */
async function measure(scene: CoreScene, trackId: string, bpm: number, sampleRate: number): Promise<number> {
  const { AnchorMixError } = await import('../../services/anchor-mix-service');
  const e = await seams.engine();
  const r = await e.sceneRenderOnly(scene.id, {
    sampleRate,
    loopBars: scene.lengthBars,
    bpm,
    restorePluginState: true,
    initDelayMs: 500,
    pumpMessageLoop: true,
    messageLoopMs: 300,
    trackIds: [trackId],
    neutralizeVolume: true,
    neutralizePan: false,
    normaliseByRMS: false,
    peakLimitEnabled: false,
    endAllowanceSeconds: 0,
    ...(scene.meter.num !== 4 || scene.meter.den !== 4 ? { timeSigNumerator: scene.meter.num, timeSigDenominator: scene.meter.den } : {}),
  });
  if (!r.ok || r.data?.success === false) {
    throw new AnchorMixError('render_failed', `Anchor measurement render failed: ${r.error || r.data?.errorMessage || r.data?.error || 'render failed'}`, { engineTrackId: trackId });
  }
  const peak = r.data?.peakDb;
  if (typeof peak !== 'number' || !Number.isFinite(peak)) {
    throw new AnchorMixError('render_failed', 'The engine did not report a peak level for the anchor render.', { engineTrackId: trackId });
  }
  return peak;
}

/** Animate's fade targets in the scene (the legacy readAnimatedFadeTargets, from the panel's scene data). */
async function animatedFadeTargets(sceneId: string): Promise<Set<string>> {
  const claimed = new Set<string>();
  const { corePanelDataPort } = await import('../../services/core-panel-data-port');
  const port = corePanelDataPort();
  if (!port) return claimed;
  try {
    const blob = (await port.get({ pluginId: '@signalsandsorcery/animate', actor: 'app', projectRef: '' }, { kind: 'scene', sceneId }, 'animate')) as {
      animations?: Array<{ type?: string; enabled?: boolean; targets?: string[] }>;
    } | null;
    for (const a of blob?.animations ?? []) {
      if (a?.enabled === false || (a?.type !== 'fade-in' && a?.type !== 'fade-out')) continue;
      for (const t of a.targets ?? []) claimed.add(t);
    }
  } catch {
    /* unreadable: claim nothing, as the legacy */
  }
  return claimed;
}

async function planOnCore(doc: CoreDocument, scene: CoreScene, targetPeakDb: number, anchorTrackId: string | undefined): Promise<AnchorMixPlan> {
  const svc = await import('../../services/anchor-mix-service');
  const { AnchorMixError, kickCandidates, buildMoves, clampDeltaToHeadroom, isFaderOff, trackFaderDb, MAX_ANCHOR_CANDIDATE_RENDERS, SILENT_PEAK_DB } = svc;
  const rows: import('../../services/anchor-mix-service').AnchorMixTrackRow[] = scene.tracks.map((t) => ({
    id: t.id,
    display_name: t.name,
    engine_track_id: t.id,
    role: t.role,
    plugin_id: typeof t.meta['app.owner'] === 'string' ? (t.meta['app.owner'] as string) : null,
    volume: dbToSlider(t.levelDb),
    kind: (t.audioClips.length > 0 ? 'sample' : 'synth') as 'synth' | 'sample' | 'audio',
  }));
  if (rows.length === 0) throw new AnchorMixError('no_tracks', 'This scene has no tracks to anchor', { sceneId: scene.id });
  const busDbOf = (trackId: string): number => {
    const t = scene.tracks.find((x) => x.id === trackId);
    const bus = t?.busId ? scene.buses.find((b) => b.id === t.busId) : undefined;
    return bus ? bus.levelDb : 0;
  };
  const bpm = doc.project.tempo > 0 ? doc.project.tempo : 120;
  const sampleRate = await seams.sampleRate();
  const warnings: string[] = [];
  const candidates = kickCandidates(rows);
  let anchor = anchorTrackId ? rows.find((r) => r.id === anchorTrackId) : undefined;
  let raw: number;
  if (anchorTrackId) {
    if (!anchor) throw new AnchorMixError('anchor_not_found', `The anchor track is not in this scene (id ${anchorTrackId})`, { sceneId: scene.id, anchorTrackDbId: anchorTrackId });
    raw = await seams.withRenderLock(() => measure(scene, anchor!.id, bpm, sampleRate));
  } else if (candidates.length === 0) {
    throw new AnchorMixError('anchor_not_found', 'No kick track in this scene to anchor to — name a track to use as the anchor instead.', { sceneId: scene.id, availableTracks: rows.map((r) => r.display_name) });
  } else if (candidates.length === 1) {
    anchor = candidates[0];
    raw = await seams.withRenderLock(() => measure(scene, anchor!.id, bpm, sampleRate));
  } else {
    const considered = candidates.slice(0, MAX_ANCHOR_CANDIDATE_RENDERS);
    if (candidates.length > considered.length) {
      warnings.push(`${candidates.length} kick tracks found — measured the first ${considered.length} and anchored to the loudest. Name a track explicitly to override.`);
    }
    const measured = await seams.withRenderLock(async () => {
      const out: Array<{ row: (typeof rows)[number]; raw: number; effective: number }> = [];
      for (const row of considered) {
        const p = await measure(scene, row.id, bpm, sampleRate);
        out.push({ row, raw: p, effective: p + trackFaderDb(row.volume) + busDbOf(row.id) });
      }
      return out;
    });
    const loudest = measured.reduce((best, m) => (m.effective > best.effective ? m : best));
    anchor = loudest.row;
    raw = loudest.raw;
  }
  const a = anchor!;
  if (raw <= SILENT_PEAK_DB) {
    throw new AnchorMixError('anchor_silent', `'${a.display_name}' renders silent (peak ${raw.toFixed(1)} dBFS), so there is no level to anchor to. Pick a track that makes sound.`, { sceneId: scene.id, anchorTrackDbId: a.id, rawPeakDb: raw });
  }
  const faderDb = trackFaderDb(a.volume);
  const busDb = busDbOf(a.id);
  const effectivePeakDb = raw + faderDb + busDb;
  const requestedDeltaDb = targetPeakDb - effectivePeakDb;
  if (busDb !== 0) {
    warnings.push(`'${a.display_name}' runs through a panel bus at ${busDb > 0 ? '+' : ''}${busDb.toFixed(1)} dB, which is folded into the measurement. Anchor Mix does not move bus faders.`);
  }
  const animated = await animatedFadeTargets(scene.id);
  const movable = rows.filter((r) => !isFaderOff(r.volume) && !animated.has(r.id));
  const { deltaDb, clamped } = clampDeltaToHeadroom(requestedDeltaDb, movable.map((r) => trackFaderDb(r.volume)));
  const { tracks, skipped } = buildMoves(rows, deltaDb, animated);
  const animatedSkips = skipped.filter((s) => s.reason === 'animated-fade');
  if (animatedSkips.length > 0) {
    warnings.push(`${animatedSkips.length} track${animatedSkips.length === 1 ? '' : 's'} left alone — an Animate fade owns that fader: ${animatedSkips.map((s) => s.name).join(', ')}.`);
  }
  return {
    sceneId: scene.id,
    anchor: { trackDbId: a.id, engineTrackId: a.id, name: a.display_name, role: a.role, rawPeakDb: raw, faderDb, busDb, effectivePeakDb },
    targetPeakDb,
    requestedDeltaDb,
    deltaDb,
    clamped: clamped ? { ...clamped, achievedAnchorPeakDb: effectivePeakDb + deltaDb } : null,
    tracks,
    skipped,
    warnings,
    candidates: candidates.map((c) => ({ trackDbId: c.id, name: c.display_name, role: c.role })),
  };
}

/** One run of the core body: the tool's reply, the plan it measured (when it got that far), the moved tracks. */
interface CoreAnchorMixRun {
  result: OperationResult;
  plan?: AnchorMixPlan;
  moved?: Array<{ engineTrackId: string; name: string; volume: number }>;
}

/**
 * The core body, shared by the tool (below) and the IPC doors (J17: `anchorMix:plan` / `anchorMix:apply` on a core
 * project, coreAnchorMixIpc). `anchorTrackId` is a document track id (the modal's pick); `track` a selector (the tool's).
 */
async function runCoreAnchorMix(params: Record<string, unknown>, anchorTrackIdIn?: string): Promise<CoreAnchorMixRun> {
  return anchorMixBody(params, anchorTrackIdIn);
}

const anchorMix: Handler = async (params) => (await runCoreAnchorMix(params)).result;

async function anchorMixBody(params: Record<string, unknown>, anchorTrackIdIn?: string): Promise<CoreAnchorMixRun> {
  const action = 'anchor_mix';
  const { TARGET_MIN_DB, TARGET_MAX_DB, anchorMixErrorResult, anchorMixPlanChanges, anchorMixSummary } = await import('../anchor-mix-tools');
  const targetPeakDb = Number(params.targetPeakDb);
  if (!Number.isFinite(targetPeakDb) || targetPeakDb < TARGET_MIN_DB || targetPeakDb > TARGET_MAX_DB) {
    return { result: {
      success: false,
      action,
      message: 'Invalid target peak',
      error: `targetPeakDb must be a number in [${TARGET_MIN_DB}, ${TARGET_MAX_DB}] dBFS — got ${String(params.targetPeakDb)}`,
      suggestion: 'Use a normal gain-staging target, e.g. targetPeakDb=-8.',
    } };
  }
  const doc = activeCoreDocument()?.doc;
  if (!doc) return { result: { success: false, action, message: 'The project document is not loaded yet.', error: 'not_loaded' } };
  const scene = activeScene(doc);
  const { AnchorMixError } = await import('../../services/anchor-mix-service');
  if (!scene) return { result: anchorMixErrorResult(action, new AnchorMixError('no_scene', 'No active scene')) };
  if (scene.kind.type === 'transition') {
    return { result: anchorMixErrorResult(action, new AnchorMixError('transition_unsupported', 'Anchor Mix does not run on a transition scene (its levels are automation, not faders)', { sceneId: scene.id })) };
  }
  let anchorTrackId: string | undefined = anchorTrackIdIn;
  if (anchorTrackId === undefined && typeof params.track === 'string' && params.track.trim() !== '') {
    const t = await findTrackBySelector(params.track, action);
    if (!t.ok) return { result: t.errorResult };
    anchorTrackId = t.trackId;
  }
  const dryRun = params.dryRun === true;
  let plan: AnchorMixPlan;
  try {
    plan = await planOnCore(doc, scene, targetPeakDb, anchorTrackId);
  } catch (err: unknown) {
    return { result: anchorMixErrorResult(action, err) };
  }
  if (dryRun || plan.tracks.length === 0) {
    return { plan, moved: [], result: {
      success: true,
      action,
      message: anchorMixSummary({ plan, applied: dryRun ? undefined : { sceneId: plan.sceneId, deltaDb: plan.deltaDb, succeeded: [], failed: [], skipped: plan.skipped } } as never, dryRun),
      changes: { ...anchorMixPlanChanges(plan), dryRun, ...(dryRun ? {} : { moved: [], failed: [] }) },
      events: [],
      ...(dryRun
        ? {
            nextSteps: [
              {
                description: `Apply the move to the scene`,
                cli: `sas run anchor_mix -p targetPeakDb=${plan.targetPeakDb} -p track=${JSON.stringify(plan.anchor.name)}`,
                mcp: { tool: 'anchor_mix', args: { targetPeakDb: plan.targetPeakDb, track: plan.anchor.name } },
                priority: 'primary' as const,
              },
            ],
          }
        : {}),
    } };
  }
  const w = await submitCoreIntents(plan.tracks.map((m) => ({ command: 'mix.setLevel', params: { strip: m.engineTrackId, levelDb: m.toDb } })));
  if (!w.ok) {
    return { plan, result: {
      success: false,
      action,
      message: 'Anchor Mix could not move any track',
      error: w.error ?? w.errorCode ?? 'the new engine refused the faders',
      changes: { ...anchorMixPlanChanges(plan), failed: plan.tracks.map((m) => ({ track: m.name, error: w.error ?? w.errorCode ?? 'refused' })) },
      suggestion: 'Nothing moved (one step, all or nothing). Retry, or move tracks individually with dsl_track_volume.',
    } };
  }
  const succeeded = plan.tracks.map((m) => ({ trackDbId: m.trackDbId, engineTrackId: m.engineTrackId, name: m.name, volume: m.toSlider }));
  return { plan, moved: succeeded, result: {
    success: true,
    action,
    message: anchorMixSummary({ plan, applied: { sceneId: plan.sceneId, deltaDb: plan.deltaDb, succeeded, failed: [], skipped: plan.skipped } }, false),
    changes: { ...anchorMixPlanChanges(plan), dryRun: false, moved: succeeded.map((s) => s.name), failed: [] },
    events: succeeded.map((s) => makeDomainEvent('track:volume-changed', { trackId: s.engineTrackId, volume: s.volume })),
  } };
}

/** The S-639 B4 anchor_mix core handler (spread into CORE_TOOL_HANDLERS). */
export const CORE_ANCHOR_MIX_TOOL_HANDLERS: Readonly<Record<string, Handler>> = {
  anchor_mix: anchorMix,
};

/** The reply of `anchorMix:plan` / `anchorMix:apply` (AnchorMixPlanResponse / AnchorMixApplyResponse's fields). */
export interface CoreAnchorMixIpcReply {
  success: boolean;
  plan?: AnchorMixPlan;
  moved?: string[];
  failed?: string[];
  error?: string;
}

/**
 * J17 (S-871, D-499): the Anchor Mix modal's measure (`dryRun`) and apply on a core project: the tool's core body, the
 * modal's own anchor pick (a document track id), the legacy IPC reply. The apply's `track:volume-changed` events are
 * the caller's to emit (the IPC handler emits them with the user's provenance, as the legacy handler does).
 */
export async function coreAnchorMixIpc(
  params: { targetPeakDb: number; anchorTrackId?: string },
  dryRun: boolean
): Promise<{ reply: CoreAnchorMixIpcReply; events: NonNullable<OperationResult['events']> }> {
  const run = await runCoreAnchorMix({ targetPeakDb: params.targetPeakDb, dryRun }, params.anchorTrackId || undefined);
  const r = run.result;
  if (!r.success) {
    const failed = Array.isArray((r.changes as { failed?: unknown } | undefined)?.failed)
      ? ((r.changes as { failed: Array<{ track: string; error: string }> }).failed).map((f) => `${f.track}: ${f.error}`)
      : [];
    const error = r.error && r.error !== r.message ? `${r.message}: ${r.error}` : r.message;
    return { reply: { success: false, ...(run.plan ? { plan: run.plan } : {}), failed, error }, events: [] };
  }
  return {
    reply: {
      success: true,
      ...(run.plan ? { plan: run.plan } : {}),
      ...(dryRun ? {} : { moved: (run.moved ?? []).map((m) => m.name), failed: [] }),
    },
    events: r.events ?? [],
  };
}
