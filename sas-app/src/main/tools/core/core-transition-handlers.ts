/**
 * J3 (S-871, D-499 headless parity): the transition tools on a project of the engine core, with the legacy replies
 * (scene-operations.ts create_transition_scene, transition-designer-tools.ts):
 *   - `create_transition_scene`: the scenes by the selector, then core-transitions.ts `coreCreateTransitionScene`;
 *   - `transition_add_crossfade` / `transition_add_fade` (synth, drum and instrument families): the transition
 *     (explicit > the active one > the only one > a clarification), the pools and the "used once" set from the
 *     panels' records, v1's checks (same family, the meter, the 16-track ceiling), then an async job that writes the
 *     bridge (v1's inpainting prompt and post-processing, transition-designer-service.ts generateBridgeMidi), one
 *     layer per side and its curve, and the panels' records; the whole job is ONE undo step (the call's write
 *     context, kept by the job as core-generation-handlers.ts keeps it); a failure takes its layers out again;
 *   - loops sources (J8): v1's placeLoopInTransition on core (core-transitions.ts `coreCreateLoopTransitionLayer`):
 *     the loop placed as a loops-panel sample track in the transition, re-rendered with the audio effect (the panel's
 *     renderSampleEffect, a scratch render) or fitted to the transition, its curve and the panel's record, no bridge;
 *   - `transition_move`: the slider of a pair or a fade, both curves of a pair and their records in one undo step;
 *   - `transition_remove`: a pair or a fade by group id, layer id or layer name, its layers out in ONE batch (their
 *     records are their own entity data, D27, and leave with them).
 * The render lock is checked as on the legacy engine (requireTransitionNotRendering). No music DB (D-488).
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { RemediationCategory } from '../../../shared/types/tool-result';
import type { PluginMidiNote } from '../../../shared/types/plugin-sdk.types';
import { makeDomainEvent, type DomainEvent } from '../../../shared/types/domain-events';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import { resolveTrack, type TrackCandidate } from '../../services/entity-resolver';
import { startAsyncJob } from '../../services/async-job-helper';
import { getCurrentExecuteContext, runInExecuteContext } from '../../services/execute-context';
import { currentCoreWrite, runInCoreWrite } from '../../services/core-write-context';
import { runCoreRouted } from '../../services/core-routed-call';
import { getCurrentCoreProject } from '../../services/core-project-state';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { findCoreScene, findCoreTrack, type CoreDocument, type CoreScene } from '../../services/core-document';
import {
  CORE_ALLOWED_TRANSITION_BARS,
  CORE_MAX_TRACKS_PER_FAMILY,
  coreCreateTransitionLayer,
  coreCreateTransitionScene,
  coreEndpointNotes,
  coreFamilyMembers,
  corePool,
  coreRemoveTracks,
  coreFamilyCaller,
  coreSetLayerCurve,
  CORE_FAMILY_PLUGIN_IDS,
  coreTransitionContextBlock,
  coreTransitionOf,
  coreTransitionRecords,
  coreTransitions,
  coreWriteLayerRecord,
  coreCreateLoopTransitionLayer,
  type CoreLoopEffect,
  type CorePoolTrack,
  type CoreTransition,
  type CoreTransitionFamily,
} from '../../services/core-transitions';
import { buildCrossfadeVolumeCurves, type CrossfadeMeta } from '../../../shared/transition/crossfade-meta';
import { buildFadeVolumeCurve, defaultFadeGesture, type FadeGesture, type FadeMeta } from '../../../shared/transition/fade-meta';
import { findSceneBySelector, requireTransitionNotRendering } from '../lib/prerequisites';
import { corePanelDataPort } from '../../services/core-panel-data-port';
import { coreDocOr } from './core-panel-route';

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;

function fail(
  action: string,
  category: RemediationCategory,
  message: string,
  opts?: { error?: string; fix?: string; changes?: Record<string, unknown>; clarification?: OperationResult['clarification']; mcp?: { tool: string; args: Record<string, unknown> } }
): OperationResult {
  const remediation = mkRemediation(category, { reason: message, ...(opts?.fix ? { fix: opts.fix } : {}), ...(opts?.mcp ? { mcp: opts.mcp } : {}) });
  return {
    success: false,
    action,
    message,
    error: opts?.error ?? message,
    remediation,
    suggestion: remediationToSuggestion(remediation),
    ...(opts?.clarification ? { clarification: opts.clarification } : {}),
    ...(opts?.changes ? { changes: opts.changes } : {}),
  };
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------------------------------------------
// create_transition_scene
// ---------------------------------------------------------------------------------------------------------------

const createTransitionScene: Handler = async (params) => {
  const action = 'create_transition_scene';
  const raw = params.barLength;
  const barLength = raw === undefined ? 4 : Number(raw);
  if (!CORE_ALLOWED_TRANSITION_BARS.includes(barLength)) {
    return { success: false, action, message: 'Invalid barLength', error: `barLength must be one of ${CORE_ALLOWED_TRANSITION_BARS.join(', ')} — got ${String(raw)}`, suggestion: 'Pass barLength as 2, 4, 8, or 16, or omit it to use the default of 4.' };
  }
  const d = coreDocOr(action);
  if (!d.ok) return d.fail;
  const fromSel = String(params.fromScene ?? '');
  const toSel = String(params.toScene ?? '');
  const from = await findSceneBySelector(fromSel, action);
  if (!from.ok) return from.errorResult;
  let toId = from.sceneId;
  if (toSel !== fromSel) {
    const to = await findSceneBySelector(toSel, action);
    if (!to.ok) return to.errorResult;
    toId = to.sceneId;
  }
  const r = await coreCreateTransitionScene(from.sceneId, toId, barLength);
  if (!r.success || !r.scene) {
    return { success: false, action, message: 'Failed to create transition scene', error: r.error ?? 'Unknown error', suggestion: 'Check that both scenes exist in the current project (scene_get_all), then retry.' };
  }
  const s = r.scene;
  const partial = r.partial === true;
  return {
    success: true,
    action,
    message: `Created transition '${s.name}' (${s.key}, ${s.barLength} bars)${partial ? ' — the AI did not answer, so a plain chord progression in the key was used' : ''}`,
    changes: { sceneId: s.id, engineSceneId: s.engineSceneId, name: s.name, sceneType: s.sceneType, transitionFromSceneId: s.transitionFromSceneId, transitionToSceneId: s.transitionToSceneId, barLength: s.barLength, timeSignature: s.timeSignature, key: s.key, partial },
    events: [makeDomainEvent('scene:created', { sceneId: s.id, name: s.name })],
  };
};

// ---------------------------------------------------------------------------------------------------------------
// Resolution (the transition, a pool track)
// ---------------------------------------------------------------------------------------------------------------

async function resolveTransition(action: string, doc: CoreDocument, params: Record<string, unknown>, retryArgs: Record<string, unknown>): Promise<{ ok: true; t: CoreTransition } | { ok: false; result: OperationResult }> {
  const sel = typeof params.transitionScene === 'string' ? params.transitionScene.trim() : '';
  if (sel) {
    const s = await findSceneBySelector(sel, action);
    if (!s.ok) return { ok: false, result: s.errorResult };
    const scene = findCoreScene(doc.project, s.sceneId)?.scene;
    if (!scene) return { ok: false, result: fail(action, 'scene_not_found', `Scene '${sel}' was not found in the current project.`) };
    const t = coreTransitionOf(scene);
    if (!t) {
      return {
        ok: false,
        result: fail(action, 'unsupported_value', `Scene '${scene.name}' is a regular scene, not a transition.`, {
          fix: 'Create a transition scene first with create_transition_scene, then retry.',
          mcp: { tool: 'create_transition_scene', args: { fromScene: '<from>', toScene: '<to>' } },
          changes: { sceneId: scene.id, sceneType: 'scene' },
        }),
      };
    }
    return { ok: true, t };
  }
  const activeId = doc.session.decks['loop-a'].activeSceneId;
  const active = activeId ? findCoreScene(doc.project, activeId)?.scene : undefined;
  const at = active ? coreTransitionOf(active) : null;
  if (at) return { ok: true, t: at };
  const all = coreTransitions(doc);
  if (all.length === 0) {
    return { ok: false, result: fail(action, 'unsupported_value', 'No transition scene exists in this project yet.', { fix: 'Create one with create_transition_scene (fromScene + toScene), then retry.', mcp: { tool: 'create_transition_scene', args: { fromScene: '<from>', toScene: '<to>' } } }) };
  }
  if (all.length === 1 && all[0]) return { ok: true, t: all[0] };
  return {
    ok: false,
    result: fail(action, 'clarification_needed', `${all.length} transition scenes exist — which one?`, {
      fix: 'Pick one of the offered options (pass transitionScene).',
      clarification: {
        question: 'Which transition scene did you mean?',
        options: all.map((t) => ({
          label: t.scene.name,
          detail: `id: ${t.scene.id}`,
          cli: `sas run ${action} ${Object.entries({ ...retryArgs, transitionScene: t.scene.id }).map(([k, v]) => `-p ${k}=${String(v)}`).join(' ')}`,
          mcp: { tool: action, args: { ...retryArgs, transitionScene: t.scene.id } },
        })),
      },
      changes: { availableTransitions: all.map((t) => ({ sceneId: t.scene.id, name: t.scene.name, from: t.from, to: t.to, bars: t.scene.lengthBars })) },
    }),
  };
}

function describePool(pool: CorePoolTrack[]): Array<Record<string, unknown>> {
  return pool.map((t) => ({ dbId: t.dbId, name: t.name, family: t.family, ...(t.role ? { role: t.role } : {}), ...(t.used ? { used: true } : {}) }));
}

function resolvePoolTrack(action: string, pool: CorePoolTrack[], selector: string, side: string, paramName: string, retryArgs: Record<string, unknown>): { ok: true; track: CorePoolTrack } | { ok: false; result: OperationResult } {
  const sel = selector.trim();
  if (!sel) return { ok: false, result: fail(action, 'track_not_found', `A ${side} track selector is required.`, { fix: `Pass ${paramName} — the name or id of a track in the ${side} scene.` }) };
  if (pool.length === 0) {
    return { ok: false, result: fail(action, 'track_not_found', `The ${side} scene has no Transition-Designer-eligible tracks.`, { fix: 'Only panel-generated tracks pair: synth / drum / instrument / loops families. Create an eligible track in that scene first, then retry.' }) };
  }
  const exact = pool.find((t) => t.dbId === sel) ?? (pool.filter((t) => t.name.toLowerCase() === sel.toLowerCase()).length === 1 ? pool.find((t) => t.name.toLowerCase() === sel.toLowerCase()) : undefined);
  if (exact) return { ok: true, track: exact };
  const candidates: TrackCandidate[] = pool.map((t) => ({ id: t.dbId, name: t.name, role: t.role }));
  const r = resolveTrack({ selector: sel }, candidates);
  if (r.status === 'resolved' && r.match) {
    const hit = pool.find((t) => t.dbId === r.match?.id);
    if (hit) return { ok: true, track: hit };
  }
  if (r.status === 'ambiguous' && r.candidates) {
    return {
      ok: false,
      result: fail(action, 'clarification_needed', `'${sel}' matches ${r.candidates.length} tracks in the ${side} scene.`, {
        fix: 'Pick one of the offered options.',
        clarification: {
          question: `Which ${side} track did you mean?`,
          options: r.candidates.map((c) => {
            const args = { ...retryArgs, [paramName]: c.candidate.id };
            return { label: c.candidate.name, detail: `id: ${c.candidate.id}`, cli: `sas run ${action} ${Object.entries(args).map(([k, v]) => `-p ${k}=${String(v)}`).join(' ')}`, mcp: { tool: action, args } };
          }),
        },
      }),
    };
  }
  return { ok: false, result: fail(action, 'track_not_found', `Track '${sel}' was not found in the ${side} scene's designer pools.`, { fix: `Available ${side} candidates: ${pool.map((t) => t.name).join(', ')}.`, changes: { [`${side}Pool`]: describePool(pool) } }) };
}

function usedOnce(action: string, t: CorePoolTrack, transitionId: string): OperationResult {
  return fail(action, 'unsupported_value', `'${t.name}' is already used by a crossfade or fade in this transition — each source can be consumed once.`, {
    fix: 'Remove the existing crossfade/fade first with transition_remove, or pick a different source track.',
    mcp: { tool: 'transition_remove', args: { transitionScene: transitionId, target: t.dbId } },
    changes: { trackDbId: t.dbId, trackName: t.name, family: t.family },
  });
}

function sliderOf(action: string, raw: unknown): { ok: true; v: number } | { ok: false; result: OperationResult } {
  const v = raw === undefined ? 0.5 : Number(raw);
  if (!Number.isFinite(v) || v < 0 || v > 1) return { ok: false, result: fail(action, 'validation_failed', `sliderPos must be a number between 0 and 1 — got ${String(raw)}.`, { fix: 'Pass sliderPos between 0 and 1, or omit it for the centered default (0.5).' }) };
  return { ok: true, v };
}

function meterOf(scene: CoreScene | undefined): string {
  return scene ? `${scene.meter.num}/${scene.meter.den}` : '4/4';
}

/** An async job that keeps the call's write context (one undo step) and refuses once another project is open. */
function transitionJob(action: string, meta: Record<string, unknown>, label: string, dependsOn: string[] | undefined, work: (progress: (pct: number, msg?: string) => void) => Promise<{ changes: Record<string, unknown>; events: DomainEvent[] }>): OperationResult {
  const ctx = currentCoreWrite();
  const exec = getCurrentExecuteContext();
  const projectRef = getCurrentCoreProject()?.id;
  if (!ctx || !exec || !projectRef) return { success: false, action, message: 'A transition needs the tool registry write context.', error: 'no_write_context' };
  ctx.stepName = action === 'transition_add_fade' ? 'Add fade' : 'Add crossfade';
  return startAsyncJob(
    { toolName: action, metadata: { projectId: projectRef, ...meta }, etaSeconds: { min: 10, max: 120 }, blockingDownstream: ['play_scene', 'export_audio'], resultLabel: label, ...(dependsOn ? { dependsOn } : {}) },
    async (progress) =>
      runInExecuteContext(exec, () =>
        runInCoreWrite(ctx, () =>
          runCoreRouted(action, async () => {
            if (getCurrentCoreProject()?.id !== projectRef) return { ok: false, error: 'The project changed while the transition waited; nothing was written' };
            try {
              return { ok: true, data: await work(progress) };
            } catch (err: unknown) {
              return { ok: false, error: `${label} creation failed (rolled back): ${errText(err)}` };
            }
          })
        )
      )
  );
}

