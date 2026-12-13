/**
 * Animate tools — the agent twins of the Animate panel (dsl_animate_list /
 * _add / _update / _remove). Routing vocabulary: ANIMATE = per-TRACK
 * animations and one-shots (pump specific tracks, autopan a lead, fade a
 * loop out, duck pads under a vocal chop); `dsl_bus_motion` /
 * `dsl_bus_sidechain` = a PANEL's whole bus.
 *
 * PARITY BY CONSTRUCTION: every handler routes through
 * `invokePluginHostMethod('@signalsandsorcery/animate', …)` — the same
 * serialized host chain the panel uses — so agents and the panel never race
 * and both surfaces execute the identical capability-gated animate methods.
 *
 * Track selectors resolve via findTrackBySelector (EntityResolver —
 * ambiguity yields a clarification envelope, never first-match-wins), then
 * map engine id → DB id project-scoped, because AnimationSpecs address
 * tracks by their stable DB UUID (Track Identity rule).
 */

import { randomUUID } from 'crypto';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import type {
  AnimateState,
  AnimationInfo,
  AnimationSpec,
  AnimationType,
} from '../../shared/types/plugin-sdk.types';
import { ANIMATE_PLUGIN_ID, SUPPORTED_ANIMATION_TYPES } from '../services/animate-compiler';
import { mkRemediation } from '../services/next-steps-engine';
import { requireProjectAsync, requireActiveSceneAsync } from './lib/prerequisites';
import { rateTokenToQn } from './bus-tools';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

const SUPPORTED_TYPES_TEXT = [...SUPPORTED_ANIMATION_TYPES].join(' | ');

/** Route through the animate plugin host's serialized invoke chain. */
async function invokeAnimate<T>(method: string, args: unknown[], sceneId: string): Promise<T> {
  const { invokePluginHostMethod } = await import('../ipc-plugin-host');
  return (await invokePluginHostMethod(ANIMATE_PLUGIN_ID, method, args, sceneId)) as T;
}

function hostFailure(action: string, err: unknown): OperationResult {
  const msg = err instanceof Error ? err.message : String(err);
  const inactive = msg.includes('No active PluginHost');
  return {
    success: false,
    action,
    message: inactive
      ? 'The Animate panel plugin is not active (app still starting, or disabled in Settings → Plugins).'
      : msg,
    error: inactive ? 'panel_not_active' : msg,
    remediation: mkRemediation(
      msg.includes('conflicts with') || msg.includes('not available yet') || msg.includes('not found')
        ? 'unsupported_value'
        : 'engine_unreachable',
      { retryable: !inactive }
    ),
  };
}

/**
 * The legacy env's track resolution: the music DB's row ids. That database is retired at startup (D-672), so a legacy
 * project can never be bound and this answers as `getDatabase()` did there; core projects take core-animate-handlers.
 */
async function resolveSelectorsToDbIds(
  raw: unknown,
  action: string,
  _projectId: string
): Promise<
  | { ok: true; dbIds: string[]; names: string[] }
  | { ok: false; errorResult: OperationResult }
> {
  if (selectorList(raw).length === 0) return noSelectorsResult(action);
  throw new LegacyDatabaseRetiredError(`${action}: resolve tracks`);
}

/**
 * S-592: where a handler finds its scene and its tracks. Legacy: the bound project's active scene and the DB ids of the
 * resolved tracks. Core (core/core-animate-handlers.ts): the document's loop-a scene and the document's track ids
 * (a core track's id IS the id an AnimationSpec addresses), never the music DB.
 */
export interface AnimateToolEnv {
  scene(action: string): Promise<{ ok: true; projectId: string; sceneId: string } | { ok: false; errorResult: OperationResult }>;
  resolve(raw: unknown, action: string, projectId: string): Promise<{ ok: true; dbIds: string[]; names: string[] } | { ok: false; errorResult: OperationResult }>;
}

const LEGACY_ENV: AnimateToolEnv = {
  async scene(action) {
    const projectCheck = await requireProjectAsync(action);
    if (!projectCheck.ok) return projectCheck;
    const sceneCheck = await requireActiveSceneAsync(action);
    if (!sceneCheck.ok) return sceneCheck;
    return { ok: true, projectId: projectCheck.project.id, sceneId: sceneCheck.sceneId };
  },
  resolve: resolveSelectorsToDbIds,
};