function depsOf(raw: unknown): string[] | undefined {
  return Array.isArray(raw) && raw.every((d) => typeof d === 'string') ? (raw as string[]) : undefined;
}

function sourceTrack(id: string): NonNullable<ReturnType<typeof findCoreTrack>>['track'] {
  const doc = activeCoreDocument()?.doc;
  const t = doc ? findCoreTrack(doc.project, id)?.track : undefined;
  if (!t) throw new Error(`Source track no longer exists: ${id}`);
  return t;
}

async function bridge(input: { family: Exclude<CoreTransitionFamily, 'loops'>; role: string; bars: number; block: string; originName: string; targetName: string; originKey: string | null; targetKey: string | null; originNotes: PluginMidiNote[]; targetNotes: PluginMidiNote[] }): Promise<PluginMidiNote[]> {
  const { generateBridgeMidi } = await import('../../services/transition-designer-service');
  return generateBridgeMidi({ ...input, contextBlock: input.block });
}

function keyOf(doc: CoreDocument, sceneId: string): string | null {
  const s = findCoreScene(doc.project, sceneId)?.scene;
  return s?.key ? `${s.key.tonic} ${s.key.mode || 'major'}` : null;
}

// ---------------------------------------------------------------------------------------------------------------
// transition_add_crossfade
// ---------------------------------------------------------------------------------------------------------------

const addCrossfade: Handler = async (params) => {
  const action = 'transition_add_crossfade';
  const d = coreDocOr(action);
  if (!d.ok) return d.fail;
  const lock = await requireTransitionNotRendering(action);
  if (!lock.ok) return lock.errorResult;
  const slider = sliderOf(action, params.sliderPos);
  if (!slider.ok) return slider.result;
  const retryArgs: Record<string, unknown> = { originTrack: String(params.originTrack ?? ''), targetTrack: String(params.targetTrack ?? '') };
  const tr = await resolveTransition(action, d.doc, params, retryArgs);
  if (!tr.ok) return tr.result;
  const t = tr.t;
  const fromScene = findCoreScene(d.doc.project, t.from)?.scene;
  if (fromScene && meterOf(fromScene) !== meterOf(t.scene)) {
    return fail(action, 'unsupported_value', `Source scene '${fromScene.name}' is ${meterOf(fromScene)} but the transition is ${meterOf(t.scene)} — crossfades copy source MIDI into the transition grid, and cross-meter time-remap is not supported yet.`, {
      fix: "Use transition_add_fade on target-side content (the target shares the transition's meter), or regenerate the transition content instead of copying the source pattern.",
      changes: { sourceSceneId: fromScene.id, sourceTimeSignature: meterOf(fromScene), transitionSceneId: t.scene.id, transitionTimeSignature: meterOf(t.scene) },
    });
  }
  const records = await coreTransitionRecords(t.scene.id);
  const fromPool = corePool(d.doc, t.from, records.used);
  const toPool = corePool(d.doc, t.to, records.used);
  const retry = { ...retryArgs, transitionScene: t.scene.id };
  const o = resolvePoolTrack(action, fromPool, String(params.originTrack ?? ''), 'origin', 'originTrack', retry);
  if (!o.ok) return o.result;
  const g = resolvePoolTrack(action, toPool, String(params.targetTrack ?? ''), 'target', 'targetTrack', retry);
  if (!g.ok) return g.result;
  const origin = o.track;
  const target = g.track;
  if (origin.family !== target.family) {
    return fail(action, 'unsupported_value', `Cannot crossfade across families: '${origin.name}' is ${origin.family} but '${target.name}' is ${target.family}.`, {
      fix: 'Pick two tracks of the SAME family (the pools below), or use transition_add_fade for each side individually.',
      changes: { originPool: describePool(fromPool), targetPool: describePool(toPool) },
    });
  }
  if (origin.used) return usedOnce(action, origin, t.scene.id);
  if (target.used) return usedOnce(action, target, t.scene.id);
  const members = coreFamilyMembers(t.scene, origin.family);
  if (members + 2 > CORE_MAX_TRACKS_PER_FAMILY) {
    return fail(action, 'validation_failed', `Not enough ${origin.family} track slots in the transition (${members}/${CORE_MAX_TRACKS_PER_FAMILY} used; a crossfade needs 2 more).`, { fix: 'Remove an existing crossfade/fade with transition_remove first.' });
  }
  const family = origin.family;
  const sliderPos = slider.v;
  if (family === 'loops') return loopCrossfade(action, t, origin, target, sliderPos, depsOf(params.dependsOn));
  return transitionJob(action, { sceneId: t.scene.id, family }, 'transition crossfade', depsOf(params.dependsOn), async (progress) => {
    const made: string[] = [];
    try {
      const ctx = await coreTransitionContextBlock(t.scene.id);
      progress(10, 'Reading endpoint patterns…');
      const doc = activeCoreDocument()!.doc;
      const [originNotes, targetNotes] = await Promise.all([coreEndpointNotes(origin.dbId), coreEndpointNotes(target.dbId)]);
      progress(25, 'Generating the bridge (musical inpainting)…');
      const notes = await bridge({ family, role: target.role ?? origin.role ?? '', bars: ctx.bars, block: ctx.block, originName: origin.name, targetName: target.name, originKey: keyOf(doc, t.from), targetKey: keyOf(doc, t.to), originNotes, targetNotes });
      const curves = buildCrossfadeVolumeCurves(ctx.bars, ctx.bpm, sliderPos, 32, ctx.timeSignature);
      progress(55, 'Copying the origin sound into the transition…');
      const scene = findCoreScene(activeCoreDocument()!.doc.project, t.scene.id)!.scene;
      const originLayer = await coreCreateTransitionLayer({ source: sourceTrack(origin.dbId), transition: scene, notes, name: `${origin.name} (xf out)`, curve: curves.origin });
      made.push(originLayer.dbId);
      progress(75, 'Copying the target sound into the transition…');
      const scene2 = findCoreScene(activeCoreDocument()!.doc.project, t.scene.id)!.scene;
      const targetLayer = await coreCreateTransitionLayer({ source: sourceTrack(target.dbId), transition: scene2, notes, name: `${target.name} (xf in)`, curve: curves.target });
      made.push(targetLayer.dbId);
      const groupId = originLayer.dbId;
      const om: CrossfadeMeta = { groupId, slot: 'origin', partnerDbId: targetLayer.dbId, sourceTrackDbId: origin.dbId, sourceSceneId: t.from, sourceName: origin.name, soundLabel: originLayer.soundLabel, sliderPos };
      const tm: CrossfadeMeta = { groupId, slot: 'target', partnerDbId: originLayer.dbId, sourceTrackDbId: target.dbId, sourceSceneId: t.to, sourceName: target.name, soundLabel: targetLayer.soundLabel, sliderPos };
      await coreWriteLayerRecord(origin.pluginId, t.scene.id, originLayer.dbId, 'crossfade', om);
      await coreWriteLayerRecord(origin.pluginId, t.scene.id, targetLayer.dbId, 'crossfade', tm);
      progress(100, 'Crossfade created');
      return {
        changes: { groupId, family, sliderPos, transitionSceneId: t.scene.id, originLayer, targetLayer, noteCount: notes.length },
        events: [originLayer, targetLayer].map((l) => makeDomainEvent('track:created', { sceneId: t.scene.id, trackId: l.engineTrackId, engineTrackId: l.engineTrackId, role: origin.role ?? undefined, displayName: l.name, kind: 'synth' })),
      };
    } catch (err: unknown) {
      await coreRemoveTracks(made).catch((e: unknown) => console.warn(`[CoreTransition] the layers could not be taken out again: ${errText(e)}`));
      throw err;
    }
  });
};