/** The "No tracks given" refusal (shared by both envs). */
export function noSelectorsResult(action: string): { ok: false; errorResult: OperationResult } {
  return {
    ok: false,
    errorResult: {
      success: false,
      action,
      message: 'No tracks given. Pass one or more track selectors (comma-separated), e.g. "pads" or "wobble lead, texture loop".',
      error: 'validation_failed',
      remediation: mkRemediation('unsupported_value', { retryable: false }),
    },
  };
}

/** A selector list as given (an array, or comma-separated). */
export function selectorList(raw: unknown): string[] {
  return (Array.isArray(raw) ? raw.map(String) : String(raw ?? '').split(','))
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function summarizeAnimation(info: AnimationInfo): Record<string, unknown> {
  return {
    id: info.spec.id,
    type: info.spec.type,
    enabled: info.spec.enabled,
    targets: info.targets.map((t) => t.name + (t.missing ? ' (missing)' : '')),
    amount: info.spec.params.amount,
    ...(info.spec.params.rateQn !== undefined ? { rateQn: info.spec.params.rateQn } : {}),
    ...(info.spec.params.lengthBars !== undefined ? { lengthBars: info.spec.params.lengthBars } : {}),
    ...(info.spec.listen
      ? { listen: { sources: info.sources.map((s) => s.name), derive: info.spec.listen.derive } }
      : {}),
    ...(info.onsetCount !== undefined ? { onsetCount: info.onsetCount } : {}),
  };
}

/** Find one animation by id, or uniquely by type. */
function findAnimation(
  state: AnimateState,
  action: string,
  id: unknown,
  type: unknown
): { ok: true; info: AnimationInfo } | { ok: false; errorResult: OperationResult } {
  if (typeof id === 'string' && id.trim()) {
    const info = state.animations.find((a) => a.spec.id === id.trim());
    if (info) return { ok: true, info };
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: `No animation with id "${id}". Run dsl_animate_list to see current ids.`,
        error: 'not_found',
        remediation: mkRemediation('unsupported_value', { retryable: false }),
      },
    };
  }
  const typeText = String(type ?? '').trim();
  const matches = state.animations.filter((a) => a.spec.type === typeText);
  if (matches.length === 1) return { ok: true, info: matches[0] };
  return {
    ok: false,
    errorResult: {
      success: false,
      action,
      message:
        matches.length === 0
          ? `No ${typeText || 'matching'} animation in this scene. Run dsl_animate_list to see what exists.`
          : `${matches.length} '${typeText}' animations exist — pass the id (from dsl_animate_list) to disambiguate.`,
      error: matches.length === 0 ? 'not_found' : 'ambiguous',
      remediation: mkRemediation('unsupported_value', { retryable: false }),
    },
  };
}

/** Shared param mapping for add/update (tool params → AnimationParams). */
function paramsFromTool(
  params: Record<string, unknown>,
  action: string
): { ok: true; patch: Partial<AnimationSpec['params']> } | { ok: false; errorResult: OperationResult } {
  const patch: Partial<AnimationSpec['params']> = {};
  if (typeof params.amount === 'number') patch.amount = params.amount;
  if (params.rate !== undefined) {
    const qn = typeof params.rate === 'number' ? params.rate : rateTokenToQn(params.rate);
    if (qn === null || !(qn > 0)) {
      return {
        ok: false,
        errorResult: {
          success: false,
          action,
          message: `Unknown rate "${String(params.rate)}". Use a note token (1/1|bar, 1/2, 1/4, 1/8, 1/8T, 1/16, 1/16T, 1/32) or a quarter-note period number.`,
          error: 'unsupported_value',
          remediation: mkRemediation('unsupported_value', { retryable: false }),
        },
      };
    }
    patch.rateQn = qn;
  }
  if (typeof params.shape === 'string') patch.shape = params.shape as AnimationSpec['params']['shape'];
  if (typeof params.filter === 'string') patch.filter = params.filter as AnimationSpec['params']['filter'];
  if (typeof params.preset === 'string') patch.presetId = params.preset;
  if (typeof params.lengthBars === 'number') patch.lengthBars = params.lengthBars;
  if (typeof params.resonance === 'number') patch.resonance01 = params.resonance;
  if (typeof params.phaseSpread === 'boolean') patch.phaseSpread = params.phaseSpread;
  return { ok: true, patch };
}