/**
 * J8 (S-871): a loop crossfade (v1's placeLoopInTransition twice, no bridge): each side's loop placed in the transition
 * as a loops-panel sample track, fitted to its bars, with its half of the crossfade curves and the panel's records.
 */
function loopCrossfade(action: string, t: CoreTransition, origin: CorePoolTrack, target: CorePoolTrack, sliderPos: number, dependsOn: string[] | undefined): OperationResult {
  return transitionJob(action, { sceneId: t.scene.id, family: 'loops' }, 'transition crossfade', dependsOn, async (progress) => {
    const made: string[] = [];
    try {
      const ctx = await coreTransitionContextBlock(t.scene.id);
      const curves = buildCrossfadeVolumeCurves(ctx.bars, ctx.bpm, sliderPos, 32, ctx.timeSignature);
      progress(20, 'Placing the origin loop…');
      const scene = findCoreScene(activeCoreDocument()!.doc.project, t.scene.id)!.scene;
      const originLayer = await coreCreateLoopTransitionLayer({ source: sourceTrack(origin.dbId), transition: scene, effect: 'fade', direction: 'out', bars: ctx.bars, bpm: ctx.bpm, curve: curves.origin });
      made.push(originLayer.dbId);
      progress(45, 'Placing the target loop…');
      const scene2 = findCoreScene(activeCoreDocument()!.doc.project, t.scene.id)!.scene;
      const targetLayer = await coreCreateLoopTransitionLayer({ source: sourceTrack(target.dbId), transition: scene2, effect: 'fade', direction: 'in', bars: ctx.bars, bpm: ctx.bpm, curve: curves.target });
      made.push(targetLayer.dbId);
      const groupId = originLayer.dbId;
      const om: CrossfadeMeta = { groupId, slot: 'origin', partnerDbId: targetLayer.dbId, sourceTrackDbId: origin.dbId, sourceSceneId: t.from, sourceName: origin.name, soundLabel: originLayer.soundLabel, sliderPos };
      const tm: CrossfadeMeta = { groupId, slot: 'target', partnerDbId: originLayer.dbId, sourceTrackDbId: target.dbId, sourceSceneId: t.to, sourceName: target.name, soundLabel: targetLayer.soundLabel, sliderPos };
      await coreWriteLayerRecord(origin.pluginId, t.scene.id, originLayer.dbId, 'crossfade', om);
      await coreWriteLayerRecord(origin.pluginId, t.scene.id, targetLayer.dbId, 'crossfade', tm);
      progress(100, 'Crossfade created');
      return {
        changes: { groupId, family: 'loops', sliderPos, transitionSceneId: t.scene.id, originLayer, targetLayer, noteCount: 0 },
        events: [originLayer, targetLayer].map((l) => makeDomainEvent('track:created', { sceneId: t.scene.id, trackId: l.engineTrackId, engineTrackId: l.engineTrackId, displayName: l.name, kind: 'sample' })),
      };
    } catch (err: unknown) {
      await coreRemoveTracks(made).catch((e: unknown) => console.warn(`[CoreTransition] the layers could not be taken out again: ${errText(e)}`));
      throw err;
    }
  });
}

/** J8 (S-871): a loop fade (v1's audio fade): the loop placed (re-rendered with the effect), a volume ramp, the record. */
function loopFade(action: string, t: CoreTransition, src: CorePoolTrack, dir: 'in' | 'out', effect: CoreLoopEffect, sourceSceneId: string, sliderPos: number, dependsOn: string[] | undefined): OperationResult {
  const gesture: FadeGesture = 'volume';
  return transitionJob(action, { sceneId: t.scene.id, family: 'loops', direction: dir }, 'transition fade', dependsOn, async (progress) => {
    const made: string[] = [];
    try {
      const ctx = await coreTransitionContextBlock(t.scene.id);
      progress(25, effect === 'fade' ? 'Placing loop…' : `Rendering ${effect}…`);
      const scene = findCoreScene(activeCoreDocument()!.doc.project, t.scene.id)!.scene;
      const curve = buildFadeVolumeCurve(ctx.bars, ctx.bpm, dir, sliderPos, gesture, 32, ctx.timeSignature);
      const layer = await coreCreateLoopTransitionLayer({ source: sourceTrack(src.dbId), transition: scene, effect, direction: dir, bars: ctx.bars, bpm: ctx.bpm, curve });
      made.push(layer.dbId);
      // v1: the loops panel writes `effect` only for the audio variants
      const meta: FadeMeta = { direction: dir, gesture, ...(effect !== 'fade' ? { effect } : {}), sourceTrackDbId: src.dbId, sourceSceneId, sourceName: src.name, soundLabel: layer.soundLabel, sliderPos };
      await coreWriteLayerRecord(src.pluginId, t.scene.id, layer.dbId, 'fade', meta);
      progress(100, dir === 'in' ? 'Fade in created' : 'Fade out created');
      return {
        changes: { family: 'loops', direction: dir, gesture, effect, sliderPos, transitionSceneId: t.scene.id, layer, noteCount: 0 },
        events: [makeDomainEvent('track:created', { sceneId: t.scene.id, trackId: layer.engineTrackId, engineTrackId: layer.engineTrackId, displayName: layer.name, kind: 'sample' })],
      };
    } catch (err: unknown) {
      await coreRemoveTracks(made).catch((e: unknown) => console.warn(`[CoreTransition] the layer could not be taken out again: ${errText(e)}`));
      throw err;
    }
  });
}

// ---------------------------------------------------------------------------------------------------------------
// transition_add_fade
// ---------------------------------------------------------------------------------------------------------------

const EFFECTS: readonly string[] = ['fade', 'stutter', 'chopped', 'delay', 'filter', 'tape-stop'];