/** Type-appropriate default amounts — a fresh animation must audibly work. */
const DEFAULT_AMOUNTS: Readonly<Partial<Record<AnimationType, number>>> = {
  pumper: 0.6,
  autopan: 0.7,
  tremolo: 0.5,
  'trance-gate': 0.8,
  stutter: 0.85,
  'drunk-walk': 0.6,
  breathe: 0.3,
  'dj-filter': 0.8,
  riser: 0.8,
  'fade-in': 1,
  'fade-out': 1,
  duck: 0.6,
};

// ---------------------------------------------------------------------------
// dsl_animate_list
// ---------------------------------------------------------------------------

const dsl_animate_list: ToolDefinition = {
  name: 'dsl_animate_list',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  cli: {
    command: 'animate list',
    examples: ['sas animate list', 'sas run dsl_animate_list'],
  },
  description: `List the active scene's ANIMATIONS — the Animate panel's per-track automations (volume pump, autopan, tremolo, trance gate, stutter, drunk-walk filter wander, breathing mix, DJ filter sweep, riser, fade in/out, duck). Read-only.

WHEN TO USE: before dsl_animate_update / dsl_animate_remove (you need the animation id), or to answer "what's animated in this scene". Per-PANEL bus wobble/duck lives on dsl_bus_inspect instead.
OUTPUTS: { changes: { animations: [ { id, type, enabled, targets, amount, rateQn?, lengthBars?, listen?, onsetCount? } ] } }. Empty list = nothing animated yet — add with dsl_animate_add.`,
  inputSchema: { type: 'object', properties: {} },
  handler: (): Promise<OperationResult> => animateList(LEGACY_ENV),
};

async function animateList(env: AnimateToolEnv): Promise<OperationResult> {
  const action = 'dsl_animate_list';
  const sceneCheck = await env.scene(action);
  if (!sceneCheck.ok) return sceneCheck.errorResult;

  try {
    const state = await invokeAnimate<AnimateState>('getAnimateState', [sceneCheck.sceneId], sceneCheck.sceneId);
    const summaries = state.animations.map(summarizeAnimation);
    return {
      success: true,
      action,
      message:
        summaries.length === 0
          ? 'No animations in this scene yet. Add one with dsl_animate_add (types: ' + SUPPORTED_TYPES_TEXT + ').'
          : `${summaries.length} animation${summaries.length === 1 ? '' : 's'}: ` +
            state.animations
              .map((a) => `${a.spec.type}→[${a.targets.map((t) => t.name).join(', ')}]${a.spec.enabled ? '' : ' (disabled)'}`)
              .join('; '),
      changes: { sceneId: sceneCheck.sceneId, animations: summaries },
    };
  } catch (err: unknown) {
    return hostFailure(action, err);
  }
}

// ---------------------------------------------------------------------------
// dsl_animate_add
// ---------------------------------------------------------------------------