const addFade: Handler = async (params) => {
  const action = 'transition_add_fade';
  const d = coreDocOr(action);
  if (!d.ok) return d.fail;
  const lock = await requireTransitionNotRendering(action);
  if (!lock.ok) return lock.errorResult;
  const directionRaw = String(params.direction ?? 'auto');
  if (!['in', 'out', 'auto'].includes(directionRaw)) return fail(action, 'validation_failed', `direction must be 'in', 'out', or 'auto' — got '${directionRaw}'.`);
  const gestureRaw = String(params.gesture ?? 'auto');
  if (!['volume', 'build', 'auto'].includes(gestureRaw)) return fail(action, 'validation_failed', `gesture must be 'volume', 'build', or 'auto' — got '${gestureRaw}'.`);
  const effect = String(params.effect ?? 'fade');
  if (!EFFECTS.includes(effect)) return fail(action, 'validation_failed', `effect must be 'fade', 'stutter', 'chopped', 'delay', 'filter', or 'tape-stop' — got '${effect}'.`);
  const slider = sliderOf(action, params.sliderPos);
  if (!slider.ok) return slider.result;
  const retryArgs: Record<string, unknown> = { track: String(params.track ?? ''), ...(directionRaw !== 'auto' ? { direction: directionRaw } : {}) };
  const tr = await resolveTransition(action, d.doc, params, retryArgs);
  if (!tr.ok) return tr.result;
  const t = tr.t;
  const records = await coreTransitionRecords(t.scene.id);
  const fromPool = corePool(d.doc, t.from, records.used);
  const toPool = corePool(d.doc, t.to, records.used);
  const retry = { ...retryArgs, transitionScene: t.scene.id };
  const sel = String(params.track ?? '');
  let direction: 'in' | 'out';
  let source: CorePoolTrack;
  if (directionRaw === 'in' || directionRaw === 'out') {
    direction = directionRaw;
    const r = resolvePoolTrack(action, direction === 'out' ? fromPool : toPool, sel, direction === 'out' ? 'origin' : 'target', 'track', retry);
    if (!r.ok) return r.result;
    source = r.track;
  } else {
    const a = resolvePoolTrack(action, fromPool, sel, 'origin', 'track', retry);
    const b = resolvePoolTrack(action, toPool, sel, 'target', 'track', retry);
    if (a.ok && b.ok) {
      return fail(action, 'clarification_needed', `'${sel}' matches a track on both sides of the transition — fade which way?`, {
        fix: 'Pick a direction. If you want a real handoff between the two, transition_add_crossfade is usually better.',
        clarification: {
          question: 'Fade the FROM-scene track out, or the TO-scene track in?',
          options: [
            { label: `Fade out '${a.track.name}'`, detail: `id: ${a.track.dbId}`, cli: `sas run ${action} -p track=${a.track.dbId} -p direction=out -p transitionScene=${t.scene.id}`, mcp: { tool: action, args: { ...retry, track: a.track.dbId, direction: 'out' } } },
            { label: `Fade in '${b.track.name}'`, detail: `id: ${b.track.dbId}`, cli: `sas run ${action} -p track=${b.track.dbId} -p direction=in -p transitionScene=${t.scene.id}`, mcp: { tool: action, args: { ...retry, track: b.track.dbId, direction: 'in' } } },
          ],
        },
      });
    }
    if (a.ok) {
      direction = 'out';
      source = a.track;
    } else if (b.ok) {
      direction = 'in';
      source = b.track;
    } else {
      return a.result;
    }
  }
  if (effect !== 'fade' && source.family !== 'loops') {
    return fail(action, 'unsupported_value', `effect='${effect}' is only available for loop (audio) tracks — '${source.name}' is a ${source.family} (MIDI) track.`, { fix: "Use effect='fade' for MIDI tracks (a 'build' gesture can carry the motion instead), or pick a loops-family source." });
  }
  if (source.used) return usedOnce(action, source, t.scene.id);
  const members = coreFamilyMembers(t.scene, source.family);
  if (members + 1 > CORE_MAX_TRACKS_PER_FAMILY) {
    return fail(action, 'validation_failed', `Not enough ${source.family} track slots in the transition (${members}/${CORE_MAX_TRACKS_PER_FAMILY} used).`, { fix: 'Remove an existing crossfade/fade with transition_remove first.' });
  }
  const family = source.family;
  const sourceSceneId = direction === 'out' ? t.from : t.to;
  const sliderPos = slider.v;
  const src = source;
  const dir = direction;
  // v1: an audio fade is always a level ramp (the MIDI 'build' gesture has no analog)
  if (family === 'loops') return loopFade(action, t, src, dir, effect as CoreLoopEffect, sourceSceneId, sliderPos, depsOf(params.dependsOn));
  const gesture: FadeGesture = gestureRaw === 'auto' ? defaultFadeGesture(source.role) : (gestureRaw as FadeGesture);
  return transitionJob(action, { sceneId: t.scene.id, family, direction: dir }, 'transition fade', depsOf(params.dependsOn), async (progress) => {
    const made: string[] = [];
    try {
      const ctx = await coreTransitionContextBlock(t.scene.id);
      progress(10, 'Reading the source pattern…');
      const srcNotes = await coreEndpointNotes(src.dbId);
      const srcKey = keyOf(activeCoreDocument()!.doc, sourceSceneId);
      progress(25, 'Generating the fade (one-sided inpainting)…');
      const notes = await bridge({
        family,
        role: src.role ?? '',
        bars: ctx.bars,
        block: ctx.block,
        originName: dir === 'out' ? src.name : 'silence',
        targetName: dir === 'in' ? src.name : 'silence',
        originKey: dir === 'out' ? srcKey : null,
        targetKey: dir === 'in' ? srcKey : null,
        originNotes: dir === 'out' ? srcNotes : [],
        targetNotes: dir === 'in' ? srcNotes : [],
      });
      progress(60, 'Copying the source sound into the transition…');
      const scene = findCoreScene(activeCoreDocument()!.doc.project, t.scene.id)!.scene;
      const curve = buildFadeVolumeCurve(ctx.bars, ctx.bpm, dir, sliderPos, gesture, 32, ctx.timeSignature);
      const layer = await coreCreateTransitionLayer({ source: sourceTrack(src.dbId), transition: scene, notes, name: `${src.name} (fade ${dir})`, curve });
      made.push(layer.dbId);
      const meta: FadeMeta = { direction: dir, gesture, sourceTrackDbId: src.dbId, sourceSceneId, sourceName: src.name, soundLabel: layer.soundLabel, sliderPos };
      await coreWriteLayerRecord(src.pluginId, t.scene.id, layer.dbId, 'fade', meta);
      progress(100, dir === 'in' ? 'Fade in created' : 'Fade out created');
      return {
        changes: { family, direction: dir, gesture, effect, sliderPos, transitionSceneId: t.scene.id, layer, noteCount: notes.length },
        events: [makeDomainEvent('track:created', { sceneId: t.scene.id, trackId: layer.engineTrackId, engineTrackId: layer.engineTrackId, role: src.role ?? undefined, displayName: layer.name, kind: 'synth' })],
      };
    } catch (err: unknown) {
      await coreRemoveTracks(made).catch((e: unknown) => console.warn(`[CoreTransition] the layer could not be taken out again: ${errText(e)}`));
      throw err;
    }
  });
};

// ---------------------------------------------------------------------------------------------------------------
// transition_remove
// ---------------------------------------------------------------------------------------------------------------

interface Entry {
  kind: 'crossfade' | 'fade';
  family: CoreTransitionFamily;
  groupId?: string;
  memberDbIds: string[];
  freedSourceDbIds: string[];
  label: string;
  /** The curve of each member with the slider at `pos`, in the order of `memberDbIds`; none where the notes carry the fade. */
  curves?(bars: number, bpm: number, pos: number, meter: string): Array<Array<{ time: number; db: number }>>;
  sliderPos: number;
}

/** The crossfade or fade that `target` names, in the transition the call means. `verb`: what the caller is about to do with it. */
async function findEntry(action: string, verb: 'remove' | 'move', params: Record<string, unknown>): Promise<{ ok: true; t: CoreTransition; entry: Entry } | { ok: false; result: OperationResult }> {
  const no = (result: OperationResult): { ok: false; result: OperationResult } => ({ ok: false, result });
  const d = coreDocOr(action);
  if (!d.ok) return no(d.fail);
  const targetSel = String(params.target ?? '').trim();
  if (!targetSel) return no(fail(action, 'validation_failed', 'target is required (a crossfade groupId, a fade track id, or a layer name).'));
  const tr = await resolveTransition(action, d.doc, params, { target: targetSel });
  if (!tr.ok) return no(tr.result);
  const t = tr.t;
  const records = await coreTransitionRecords(t.scene.id);
  if (records.pairs.length === 0 && records.fades.length === 0) {
    return no(fail(action, 'track_not_found', `Transition '${t.scene.name}' has no crossfades or fades to ${verb}.`, { fix: 'Nothing to do — add one first with transition_add_crossfade or transition_add_fade.' }));
  }
  const entries: Entry[] = [
    ...records.pairs.map((p): Entry => ({ kind: 'crossfade', family: p.family, groupId: p.groupId, memberDbIds: [p.originDbId, p.targetDbId], freedSourceDbIds: [p.originSourceDbId, p.targetSourceDbId].filter((s) => s.length > 0), label: `crossfade ${p.originSourceName} → ${p.targetSourceName} (${p.family})`, sliderPos: p.sliderPos,
      curves: (bars, bpm, pos, meter) => { const c = buildCrossfadeVolumeCurves(bars, bpm, pos, 32, meter); return [c.origin, c.target]; } })),
    ...records.fades.map((f): Entry => ({ kind: 'fade', family: f.family, memberDbIds: [f.dbId], freedSourceDbIds: f.meta.sourceTrackDbId ? [f.meta.sourceTrackDbId] : [], label: `fade ${f.meta.direction} ${f.meta.sourceName} (${f.family})`, sliderPos: f.meta.sliderPos,
      ...(f.meta.gesture === 'build' ? {} : { curves: (bars, bpm, pos, meter) => [buildFadeVolumeCurve(bars, bpm, f.meta.direction, pos, f.meta.gesture, 32, meter)] }) })),
  ];
  let matched = entries.find((e) => e.groupId === targetSel) ?? entries.find((e) => e.memberDbIds.includes(targetSel));
  if (!matched) {
    const byId = new Map<string, Entry>();
    const candidates: TrackCandidate[] = [];
    for (const e of entries) {
      for (const id of e.memberDbIds) {
        const track = t.scene.tracks.find((x) => x.id === id);
        if (!track) continue;
        byId.set(id, e);
        candidates.push({ id, name: track.name, role: null });
      }
    }
    const named = candidates.filter((c) => c.name.toLowerCase() === targetSel.toLowerCase());
    if (named.length === 1 && named[0]) matched = byId.get(named[0].id);
    if (!matched && candidates.length > 0) {
      const r = resolveTrack({ selector: targetSel }, candidates);
      if (r.status === 'resolved' && r.match) matched = byId.get(r.match.id);
      else if (r.status === 'ambiguous' && r.candidates) {
        return no(fail(action, 'clarification_needed', `'${targetSel}' matches ${r.candidates.length} transition layers.`, {
          fix: 'Pick one of the offered options.',
          clarification: {
            question: `Which crossfade/fade did you mean to ${verb}?`,
            options: r.candidates.map((c) => ({ label: `${c.candidate.name} — ${byId.get(c.candidate.id)?.label ?? ''}`, detail: `id: ${c.candidate.id}`, cli: `sas run ${action} -p target=${c.candidate.id} -p transitionScene=${t.scene.id}`, mcp: { tool: action, args: { target: c.candidate.id, transitionScene: t.scene.id } } })),
          },
        }));
      }
    }
  }
  if (!matched) {
    return no(fail(action, 'track_not_found', `'${targetSel}' does not match a crossfade, fade, or member layer in '${t.scene.name}'.`, {
      fix: 'Pass a groupId, fade track DB id, or member layer name from the list.',
      changes: { [verb === 'remove' ? 'removable' : 'movable']: entries.map((e) => ({ kind: e.kind, ...(e.groupId ? { groupId: e.groupId } : {}), memberDbIds: e.memberDbIds, label: e.label })) },
    }));
  }
  return { ok: true, t, entry: matched };
}