const dsl_animate_add: ToolDefinition = {
  name: 'dsl_animate_add',
  cli: {
    command: 'animate add',
    examples: [
      'sas animate add --type pumper --targets pads --rate 1/4',
      'sas animate add --type duck --targets "reverb pad" --sources kicks',
      'sas run dsl_animate_add -p type=fade-out -p targets=lead -p lengthBars=2',
      'sas run dsl_animate_add -p type=autopan -p "targets=arp, texture loop" -p rate=1/2',
    ],
  },
  description: `Add one ANIMATION to the active scene: a musical automation applied to specific TRACKS (any panel's — cross-panel by design), rendered by deterministic engine DSP so live playback and bounces sound identical.

TYPES: pumper (sidechain-style volume pump on a grid — no kick needed; rate = pump step), autopan (pan swings L↔R), tremolo (fast volume wobble; shape=square = helicopter), trance-gate (rhythmic on/off chop for pads/sustained sounds), stutter (very fast gate — glitch texture), drunk-walk (deterministic random filter wander), breathe (slow volume undulation, phase-spread across targets), dj-filter (HP or LP sweep across the whole loop — the club transition move; filter=hp strips lows into a drop, lp closes underwater), riser (HP sweep climbing into the loop end), fade-in / fade-out (N-bar volume fade at loop start/end), duck (targets dip when the SOURCE tracks hit — generalized sidechain; sources required).
WHEN TO USE: "pump the pads", "pan the arp side to side", "gate the strings 1/16", "fade the lead out over the last 2 bars", "filter-sweep the whole beat into the drop", "duck the pads under the kick". For a PANEL's whole bus use dsl_bus_motion / dsl_bus_sidechain instead.
INPUTS: type (required, one of: ${SUPPORTED_TYPES_TEXT}). targets (required) = comma-separated track selectors ("pads", "wobble lead, texture loop"). amount = 0..1 depth (per-type default if omitted). rate = note token (1/1|bar, 1/2, 1/4, 1/8, 1/8T, 1/16, 1/16T, 1/32) — pump step / LFO period. shape = sine|triangle|saw|square|random. filter = lp|hp (dj-filter direction, drunk-walk topology). preset = subtle|classic|hard (pumper/duck curve). lengthBars = fade length. resonance = 0..1 (dj-filter/riser squelch). sources = comma-separated selectors for duck's trigger tracks. derive = midi-onsets (default) | ghost-four-floor | ghost-eighths. disabled=true to add without engaging.
CONSTRAINTS: one animation per (track, mechanism) — a second gate/pan/filter animation on an already-animated track is refused naming the conflict (different mechanisms stack fine: pumper + autopan on the same track works). Duck may not listen to a track it also animates. Frozen targets auto-unfreeze.
OUTPUTS: success → { changes: { animationId, type, targets, ... } } — keep animationId for dsl_animate_update / dsl_animate_remove. Failure → validation message naming exactly what to change.`,
  inputSchema: {
    type: 'object',
    properties: {
      type: { type: 'string', enum: [...SUPPORTED_ANIMATION_TYPES], description: 'Animation type' },
      targets: { type: 'string', description: 'Comma-separated track selectors to animate' },
      amount: { type: 'number', description: 'Depth 0..1 (per-type default if omitted)' },
      rate: { type: 'string', description: 'Note token (1/4, 1/8, 1/16, bar, …) or qn number' },
      shape: { type: 'string', enum: ['sine', 'triangle', 'saw', 'square', 'random'] },
      filter: { type: 'string', enum: ['lp', 'hp', 'bp'] },
      preset: { type: 'string', enum: ['subtle', 'classic', 'hard'] },
      lengthBars: { type: 'number', description: 'Fade length in bars (fade-in / fade-out)' },
      resonance: { type: 'number', description: 'Filter resonance 0..1 (dj-filter / riser)' },
      sources: { type: 'string', description: 'Duck only: comma-separated trigger-track selectors' },
      derive: { type: 'string', enum: ['midi-onsets', 'ghost-four-floor', 'ghost-eighths'] },
      disabled: { type: 'boolean', description: 'Add without engaging (default false)' },
    },
    required: ['type', 'targets'],
  },
  handler: (params): Promise<OperationResult> => animateAdd(LEGACY_ENV, params),
};