const transitionRemove: Handler = async (params) => {
  const action = 'transition_remove';
  const found = await findEntry(action, 'remove', params);
  if (!found.ok) return found.result;
  const { t, entry: m } = found;
  try {
    const write = currentCoreWrite();
    if (write) write.stepName = m.kind === 'fade' ? 'Remove fade' : 'Remove crossfade';
    const removed = await coreRemoveTracks(m.memberDbIds);
    return {
      success: true,
      action,
      message: `Removed ${m.label} — ${removed.length} layer track(s) deleted, ${m.freedSourceDbIds.length} source(s) freed for re-pairing`,
      changes: { removed: m.kind, ...(m.groupId ? { groupId: m.groupId } : {}), family: m.family, transitionSceneId: t.scene.id, removedTrackDbIds: removed, freedSourceDbIds: m.freedSourceDbIds },
      events: removed.map((id) => makeDomainEvent('track:deleted', { trackId: id, sceneId: t.scene.id })),
    };
  } catch (err: unknown) {
    return fail(action, 'engine_unreachable', 'Failed to remove the transition entry.', { error: errText(err), fix: 'Retry in a moment; if it persists, reopen the project.' });
  }
};

// ---------------------------------------------------------------------------------------------------------------
// transition_move: the row's own slider, after the crossfade or fade was made
// ---------------------------------------------------------------------------------------------------------------

const transitionMove: Handler = async (params) => {
  const action = 'transition_move';
  const lock = await requireTransitionNotRendering(action);
  if (!lock.ok) return lock.errorResult;
  if (params.sliderPos === undefined) return fail(action, 'validation_failed', 'sliderPos is required: 0 = early in the transition, 1 = late.');
  const slider = sliderOf(action, params.sliderPos);
  if (!slider.ok) return slider.result;
  const found = await findEntry(action, 'move', params);
  if (!found.ok) return found.result;
  const { t, entry } = found;
  const { curves: curvesAt } = entry;
  if (!curvesAt) {
    return fail(action, 'unsupported_value', `The ${entry.label} is made by its notes, not by its level: there is nothing for the slider to move.`, {
      fix: "Edit its notes, or remove it and add it again with gesture='volume'.",
    });
  }
  const pluginId = CORE_FAMILY_PLUGIN_IDS[entry.family];
  const write = currentCoreWrite();
  if (write) write.stepName = entry.kind === 'fade' ? 'Move fade' : 'Move crossfade';
  const { bars, bpm, timeSignature } = await coreTransitionContextBlock(t.scene.id);
  const draw = async (pos: number, ids: readonly string[]): Promise<void> => {
    const curves = curvesAt(bars, bpm, pos, timeSignature);
    for (const [i, id] of ids.entries()) await coreSetLayerCurve(id, t.scene.id, pluginId, curves[i]!);
  };
  try {
    await draw(slider.v, entry.memberDbIds);
    const data = await corePanelDataPort()!.getAll(coreFamilyCaller(pluginId), { kind: 'scene', sceneId: t.scene.id });
    for (const id of entry.memberDbIds) {
      const meta = data[`track:${id}:${entry.kind}`];
      await coreWriteLayerRecord(pluginId, t.scene.id, id, entry.kind, { ...(meta as Record<string, unknown>), sliderPos: slider.v });
    }
  } catch (err: unknown) {
    // Both sides of a crossfade move, or none does.
    await draw(entry.sliderPos, entry.memberDbIds).catch((e: unknown) => console.warn(`[CoreTransition] the curves could not be put back: ${errText(e)}`));
    return fail(action, 'engine_unreachable', `The ${entry.kind} was not moved.`, { error: errText(err), fix: 'Retry in a moment; if it persists, reopen the project.' });
  }
  return {
    success: true,
    action,
    message: `Moved ${entry.label} from ${entry.sliderPos} to ${slider.v}`,
    changes: { moved: entry.kind, ...(entry.groupId ? { groupId: entry.groupId } : {}), family: entry.family, transitionSceneId: t.scene.id, trackDbIds: entry.memberDbIds, sliderPos: slider.v, previousSliderPos: entry.sliderPos },
  };
};

export const CORE_TRANSITION_TOOL_HANDLERS: Readonly<Record<string, Handler>> = {
  create_transition_scene: createTransitionScene,
  transition_add_crossfade: addCrossfade,
  transition_add_fade: addFade,
  transition_move: transitionMove,
  transition_remove: transitionRemove,
};