async function animateAdd(env: AnimateToolEnv, params: Record<string, unknown>): Promise<OperationResult> {
  const action = 'dsl_animate_add';
  const sceneCheck = await env.scene(action);
  if (!sceneCheck.ok) return sceneCheck.errorResult;

  const type = String(params.type ?? '').trim() as AnimationType;
  if (!SUPPORTED_ANIMATION_TYPES.has(type)) {
    return {
      success: false,
      action,
      message: `Unknown animation type "${String(params.type)}". Valid types: ${SUPPORTED_TYPES_TEXT}.`,
      error: 'unsupported_value',
      remediation: mkRemediation('unsupported_value', { retryable: false }),
    };
  }

  const projectId = sceneCheck.projectId;
  const targets = await env.resolve(params.targets, action, projectId);
  if (!targets.ok) return targets.errorResult;

  let listen: AnimationSpec['listen'];
  if (type === 'duck') {
    const derive = (typeof params.derive === 'string' ? params.derive : 'midi-onsets') as NonNullable<
      AnimationSpec['listen']
    >['derive'];
    if (derive === 'midi-onsets') {
      // Empty-sources check BEFORE the generic selector resolver: the
      // resolver's "No tracks given" message reads as a complaint about
      // `targets` (which the agent DID pass) — duck's failure must name
      // `sources` and the ghost-grid escape hatch.
      const hasSources = Array.isArray(params.sources)
        ? params.sources.length > 0
        : String(params.sources ?? '').trim().length > 0;
      if (!hasSources) {
        return {
          success: false,
          action,
          message:
            'duck needs sources (the tracks whose hits trigger the dip), e.g. sources=kicks — or derive=ghost-four-floor for a source-free grid.',
          error: 'validation_failed',
          remediation: mkRemediation('unsupported_value', { retryable: false }),
        };
      }
      const sources = await env.resolve(params.sources, action, projectId);
      if (!sources.ok) return sources.errorResult;
      listen = { sources: sources.dbIds, derive };
    } else {
      // Ghost grids need no source tracks, but the spec shape requires the
      // field; an empty list is valid for grid derives.
      listen = { sources: [], derive };
    }
    if (listen.derive === 'midi-onsets' && listen.sources.length === 0) {
      return {
        success: false,
        action,
        message: 'duck needs sources (the tracks whose hits trigger the dip), e.g. sources=kicks — or derive=ghost-four-floor for a source-free grid.',
        error: 'validation_failed',
        remediation: mkRemediation('unsupported_value', { retryable: false }),
      };
    }
  }

  const mapped = paramsFromTool(params, action);
  if (!mapped.ok) return mapped.errorResult;

  const spec: AnimationSpec = {
    id: randomUUID(),
    type,
    enabled: params.disabled !== true,
    targets: targets.dbIds,
    params: { amount: DEFAULT_AMOUNTS[type] ?? 0.7, ...mapped.patch },
    ...(listen ? { listen } : {}),
  };

  try {
    const state = await invokeAnimate<AnimateState>('setAnimation', [sceneCheck.sceneId, spec], sceneCheck.sceneId);
    const info = state.animations.find((a) => a.spec.id === spec.id);
    return {
      success: true,
      action,
      message:
        `Added ${type} on ${targets.names.join(', ')}` +
        (info?.onsetCount !== undefined ? ` (${info.onsetCount} trigger onsets)` : '') +
        (spec.enabled ? '.' : ' (disabled — enable with dsl_animate_update).') +
        ` id=${spec.id}`,
      changes: info ? summarizeAnimation(info) : { animationId: spec.id, type },
    };
  } catch (err: unknown) {
    return hostFailure(action, err);
  }
}

// ---------------------------------------------------------------------------
// dsl_animate_update
// ---------------------------------------------------------------------------

const dsl_animate_update: ToolDefinition = {
  name: 'dsl_animate_update',
  cli: {
    command: 'animate update',
    examples: [
      'sas animate update --type pumper --amount 0.8',
      'sas run dsl_animate_update -p id=<animationId> -p rate=1/8',
      'sas run dsl_animate_update -p type=trance-gate -p enabled=false',
    ],
  },
  description: `Change an existing animation's knobs (amount, rate, shape, filter, preset, lengthBars, resonance) or toggle it (enabled=true|false). Address by id (from dsl_animate_list / dsl_animate_add) or by type when exactly one animation of that type exists. Targets are fixed — to retarget, remove and re-add.

OUTPUTS: success → the updated animation summary. 'ambiguous' → pass the id. Slot conflicts on re-enable are refused naming the conflicting animation.`,
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Animation id (preferred)' },
      type: { type: 'string', description: 'Animation type — usable when unique in the scene' },
      enabled: { type: 'boolean', description: 'Engage/disengage without losing settings' },
      amount: { type: 'number' },
      rate: { type: 'string' },
      shape: { type: 'string', enum: ['sine', 'triangle', 'saw', 'square', 'random'] },
      filter: { type: 'string', enum: ['lp', 'hp', 'bp'] },
      preset: { type: 'string', enum: ['subtle', 'classic', 'hard'] },
      lengthBars: { type: 'number' },
      resonance: { type: 'number' },
    },
  },
  handler: (params): Promise<OperationResult> => animateUpdate(LEGACY_ENV, params),
};

async function animateUpdate(env: AnimateToolEnv, params: Record<string, unknown>): Promise<OperationResult> {
  const action = 'dsl_animate_update';
  const sceneCheck = await env.scene(action);
  if (!sceneCheck.ok) return sceneCheck.errorResult;

  try {
    const state = await invokeAnimate<AnimateState>('getAnimateState', [sceneCheck.sceneId], sceneCheck.sceneId);
    const found = findAnimation(state, action, params.id, params.type);
    if (!found.ok) return found.errorResult;

    const mapped = paramsFromTool(params, action);
    if (!mapped.ok) return mapped.errorResult;

    const spec: AnimationSpec = {
      ...found.info.spec,
      enabled: typeof params.enabled === 'boolean' ? params.enabled : found.info.spec.enabled,
      params: { ...found.info.spec.params, ...mapped.patch },
    };
    const next = await invokeAnimate<AnimateState>('setAnimation', [sceneCheck.sceneId, spec], sceneCheck.sceneId);
    const info = next.animations.find((a) => a.spec.id === spec.id);
    return {
      success: true,
      action,
      message: `Updated ${spec.type} (${spec.enabled ? 'enabled' : 'disabled'}, amount ${spec.params.amount}).`,
      changes: info ? summarizeAnimation(info) : { animationId: spec.id },
    };
  } catch (err: unknown) {
    return hostFailure(action, err);
  }
}

// ---------------------------------------------------------------------------
// dsl_animate_remove
// ---------------------------------------------------------------------------

const dsl_animate_remove: ToolDefinition = {
  name: 'dsl_animate_remove',
  cli: {
    command: 'animate remove',
    examples: ['sas animate remove --type riser', 'sas run dsl_animate_remove -p id=<animationId>'],
  },
  description: `Remove an animation and clear everything it pushed to the engine (motion idled, duck idled, volume curves cleared — the tracks return to their un-animated sound). Address by id or by unique type. To silence temporarily WITHOUT losing settings, use dsl_animate_update enabled=false instead.

OUTPUTS: success → { changes: { removedId, type } }. 'ambiguous' → pass the id.`,
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Animation id (preferred)' },
      type: { type: 'string', description: 'Animation type — usable when unique in the scene' },
    },
  },
  handler: (params): Promise<OperationResult> => animateRemove(LEGACY_ENV, params),
};

async function animateRemove(env: AnimateToolEnv, params: Record<string, unknown>): Promise<OperationResult> {
  const action = 'dsl_animate_remove';
  const sceneCheck = await env.scene(action);
  if (!sceneCheck.ok) return sceneCheck.errorResult;

  try {
    const state = await invokeAnimate<AnimateState>('getAnimateState', [sceneCheck.sceneId], sceneCheck.sceneId);
    const found = findAnimation(state, action, params.id, params.type);
    if (!found.ok) return found.errorResult;

    await invokeAnimate<AnimateState>(
      'removeAnimation',
      [sceneCheck.sceneId, found.info.spec.id],
      sceneCheck.sceneId
    );
    return {
      success: true,
      action,
      message: `Removed the ${found.info.spec.type} animation from ${found.info.targets.map((t) => t.name).join(', ')} and cleared its engine state.`,
      changes: { removedId: found.info.spec.id, type: found.info.spec.type },
    };
  } catch (err: unknown) {
    return hostFailure(action, err);
  }
}

export const animateTools: ToolDefinition[] = [
  dsl_animate_list,
  dsl_animate_add,
  dsl_animate_update,
  dsl_animate_remove,
];

/** S-592: the four handlers over an env (the core's: core/core-animate-handlers.ts; the same host calls either way). */
export function animateToolHandlers(env: AnimateToolEnv): Readonly<Record<string, (params: Record<string, unknown>) => Promise<OperationResult>>> {
  return {
    dsl_animate_list: () => animateList(env),
    dsl_animate_add: (params) => animateAdd(env, params),
    dsl_animate_update: (params) => animateUpdate(env, params),
    dsl_animate_remove: (params) => animateRemove(env, params),
  };
}
