/**
 * Shared prerequisite checks for tool handlers.
 *
 * Each function returns a discriminated union:
 *   - { ok: true, ...values }              → caller continues with the resolved values
 *   - { ok: false, errorResult }           → caller returns errorResult directly
 *
 * errorResult is a fully-populated OperationResult with a `suggestion` field, a
 * `changes.availableX` listing, and (in failure paths) a populated
 * `remediation.prerequisiteChain` painting the entire ordered list of
 * preconditions for `action`. Agents read the whole chain in one round-trip
 * so they can plan ahead instead of failing-recovering-failing.
 *
 * Drift contract (see `prerequisite-graph.generated.ts`): the AST walker
 * detects DIRECT calls to the helpers in this file from `src/main/tools/**`
 * and `src/main/workflows/**`. The eslint rule `no-restricted-imports`
 * blocks helper imports from anywhere else, so wrapping is impossible by
 * policy. In dev/test, `recordObservedPrereq()` cross-checks the runtime
 * call graph against the generated map; mismatches fail the test suite.
 *
 * See Section 8 "Standard Response Envelope" and Section 8 "Prerequisite →
 * Suggestion Mapping" in docs-ai-planning/ai-orchestration-design.md.
 */

import { getSharedEngine } from '../../../audio-engine/engine-client';
import { projectBindingService } from '../../../music-engine/services/project-binding-service';
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type {
  Clarification,
  ClarificationOption,
  Remediation,
} from '../../../shared/types/tool-result';
import { engineFailureRemediation, mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import {
  gatherCurrentState,
  getPrerequisiteChain,
} from '../../services/prerequisite-graph';
import {
  resolveTrack,
  resolveScene,
  resolveFxInstance,
  resolveInstance,
  resolveSample,
  type CandidateScore,
  type FxInstanceCandidate,
  type InstanceCandidate,
  type SampleCandidate,
  type SceneCandidate,
  type TrackCandidate,
} from '../../services/entity-resolver';
import { getPluginFamily } from '../../services/entity-resolver-tokens';
import { isDeckCloneName } from '../../services/deck-clone-name';
import { POOL_SCENE_NAME } from '../../services/track-pool-service';
import type { SampleCategory } from '../../../shared/types/sample-library.types';
import { type HelperName } from './prereq-helpers';
import { activeResolverSource, coreBoundProjectFor, coreResolverRefusal, type SourceSceneMeta } from './resolver-source';

// Minimal project shape we need here (avoids importing the full DB types).
interface BoundProject {
  id: string;
  name: string;
  activeSceneId: string | null;
}

export type PrereqSuccess<T> = { ok: true } & T;
export type PrereqFailure = { ok: false; errorResult: OperationResult };
export type PrereqResult<T> = PrereqSuccess<T> | PrereqFailure;

// ---------------------------------------------------------------------------
// Runtime tracer (defense in depth)
// ---------------------------------------------------------------------------
//
// `HelperName` is now sourced from `./prereq-helpers` (the shared
// helper-to-PrereqId map). Adding a new helper means editing one file —
// the AST codegen picks it up automatically. See C-13 in
// `docs/chat-cli-architecture.md`.

let tracerEnabled = false;
const observed = new Map<string, Set<HelperName>>(); // toolName → helpers seen

/**
 * Enable the runtime tracer. Test-only — intended for an `afterAll` hook
 * that compares observed helper calls to `TOOL_PREREQUISITES` and fails
 * if a tool used a helper that isn't declared in the generated graph.
 */
export function enablePrereqTracer(): void {
  tracerEnabled = true;
  observed.clear();
}

/** Snapshot the observed map for the cross-check. */
export function snapshotObservedPrereqs(): ReadonlyMap<string, ReadonlySet<HelperName>> {
  return new Map(Array.from(observed, ([k, v]) => [k, new Set(v)] as const));
}

/** Disable the tracer and clear the observation buffer. */
export function disablePrereqTracer(): void {
  tracerEnabled = false;
  observed.clear();
}

function recordObservedPrereq(action: string, helper: HelperName): void {
  if (!tracerEnabled) return;
  const set = observed.get(action) ?? new Set<HelperName>();
  set.add(helper);
  observed.set(action, set);
}

// ---------------------------------------------------------------------------
// Chain attachment
// ---------------------------------------------------------------------------

/**
 * Best-effort: gather state + look up the chain for `action`, attach it
 * to the remediation. Never throws — engine outages produce a chain with
 * `engineReachable: false` rather than a failure.
 *
 * `selectedSceneId` / `selectedTrackId` let the renderer show "Scene 'Foo'
 * did not resolve" instead of the generic "no scenes exist".
 */
async function attachChain(
  action: string,
  remediation: Remediation,
  opts: { selectedSceneId?: string; selectedTrackId?: string } = {}
): Promise<Remediation> {
  try {
    const state = await gatherCurrentState(opts);
    const chain = getPrerequisiteChain(action, state);
    if (chain && chain.length > 0) {
      return { ...remediation, prerequisiteChain: chain };
    }
  } catch {
    // Never let chain construction break the primary error path.
  }
  return remediation;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Require that a project is currently bound. Returns the project or a
 * remediation-populated error.
 */
export async function requireProjectAsync(
  action: string
): Promise<PrereqResult<{ project: BoundProject }>> {
  recordObservedPrereq(action, 'requireProject');
  // S-485 (red team S5): a core project is answered from its document (reads) or refused (everything else).
  const core = coreBoundProjectFor(action);
  if (core) return core;
  const project = projectBindingService.getCurrentProject();
  if (!project) {
    const base = mkRemediation('no_project_bound');
    const remediation = await attachChain(action, base);
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: `Cannot ${action.replace(/_/g, ' ')}: no project is currently bound`,
        error: 'No project bound',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      },
    };
  }
  return { ok: true, project };
}

/**
 * Synchronous variant — kept for call sites that can't `await` (e.g. inside
 * a sync gate). Returns the same error shape but without the populated
 * `prerequisiteChain`. Prefer `requireProjectAsync` in new code so the
 * chain shows up.
 */
export function requireProject(action: string): PrereqResult<{ project: BoundProject }> {
  recordObservedPrereq(action, 'requireProject');
  const core = coreBoundProjectFor(action);
  if (core) return core;
  const project = projectBindingService.getCurrentProject();
  if (!project) {
    const remediation = mkRemediation('no_project_bound');
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: `Cannot ${action.replace(/_/g, ' ')}: no project is currently bound`,
        error: 'No project bound',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      },
    };
  }
  return { ok: true, project };
}

/**
 * Require both a bound project AND an active scene.
 *
 * Returns the project and the engine scene id (which in S&S is the DB scene
 * UUID — the engine uses the DB UUID as the scene's engine name, per
 * sas-audio-engine convention).
 *
 * Sync variant — see `requireActiveSceneAsync` for the chain-attaching
 * version.
 */
export function requireActiveScene(
  action: string
): PrereqResult<{ project: BoundProject; sceneId: string }> {
  recordObservedPrereq(action, 'requireActiveScene');
  const p = requireProject(action);
  if (!p.ok) return p;
  if (!p.project.activeSceneId) {
    const remediation = mkRemediation('no_active_scene');
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: `Cannot ${action.replace(/_/g, ' ')}: no active scene exists`,
        error: 'No active scene',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      },
    };
  }
  return { ok: true, project: p.project, sceneId: p.project.activeSceneId };
}

/**
 * Async variant that paints the full prerequisite chain on failure. New
 * call sites should prefer this so the agent sees the whole road in one
 * round-trip.
 */
export async function requireActiveSceneAsync(
  action: string
): Promise<PrereqResult<{ project: BoundProject; sceneId: string }>> {
  recordObservedPrereq(action, 'requireActiveScene');
  const sync = requireActiveScene(action);
  if (sync.ok) return sync;
  const base = sync.errorResult.remediation;
  if (!base) return sync;
  const remediation = await attachChain(action, base);
  return {
    ok: false,
    errorResult: {
      ...sync.errorResult,
      remediation,
      suggestion: remediationToSuggestion(remediation),
    },
  };
}

/**
 * Resolve a track selector to a concrete track via the EntityResolver
 * (Phase 8). Supports name (exact / word-boundary / substring / fuzzy),
 * id, and attribute hints (role, plugin presence, state) extracted from
 * the selector string itself.
 *
 * Three outcomes:
 *   - resolved   → { ok: true, trackId, trackName }
 *   - ambiguous  → { ok: false, errorResult: { clarification, ... } }
 *                  with one option per surviving candidate
 *   - not_found  → { ok: false, errorResult: { remediation, ... } }
 */
/**
 * Edit-side freeze gate for sound-mutating tool actions (classification:
 * `SOUND_EDIT_TOOL_ACTIONS` in track-freeze-service.ts). Returns null to
 * proceed (auto-unfreezing first when needed), or a typed failure when the
 * track is frozen and its original plugins are provably missing — editing
 * would be inaudible, so the agent gets the plugin names and the remedy
 * instead of a silent no-op.
 */
async function autoUnfreezeGateForAction(
  action: string,
  engineTrackId: string,
  trackName: string
): Promise<{ ok: false; errorResult: OperationResult } | null> {
  const { SOUND_EDIT_TOOL_ACTIONS, autoUnfreezeForSoundEdit, TrackFreezeError } = await import(
    '../../services/track-freeze-service'
  );
  if (!SOUND_EDIT_TOOL_ACTIONS.has(action)) return null;
  try {
    await autoUnfreezeForSoundEdit(engineTrackId, `apply "${action}"`);
    return null;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof TrackFreezeError ? error.code : undefined;
    // S-036: the unfreeze pre-flight names what is missing or changed; a
    // plugin version change needs the USER's confirmation (never retry it —
    // each retry would put the question to them again).
    // S-040 (D-027): the freeze snapshot would restore a doubled Sampler; the
    // repair is the user's click on the app's repair card, never a tool.
    const fix =
      code === 'unfreeze_declined'
        ? `Tell the user; do not retry ${action}. A plugin changed version since "${trackName}" was frozen, and only ` +
          'the user can confirm unfreezing it (in the app\'s dialog).'
        : code === 'duplicate_sampler'
          ? 'Tell the user to click Fix on the duplicate-Sampler repair card in the app; only they can run that repair ' +
            `(no tool does). Retry ${action} after they have. Do not retry before that.`
          : code === 'preflight_failed'
            ? `Tell the user what the message names (the sample file or frozen audio); retry ${action} once it is back.`
            : `Install the missing plugin(s) (or rescan plugins if they were blacklisted), then retry ${action} — ` +
              `or unfreeze/discard the freeze on "${trackName}" explicitly once the plugins are back.`;
    const userOnly = code === 'unfreeze_declined' || code === 'duplicate_sampler';
    const remediation = mkRemediation(code === 'unfreeze_declined' ? 'approval_denied' : 'validation_failed', {
      reason: message,
      fix,
      ...(userOnly ? { retryable: false } : {}),
    });
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message,
        error: error instanceof TrackFreezeError ? error.code : 'freeze_guard_failed',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      },
    };
  }
}

export async function findTrackBySelector(
  selector: string,
  action: string
): Promise<PrereqResult<{ trackId: string; trackName: string }>> {
  recordObservedPrereq(action, 'findTrackBySelector');
  // S-485 round 3 S-A: on a core project only a core read path resolves (no legacy write may follow).
  const coreRefusal = coreResolverRefusal(action);
  if (coreRefusal) return coreRefusal;
  // S-485: the candidates come from the project's source (legacy: engine + DB; core: the document).
  const source = activeResolverSource();
  const listResult = await source.loadTracks();
  if (!listResult.ok) {
    const base = mkRemediation('engine_unreachable', {
      reason: 'Failed to enumerate tracks — the audio engine did not respond.',
    });
    const remediation = await attachChain(action, base, { selectedTrackId: selector });
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: 'Failed to enumerate tracks',
        error: listResult.error || 'Unknown engine error',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      },
    };
  }

  const { tracks, dbByEngineId } = listResult;

  const candidates: TrackCandidate[] = tracks.map((t) => {
    const tt = t;
    const dbRow = dbByEngineId.get(tt.id);
    return {
      id: tt.id,
      // Prefer human display_name from the DB over engine garbage like
      // "synth-1778888802490". Falls back to engine name only when there's
      // no DB row (orphan tracks).
      name: dbRow?.display_name ?? tt.name,
      role: dbRow?.role ?? tt.role ?? null,
      muted: tt.muted,
      solo: tt.solo,
      volume: tt.volume,
      updatedAt: tt.updatedAt,
    };
  });

  // S-159: the resolver knows ENGINE ids only, so a selector that is the track's DB id (the GUID
  // the inspect tools and the UI hand out) or its engine-stamped sasTrackId could never match —
  // track_freeze by GUID said "Track not found" for a track in any scene. Name it by its engine id.
  const aliasedEngineId = listResult.alias(selector);
  const result = resolveTrack({ selector: aliasedEngineId ?? selector }, candidates);

  if (result.status === 'resolved' && result.match) {
    // Freeze gate (deep-freeze-and-export.md §8.1 revision, 2026-07-26):
    // sound-mutating actions on a FROZEN track auto-unfreeze it first — the
    // edit is the user un-choosing frozen playback, and without this the
    // stem keeps playing the OLD sound while the edit lands inaudibly on the
    // disabled chain. When the freeze can't be lifted (original plugins
    // provably missing) the edit is refused with the plugin names + remedy.
    // Freeze is hidden on core projects (doc 12 §2.6; P2): there is no freeze to lift.
    const freezeGate = source.kind === 'legacy' ? await autoUnfreezeGateForAction(action, result.match.id, result.match.name) : null;
    if (freezeGate) return freezeGate;
    return {
      ok: true,
      trackId: result.match.id,
      trackName: result.match.name,
    };
  }

  if (result.status === 'ambiguous' && result.candidates) {
    const clarification = buildTrackClarification(result.candidates, action, selector);
    const remediation = mkRemediation('clarification_needed', {
      reason: `'${selector}' matches ${result.candidates.length} tracks.`,
      fix: 'Pick one of the offered options.',
    });
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: clarification.question,
        error: 'Clarification required',
        remediation,
        clarification,
        suggestion: 'Pick one of the listed tracks and retry.',
        changes: {
          availableTracks: result.candidates.map((c) => ({
            id: c.candidate.id,
            name: c.candidate.name,
            role: c.candidate.role ?? null,
            score: c.score,
            matchedOn: c.matchedOn,
          })),
        },
      },
    };
  }

  // not_found
  const availableTracks = tracks.map((t) => ({ id: t.id, name: t.name }));
  const base =
    tracks.length === 0
      ? mkRemediation('track_not_found', {
          reason: `No tracks exist in the engine yet (looking for '${selector}').`,
          fix: 'Create a track first.',
          cli: 'sas run dsl_track_create -p name=Bass -p role=bass',
          mcp: { tool: 'dsl_track_create', args: { name: 'Bass', role: 'bass' } },
        })
      : mkRemediation('track_not_found', {
          reason: `Track '${selector}' was not found.`,
          fix: `Available tracks: ${tracks.map((t) => t.name).join(', ')}.`,
        });
  const remediation = await attachChain(action, base, { selectedTrackId: selector });
  return {
    ok: false,
    errorResult: {
      success: false,
      action,
      message: `Track not found: '${selector}'`,
      error: 'Track not found',
      remediation,
      suggestion: remediationToSuggestion(remediation),
      changes: { availableTracks },
    },
  };
}

function buildTrackClarification(
  candidates: ReadonlyArray<CandidateScore<TrackCandidate>>,
  action: string,
  selector: string,
): Clarification {
  const options: ClarificationOption[] = candidates.map((c) => {
    const t = c.candidate;
    const matched = c.matchedOn.length > 0 ? ` [${c.matchedOn.join(', ')}]` : '';
    const role = t.role ? ` · role=${t.role}` : '';
    return {
      label: `${t.name}${role}`,
      detail: `id=${t.id}${matched}`,
      cli: `sas run ${action} -p track=${t.id}`,
      mcp: { tool: action, args: { track: t.id } },
    };
  });
  return {
    question: `Which track did you mean by "${selector}"?`,
    context: `${candidates.length} tracks match.`,
    options,
  };
}

function buildSceneClarification(
  candidates: ReadonlyArray<CandidateScore<SceneCandidate>>,
  action: string,
  selector: string,
): Clarification {
  const options: ClarificationOption[] = candidates.map((c) => {
    const s = c.candidate;
    return {
      label: s.displayName ?? s.name, // its name on a project is its id
      detail: `id=${s.id}`,
      cli: `sas run ${action} -p sceneId=${s.id}`,
      mcp: { tool: action, args: { sceneId: s.id } },
    };
  });
  return {
    question: `Which scene did you mean by "${selector}"?`,
    context: `${candidates.length} scenes match.`,
    options,
  };
}

/**
 * Resolve a scene selector to a concrete scene via the EntityResolver.
 * Supports name (exact / word-boundary / substring / fuzzy) and id.
 *
 * Returns clarification when multiple scenes match, like the track
 * variant. Scenes don't carry role/plugin/state attributes, so the
 * resolver scores name only.
 *
 * Failure envelopes (not_found / clarification) surface enriched metadata
 * per candidate — genre, key, bars, etc. — so an agent that mis-named the
 * scene ("disco" when no scene has display_name='disco') can pick the
 * right one on retry by reading the genre / key / contract fields.
 */
export async function findSceneBySelector(
  selector: string,
  action: string
): Promise<
  PrereqResult<{
    sceneId: string;
    sceneName: string;
    displayName?: string;
    dbSceneId?: string;
  }>
> {
  recordObservedPrereq(action, 'findSceneBySelector');
  // S-485 round 3 S-A: on a core project only a core read path resolves (no legacy write may follow).
  const coreRefusal = coreResolverRefusal(action);
  if (coreRefusal) return coreRefusal;
  const listResult = await activeResolverSource().loadScenes();
  if (!listResult.ok) {
    const base = mkRemediation('engine_unreachable', {
      reason: 'Failed to enumerate scenes — the audio engine did not respond.',
    });
    const remediation = await attachChain(action, base, { selectedSceneId: selector });
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: 'Failed to enumerate scenes',
        error: listResult.error || 'Unknown engine error',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      },
    };
  }

  const { scenes, dbScenes } = listResult;
  // Enrich engine candidates with display_name + musical metadata from the
  // DB. Engine scene names are DB UUIDs (createSceneWithEngine renames the
  // FolderTrack to the DB UUID), so `engine.name === loop_sections.id`.
  // That equivalence is the STABLE join key — engine-id (numeric legacy-engine
  // itemID) gets reassigned on every project reload, so a previously-good
  // `engine_item_id` cached in the DB goes stale and joining on it eats
  // valid scenes. Join on engine.name = DB UUID instead.
  type SceneMeta = SourceSceneMeta;
  const metaByDbUuid = new Map<string, SceneMeta>();
  for (const s of dbScenes) {
    metaByDbUuid.set(s.id, s);
  }
  // Filter engine scenes to only those whose name (= DB UUID) maps to a
  // row in the current project. Without this, scene-state from a prior
  // project (which the engine still remembers after a project switch)
  // leaks into the resolver — a stale scene named "Doomed" from an
  // earlier run can match before the current project's actual "Doomed",
  // and scene_delete reports success on the wrong row.
  //
  // When the DB enrichment is empty (test mocks or no current project
  // bound), fall back to the unfiltered engine list so the legacy
  // behavior still works for callers that don't depend on a project —
  // minus what is never a scene (S-346): deck clones (`perf_<uuid>`, which
  // scene.list returns because their parent is a deck folder) and the pool.
  const dbBacked = metaByDbUuid.size > 0;
  const filteredScenes = dbBacked
    ? scenes.filter((s) => metaByDbUuid.has(s.name))
    : scenes.filter((s) => !isDeckCloneName(s.name) && s.name !== POOL_SCENE_NAME);
  const candidates: SceneCandidate[] = filteredScenes.map((s) => ({
    id: s.id,
    name: s.name,
    displayName: metaByDbUuid.get(s.name)?.displayName,
  }));

  // Build the enriched availableScenes payload used by both failure paths.
  // Optional fields are spread-merged so they only appear when populated —
  // existing tests that assert `{id, name}` exactly via toEqual still pass.
  const buildEnrichedScene = (
    engineId: string,
    engineName: string,
    fallbackName: string
  ): Record<string, unknown> => {
    const meta = metaByDbUuid.get(engineName);
    const base: Record<string, unknown> = {
      id: engineId,
      name: meta?.displayName ?? fallbackName,
    };
    if (meta?.id && meta.id !== engineId) base.dbSceneId = meta.id;
    if (meta?.genre) base.genre = meta.genre;
    if (meta?.key) {
      base.key = meta.mode ? `${meta.key} ${meta.mode}` : meta.key;
    }
    if (typeof meta?.lengthBars === 'number') base.lengthBars = meta.lengthBars;
    if (typeof meta?.chordCount === 'number') base.chordCount = meta.chordCount;
    if (typeof meta?.barsPerChord === 'number') base.barsPerChord = meta.barsPerChord;
    return base;
  };

  // UUID fast-path: agents often pick a scene id out of the auto-injected
  // ambient context and pass it as `sceneName`. The EntityResolver tokenizes
  // names and won't reliably match a bare UUID against engine.name (which
  // IS the DB UUID by createSceneWithEngine convention) — so do a direct
  // case-insensitive lookup first. Hit → resolved. Miss → fall through to
  // the existing name resolution + not_found path so the rejection envelope
  // still surfaces a useful candidate list.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const trimmedSelector = selector.trim();
  // S-346: a deck clone's name is never a scene selector — not even by fuzzy
  // name match against the scene it copies (its name embeds that scene's UUID).
  const cloneSelector = isDeckCloneName(trimmedSelector);
  if (UUID_RE.test(trimmedSelector)) {
    const lowered = trimmedSelector.toLowerCase();
    const directMatch = filteredScenes.find((s) => s.name.toLowerCase() === lowered);
    if (directMatch) {
      const meta = metaByDbUuid.get(directMatch.name);
      return {
        ok: true,
        sceneId: directMatch.id,
        sceneName: directMatch.name,
        displayName: meta?.displayName,
        dbSceneId: meta?.id,
      };
    }
    // No engine match — fall through; the resolver will return not_found
    // with the proper available-scenes envelope.
  }

  const result = cloneSelector ? null : resolveScene({ selector }, candidates);

  if (result?.status === 'resolved' && result.match) {
    const meta = metaByDbUuid.get(result.match.name);
    return {
      ok: true,
      sceneId: result.match.id,
      sceneName: result.match.name,
      displayName: result.match.displayName,
      dbSceneId: meta?.id,
    };
  }

  if (result?.status === 'ambiguous' && result.candidates) {
    const clarification = buildSceneClarification(result.candidates, action, selector);
    const remediation = mkRemediation('clarification_needed', {
      reason: `'${selector}' matches ${result.candidates.length} scenes.`,
      fix: 'Pick one of the offered options.',
    });
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: clarification.question,
        error: 'Clarification required',
        remediation,
        clarification,
        suggestion: 'Pick one of the listed scenes and retry.',
        changes: {
          availableScenes: result.candidates.map((c) => ({
            ...buildEnrichedScene(c.candidate.id, c.candidate.name, c.candidate.name),
            score: c.score,
          })),
        },
      },
    };
  }

  // not_found — distinguish "engine has zero scenes" (truly empty project)
  // from "filter killed every candidate" (engine + DB out of sync). The
  // empty-project branch tells the agent to create a scene; the
  // not-matched branch lists what IS in the engine so the agent can pick
  // by id on retry. Pre-fix this conflated them — when engine_item_id
  // was stale, valid scenes got reported as "no scenes exist."
  // S-346: only real scenes are offered — the engine's other folders (deck
  // clones, other projects' scenes) used to be listed here when the filter
  // left nothing, and an agent picking one rendered a clone. When the engine
  // shows none of this project's scenes, list the project's scenes from the DB.
  const availableScenes: Array<Record<string, unknown>> =
    filteredScenes.length > 0 || !dbBacked
      ? filteredScenes.map((s) => buildEnrichedScene(s.id, s.name, s.name))
      : dbScenes.map((s) => buildEnrichedScene(s.id, s.id, s.displayName));
  const base =
    filteredScenes.length === 0 && !dbBacked
      ? mkRemediation('scene_not_found', {
          reason: `No scenes exist in the project yet (looking for '${selector}').`,
          fix: 'Create a scene first.',
          cli: 'sas scene create "Verse"',
          mcp: { tool: 'scene_create', args: { name: 'Verse' } },
        })
      : mkRemediation('scene_not_found', {
          reason: `Scene '${selector}' was not found.`,
          fix: `Available scenes: ${availableScenes.map((s) => s.name).join(', ')}.`,
        });
  const remediation = await attachChain(action, base, { selectedSceneId: selector });
  return {
    ok: false,
    errorResult: {
      success: false,
      action,
      message: `Scene not found: '${selector}'`,
      error: 'Scene not found',
      remediation,
      suggestion: remediationToSuggestion(remediation),
      changes: { availableScenes },
    },
  };
}

// ---------------------------------------------------------------------------
// Universal Domain Handle — Phase 1: FX-instance + Sample selectors.
//
// Composes the existing `findTrackBySelector` for the track-first leg of
// "remove the reverb from the bass track" and routes through the engine's
// `getPluginList(trackId)` for the FX-rack second leg. Mirrors the
// `findSceneBySelector` shape so failure envelopes carry the same
// clarification + remediation contract the chat-plugin already knows how
// to render.
// ---------------------------------------------------------------------------

function buildFxClarification(
  candidates: ReadonlyArray<CandidateScore<FxInstanceCandidate>>,
  action: string,
  trackId: string,
  fxSelector: string,
): Clarification {
  const options: ClarificationOption[] = candidates.map((c) => {
    const fx = c.candidate;
    const matched = c.matchedOn.length > 0 ? ` [${c.matchedOn.join(', ')}]` : '';
    const family = fx.family ? ` · family=${fx.family}` : '';
    return {
      label: `${fx.name}${family}`,
      detail: `id=${fx.id} · position=${fx.position}${matched}`,
      cli: `sas run ${action} -p track=${trackId} -p fx=${fx.id}`,
      mcp: { tool: action, args: { track: trackId, fx: fx.id } },
    };
  });
  return {
    question: `Which FX did you mean by "${fxSelector}"?`,
    context: `${candidates.length} plugins on the track match.`,
    options,
  };
}

/**
 * Resolve an "fx on track" selector pair to a concrete plugin instance.
 *
 * Composes track resolution (existing) with FX-rack resolution (new). The
 * track leg can short-circuit with its own clarification / not-found
 * envelope; the FX leg only runs once the track is unambiguous.
 *
 * Returns:
 *   - resolved   → { ok: true, trackId, trackName, fxId, fxName, fxFamily?, fxIndex }
 *   - ambiguous  → { ok: false, errorResult: { clarification, ... } }
 *   - not_found  → { ok: false, errorResult: { remediation, ... } }
 */
export async function findFxBySelector(
  trackSelector: string,
  fxSelector: string,
  action: string,
): Promise<
  PrereqResult<{
    trackId: string;
    trackName: string;
    fxId: string;
    fxName: string;
    fxFamily?: string;
    fxIndex: number;
  }>
> {
  recordObservedPrereq(action, 'findFxBySelector');
  // S-485 round 3 S-A: on a core project only a core read path resolves (no legacy write may follow).
  const coreRefusal = coreResolverRefusal(action);
  if (coreRefusal) return coreRefusal;

  const track = await findTrackBySelector(trackSelector, action);
  if (!track.ok) return track;

  const listResult = await activeResolverSource().loadFx(track.trackId);
  if (!listResult.ok) {
    const base = mkRemediation('engine_unreachable', {
      reason: 'Failed to enumerate plugins on the track — the audio engine did not respond.',
    });
    const remediation = await attachChain(action, base, { selectedTrackId: track.trackId });
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: 'Failed to enumerate plugins on the track',
        error: listResult.error || 'Unknown engine error',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      },
    };
  }

  const plugins = listResult.plugins;
  const candidates: FxInstanceCandidate[] = plugins.map((p) => ({
    id: p.pluginId,
    name: p.name,
    family: getPluginFamily(p.name),
    position: p.index,
    bypassed: p.enabled === false,
  }));

  const result = resolveFxInstance({ selector: fxSelector }, candidates);

  if (result.status === 'resolved' && result.match) {
    return {
      ok: true,
      trackId: track.trackId,
      trackName: track.trackName,
      fxId: result.match.id,
      fxName: result.match.name,
      fxFamily: result.match.family,
      fxIndex: result.match.position,
    };
  }

  if (result.status === 'ambiguous' && result.candidates) {
    const clarification = buildFxClarification(
      result.candidates,
      action,
      track.trackId,
      fxSelector,
    );
    const remediation = mkRemediation('clarification_needed', {
      reason: `'${fxSelector}' matches ${result.candidates.length} plugins on track '${track.trackName}'.`,
      fix: 'Pick one of the offered options.',
    });
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: clarification.question,
        error: 'Clarification required',
        remediation,
        clarification,
        suggestion: 'Pick one of the listed plugins and retry.',
        changes: {
          availableFx: result.candidates.map((c) => ({
            id: c.candidate.id,
            name: c.candidate.name,
            family: c.candidate.family ?? null,
            position: c.candidate.position,
            bypassed: c.candidate.bypassed ?? false,
            score: c.score,
            matchedOn: c.matchedOn,
          })),
        },
      },
    };
  }

  // not_found
  const availableFx = plugins.map((p) => ({
    id: p.pluginId,
    name: p.name,
    family: getPluginFamily(p.name) ?? null,
    position: p.index,
    bypassed: p.enabled === false,
  }));
  const base =
    plugins.length === 0
      ? mkRemediation('validation_failed', {
          reason: `Track '${track.trackName}' has no plugins in its rack (looking for '${fxSelector}').`,
          fix: 'Load a plugin into the rack first.',
          cli: `sas run dsl_load_fx_chain -p trackId=${track.trackId}`,
          mcp: { tool: 'dsl_load_fx_chain', args: { trackId: track.trackId } },
        })
      : mkRemediation('validation_failed', {
          reason: `Plugin '${fxSelector}' was not found on track '${track.trackName}'.`,
          fix: `Plugins on this track: ${plugins.map((p) => p.name).join(', ')}.`,
        });
  const remediation = await attachChain(action, base, { selectedTrackId: track.trackId });
  return {
    ok: false,
    errorResult: {
      success: false,
      action,
      message: `Plugin not found on track '${track.trackName}': '${fxSelector}'`,
      error: 'Plugin not found',
      remediation,
      suggestion: remediationToSuggestion(remediation),
      changes: { availableFx },
    },
  };
}

function buildSampleClarification(
  candidates: ReadonlyArray<CandidateScore<SampleCandidate>>,
  action: string,
  selector: string,
): Clarification {
  const options: ClarificationOption[] = candidates.map((c) => {
    const s = c.candidate;
    const matched = c.matchedOn.length > 0 ? ` [${c.matchedOn.join(', ')}]` : '';
    const meta: string[] = [];
    if (s.category) meta.push(`category=${s.category}`);
    if (s.bpm != null) meta.push(`bpm=${s.bpm}`);
    if (s.keyTonic) meta.push(`key=${s.keyTonic}${s.keyMode ? ' ' + s.keyMode : ''}`);
    const metaStr = meta.length > 0 ? ` · ${meta.join(' · ')}` : '';
    return {
      label: s.filename,
      detail: `id=${s.id}${metaStr}${matched}`,
      cli: `sas run ${action} -p sampleId=${s.id}`,
      mcp: { tool: action, args: { sampleId: s.id } },
    };
  });
  return {
    question: `Which sample did you mean by "${selector}"?`,
    context: `${candidates.length} samples in the library match.`,
    options,
  };
}

/**
 * Resolve a sample-library selector ("disco kick", "lo-fi piano") to a
 * concrete `DbSample.id`. Optional `hints` bias scoring toward samples
 * that fit the active scene's tempo and key.
 *
 * The sample library is project-independent (see migration 026: `samples`
 * has no `project_id`), so this helper does NOT require a bound project.
 * Callers that need a bound project (e.g. `dsl_sample_add`, which writes
 * a `sample_tracks` row) must gate with `requireProjectAsync` separately.
 */
export async function findSampleBySelector(
  selector: string,
  action: string,
  hints?: { targetBpm?: number; targetKey?: string; category?: SampleCategory },
  /** The files imported into the open project (they are not in the library). */
  imported: readonly SampleCandidate[] = [],
): Promise<
  PrereqResult<{
    sampleId: string;
    sampleFilename: string;
    sample: SampleCandidate;
  }>
> {
  recordObservedPrereq(action, 'findSampleBySelector');

  let samples: ReadonlyArray<{
    id: string;
    filename: string;
    category: SampleCategory | null;
    bpm: number | null;
    keyTonic: string | null;
    keyMode: string | null;
    tags: string[] | null;
  }> = [];
  try {
    // Lazy import so consumers that don't actually call this helper
    // don't pull better-sqlite3 transitively (it fails in jest envs
    // that aren't bound to electron).
    const mod = await import('../../services/sample-library-service');
    samples = mod.getSampleLibraryService().getAllSamples();
  } catch (e) {
    const base = mkRemediation('sample_lib_not_indexed', {
      reason: `Sample library is unavailable: ${e instanceof Error ? e.message : String(e)}`,
    });
    const remediation = await attachChain(action, base);
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: 'Sample library unavailable',
        error: e instanceof Error ? e.message : String(e),
        remediation,
        suggestion: remediationToSuggestion(remediation),
      },
    };
  }

  const candidates: SampleCandidate[] = samples.map((s) => ({
    id: s.id,
    filename: s.filename,
    category: s.category,
    bpm: s.bpm,
    keyTonic: s.keyTonic,
    keyMode: s.keyMode,
    tags: s.tags,
  }));
  // An import has no category: the wanted one is assumed for a file that has a word of the selector in its name.
  const words = selector.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  for (const s of imported) {
    const named = words.some((w) => s.filename.toLowerCase().includes(w));
    candidates.push(named && hints?.category ? { ...s, category: s.category ?? hints.category } : s);
  }

  const result = resolveSample(
    {
      selector,
      hints: hints?.category ? { category: hints.category } : undefined,
    },
    candidates,
    hints?.targetBpm != null || hints?.targetKey
      ? { targetBpm: hints?.targetBpm, targetKey: hints?.targetKey }
      : undefined,
  );

  if (result.status === 'resolved' && result.match) {
    return {
      ok: true,
      sampleId: result.match.id,
      sampleFilename: result.match.filename,
      sample: result.match,
    };
  }

  if (result.status === 'ambiguous' && result.candidates) {
    const clarification = buildSampleClarification(result.candidates, action, selector);
    const remediation = mkRemediation('clarification_needed', {
      reason: `'${selector}' matches ${result.candidates.length} samples.`,
      fix: 'Pick one of the offered options.',
    });
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: clarification.question,
        error: 'Clarification required',
        remediation,
        clarification,
        suggestion: 'Pick one of the listed samples and retry.',
        changes: {
          availableSamples: result.candidates.map((c) => ({
            id: c.candidate.id,
            filename: c.candidate.filename,
            category: c.candidate.category ?? null,
            bpm: c.candidate.bpm ?? null,
            keyTonic: c.candidate.keyTonic ?? null,
            tags: c.candidate.tags ?? null,
            score: c.score,
            matchedOn: c.matchedOn,
          })),
        },
      },
    };
  }

  // not_found
  const base =
    samples.length === 0
      ? mkRemediation('sample_lib_not_indexed', {
          reason: `Sample library is empty (looking for '${selector}').`,
        })
      : mkRemediation('sample_not_found', {
          reason: `Sample '${selector}' was not found in the library.`,
          fix: 'Search the library or import the sample first.',
          cli: `sas sample search "${selector}"`,
          mcp: { tool: 'search_samples', args: { query: selector } },
        });
  const remediation = await attachChain(action, base);
  return {
    ok: false,
    errorResult: {
      success: false,
      action,
      message: `Sample not found: '${selector}'`,
      error: 'Sample not found',
      remediation,
      suggestion: remediationToSuggestion(remediation),
      changes: {
        librarySize: samples.length,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Phase 0.1 helpers — paired with new PrereqIds.
//
// Each helper:
//   1. records itself with the tracer so the drift gate sees the call
//   2. returns either { ok: true, ...resolved } or { ok: false, errorResult }
//   3. attaches the prerequisite chain on failure
//
// State for these helpers is gathered lazily from focused services rather
// than the broad `gatherCurrentState()` shape, because most callers only
// need one slice (a transition lookup, a deck lookup, etc.). Keep the
// helpers minimal — domain-specific tools should own the heavy lifting.
// ---------------------------------------------------------------------------

/**
 * Require that the global stop-the-world transition-render lock is NOT held.
 * Used by every deck-starting and transition-mutating tool.
 */
export async function requireTransitionNotRendering(
  action: string
): Promise<PrereqResult<Record<never, unknown>>> {
  recordObservedPrereq(action, 'requireTransitionNotRendering');
  let busy = false;
  let busyMessage = 'Transition render in progress';
  try {
    const mod = (await import('../../services/transition-render-lock')) as {
      isTransitionRenderInProgress?: () => boolean;
      getActiveRenderKind?: () => string | null;
      describeActiveRender?: (kind: string | null) => string;
      yieldBackgroundRender?: () => Promise<boolean>;
    };
    // S-115: background work (arrangement prep) steps aside — an agent's play is the user's too.
    await mod.yieldBackgroundRender?.();
    busy = !!mod.isTransitionRenderInProgress?.();
    // Name the ACTUAL holder (freeze / mastering / export — the lock long
    // ago outgrew transitions); the machine code below stays stable.
    if (busy && mod.describeActiveRender && mod.getActiveRenderKind) {
      busyMessage = mod.describeActiveRender(mod.getActiveRenderKind());
    }
  } catch {
    // If the lock service isn't available, treat as "not rendering" — the
    // worst case is a generic engine error from the underlying call.
    busy = false;
  }
  if (!busy) return { ok: true };
  const base = mkRemediation('transition_render_in_progress');
  const remediation = await attachChain(action, base);
  return {
    ok: false,
    errorResult: {
      success: false,
      action,
      message: busyMessage,
      error: 'TRANSITION_RENDER_IN_PROGRESS',
      remediation,
      suggestion: remediationToSuggestion(remediation),
    },
  };
}

/**
 * Require that the named track has at least one plugin in its rack
 * (optionally also a specific plugin id).
 */
export async function requireTrackHasPlugin(
  trackId: string,
  action: string,
  pluginId?: string
): Promise<PrereqResult<{ trackId: string; pluginCount: number }>> {
  recordObservedPrereq(action, 'requireTrackHasPlugin');
  // Rack contents come from plugin.list — the engine's track.info response
  // has NO plugins field (C++ TrackInfo never carried one), so the previous
  // getTrackInfo read always saw [] and this gate refused EVERY call,
  // dead-blocking the fx_* rack tools (found 2026-08-31 while removing the
  // zombie-instrument stack).
  type Engine = {
    getPluginList: (id: string) => Promise<{
      ok: boolean;
      data?: Array<{ pluginId?: string; identifier?: string; name?: string }>;
      error?: string;
      errorCode?: string;
    }>;
  };
  try {
    const engineMod = await import('../../../audio-engine/engine-client');
    const engine = (await engineMod.getSharedEngine()) as unknown as Engine;
    const list = await engine.getPluginList(trackId);
    // S-468 R9 (L5 audit §2 row 23): a FAILED read is not an empty rack. It used to say "Load a plugin
    // into the rack first" and steer the agent into dsl_load_fx_chain, stacking a second chain.
    if (!list.ok) {
      const remediation = engineFailureRemediation(list, {
        reason: `Could not read the plugin rack of track ${trackId} (${list.error ?? 'engine error'}).`,
        fix: 'Nothing was changed. Retry once the engine answers; do not load a plugin to "fill" the rack.',
      });
      return {
        ok: false,
        errorResult: {
          success: false,
          action,
          message: 'Could not read the track rack',
          error: list.error ?? 'plugin.list failed',
          remediation,
          suggestion: remediationToSuggestion(remediation),
        },
      };
    }
    const plugins = list.data ?? [];
    if (
      plugins.length > 0 &&
      (!pluginId ||
        plugins.some(
          (p) => p.pluginId === pluginId || p.identifier === pluginId || p.name === pluginId
        ))
    ) {
      return { ok: true, trackId, pluginCount: plugins.length };
    }
    const base = mkRemediation('validation_failed', {
      reason: pluginId
        ? `Track ${trackId} does not have plugin '${pluginId}'.`
        : `Track ${trackId} has no plugins in its rack.`,
      fix: 'Load a plugin into the rack first.',
      cli: `sas run dsl_load_fx_chain -p trackId=${trackId}`,
      mcp: { tool: 'dsl_load_fx_chain', args: { trackId } },
    });
    const remediation = await attachChain(action, base, { selectedTrackId: trackId });
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: 'Track rack is empty or missing plugin',
        error: 'No plugin on track',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      },
    };
  } catch (e) {
    const base = mkRemediation('engine_unreachable');
    const remediation = await attachChain(action, base);
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: 'Failed to query track plugins',
        error: e instanceof Error ? e.message : String(e),
        remediation,
        suggestion: remediationToSuggestion(remediation),
      },
    };
  }
}

/**
 * Require that the named track has at least one MIDI clip.
 */
export async function requireTrackHasMidi(
  trackId: string,
  action: string
): Promise<PrereqResult<{ trackId: string; clipCount: number }>> {
  recordObservedPrereq(action, 'requireTrackHasMidi');
  type Engine = {
    getTrackInfo: (id: string) => Promise<{
      ok: boolean;
      data?: { midiClips?: ReadonlyArray<unknown> };
      error?: string;
    }>;
  };
  try {
    const engineMod = await import('../../../audio-engine/engine-client');
    const engine = (await engineMod.getSharedEngine()) as unknown as Engine;
    const info = await engine.getTrackInfo(trackId);
    const clips = info.data?.midiClips ?? [];
    if (clips.length > 0) return { ok: true, trackId, clipCount: clips.length };
    const base = mkRemediation('validation_failed', {
      reason: `Track ${trackId} has no MIDI clips.`,
      fix: 'Generate MIDI for this track first.',
      cli: `sas run dsl_generate_midi -p trackId=${trackId} -p prompt=<style>`,
      mcp: { tool: 'dsl_generate_midi', args: { trackId } },
    });
    const remediation = await attachChain(action, base, { selectedTrackId: trackId });
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: 'Track has no MIDI clips',
        error: 'No MIDI on track',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      },
    };
  } catch (e) {
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: 'Failed to query MIDI clips',
        error: e instanceof Error ? e.message : String(e),
      },
    };
  }
}

/**
 * Require that the named deck has a clip loaded.
 */
export async function requireDeckHasClip(
  deckId: string,
  action: string
): Promise<PrereqResult<{ deckId: string; clipKind: 'scene' | 'transition' }>> {
  recordObservedPrereq(action, 'requireDeckHasClip');
  type DeckMgr = {
    getDeckState: (id: string) => Promise<{
      hasClip?: boolean;
      clipKind?: 'scene' | 'transition';
    } | null>;
  };
  try {
    const mod = (await import('../../services/deck-operation-manager')) as {
      deckOperationManager?: DeckMgr;
    };
    const state = await mod.deckOperationManager?.getDeckState(deckId);
    if (state?.hasClip) {
      return { ok: true, deckId, clipKind: state.clipKind ?? 'scene' };
    }
  } catch {
    // Service not yet exposing this API — fall through to remediation.
  }
  const base = mkRemediation('deck_busy', {
    reason: `Deck '${deckId}' has no clip loaded.`,
    fix: 'Load a scene or transition into the deck first.',
    cli: `sas run deck_load_scene -p deckId=${deckId} -p sceneId=<id>`,
    mcp: { tool: 'deck_load_scene', args: { deckId } },
  });
  const remediation = await attachChain(action, base);
  return {
    ok: false,
    errorResult: {
      success: false,
      action,
      message: `Deck '${deckId}' has no clip`,
      error: 'Deck has no clip',
      remediation,
      suggestion: remediationToSuggestion(remediation),
    },
  };
}

/**
 * Require that the named plugin is enabled in this project.
 */
export async function requirePluginEnabled(
  pluginId: string,
  action: string
): Promise<PrereqResult<{ pluginId: string }>> {
  recordObservedPrereq(action, 'requirePluginEnabled');
  let enabled = false;
  try {
    const mod = await import('../../services/plugin-registry');
    if (typeof mod.PluginRegistry?.getInstance === 'function') {
      const registry = mod.PluginRegistry.getInstance();
      const reg = registry.get(pluginId);
      enabled = reg?.enabled === true;
    }
  } catch {
    enabled = false;
  }
  if (enabled) return { ok: true, pluginId };
  const base = mkRemediation('plugin_not_enabled', {
    reason: `Plugin '${pluginId}' is not enabled.`,
  });
  const remediation = await attachChain(action, base);
  return {
    ok: false,
    errorResult: {
      success: false,
      action,
      message: `Plugin '${pluginId}' not enabled`,
      error: 'Plugin not enabled',
      remediation,
      suggestion: remediationToSuggestion(remediation),
    },
  };
}

/**
 * Require that the sample library has been indexed (i.e. a search will
 * return non-empty results when matched).
 */
export async function requireSampleLibIndexed(
  action: string
): Promise<PrereqResult<Record<never, unknown>>> {
  recordObservedPrereq(action, 'requireSampleLibIndexed');
  type Lib = {
    isIndexed: () => boolean;
  };
  let indexed = false;
  try {
    const mod = (await import('../../services/sample-library-service')) as {
      sampleLibraryService?: Lib;
    };
    indexed = !!mod.sampleLibraryService?.isIndexed();
  } catch {
    indexed = false;
  }
  if (indexed) return { ok: true };
  const base = mkRemediation('sample_lib_not_indexed');
  const remediation = await attachChain(action, base);
  return {
    ok: false,
    errorResult: {
      success: false,
      action,
      message: 'Sample library not indexed',
      error: 'Sample library not indexed',
      remediation,
      suggestion: remediationToSuggestion(remediation),
    },
  };
}

/**
 * Helper for the "scene has at least one track" gate used before generating
 * MIDI, playing, exporting, etc.
 */
export async function requireSceneHasTracks(
  sceneId: string,
  action: string
): Promise<PrereqResult<{ trackIds: string[] }>> {
  recordObservedPrereq(action, 'requireSceneHasTracks');
  const engine = await getSharedEngine();
  const info = await engine.getSceneInfo(sceneId);
  if (!info.ok || !info.data) {
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: 'Failed to query scene',
        error: info.error || 'Unknown engine error',
      },
    };
  }
  const trackIds = info.data.trackIds ?? [];
  if (trackIds.length === 0) {
    const base = mkRemediation('track_not_found', {
      reason: 'The scene has no tracks.',
      fix: 'Add tracks first — either compose a full scene or create individual tracks.',
      cli: `sas run compose_scene --json '{"sceneId":"${sceneId}","description":"<style>"}'`,
      mcp: { tool: 'compose_scene', args: { sceneId } },
    });
    const remediation = await attachChain(action, base, { selectedSceneId: sceneId });
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: `Cannot ${action.replace(/_/g, ' ')}: scene has no tracks`,
        error: 'Scene has no tracks',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      },
    };
  }
  return { ok: true, trackIds };
}

// ---------------------------------------------------------------------------
// Arrangement selectors (S-082). The LOCAL arrangement names scenes, layers
// and instances from its own catalog / doc (DB rows, not the engine's list),
// so these helpers take the pre-loaded candidates and route them through the
// EntityResolver — same resolved / clarification / not_found contract as the
// engine-backed helpers above. Ids keep working (exact id fast-path).
// ---------------------------------------------------------------------------

/** A scene of the arrangement catalog. */
export interface CatalogSceneOption {
  id: string;
  name: string;
}

/** A layer (track) of the arrangement catalog. */
export interface CatalogLayerOption {
  id: string;
  name: string;
  role?: string | null;
  sceneId: string;
  sceneName: string;
}

function clarify(action: string, selector: string, noun: string, options: ClarificationOption[], extra: Record<string, unknown>): PrereqFailure {
  const clarification: Clarification = {
    question: `Which ${noun} did you mean by "${selector}"?`,
    context: `${options.length} ${noun}s match.`,
    options,
  };
  const remediation = mkRemediation('clarification_needed', {
    reason: `'${selector}' matches ${options.length} ${noun}s.`,
    fix: 'Pick one of the offered options.',
  });
  return {
    ok: false,
    errorResult: {
      success: false,
      action,
      message: clarification.question,
      error: 'Clarification required',
      remediation,
      clarification,
      suggestion: `Pick one of the listed ${noun}s and retry.`,
      changes: extra,
    },
  };
}

function notFound(action: string, category: 'scene_not_found' | 'track_not_found' | 'unsupported_value', reason: string, available: string[], extra: Record<string, unknown>): PrereqFailure {
  const remediation = mkRemediation(category, {
    reason,
    fix: available.length > 0 ? `Available: ${available.slice(0, 40).join(', ')}.` : 'Nothing to choose from yet.',
    cli: 'sas run arrangement_get',
    mcp: { tool: 'arrangement_get', args: {} },
  });
  return {
    ok: false,
    errorResult: { success: false, action, message: reason, error: category, remediation, suggestion: remediationToSuggestion(remediation), changes: extra },
  };
}

/** A scene of the arrangement catalog by id or name ("verse", "the chorus"). */
export function findCatalogSceneBySelector(
  selector: string,
  action: string,
  scenes: readonly CatalogSceneOption[]
): PrereqResult<{ sceneId: string; sceneName: string }> {
  recordObservedPrereq(action, 'findCatalogSceneBySelector');
  const candidates: SceneCandidate[] = scenes.map((s) => ({ id: s.id, name: s.name }));
  const result = resolveScene({ selector }, candidates);
  if (result.status === 'resolved' && result.match) return { ok: true, sceneId: result.match.id, sceneName: result.match.name };
  const availableScenes = scenes.map((s) => ({ id: s.id, name: s.name }));
  if (result.status === 'ambiguous' && result.candidates) {
    return clarify(
      action,
      selector,
      'scene',
      result.candidates.map((c) => ({
        label: c.candidate.name,
        detail: `id=${c.candidate.id}`,
        cli: `sas run ${action} -p scene=${c.candidate.id}`,
        mcp: { tool: action, args: { scene: c.candidate.id } },
      })),
      { availableScenes }
    );
  }
  return notFound(action, 'scene_not_found', `Scene '${selector}' is not in this project.`, scenes.map((s) => s.name), { availableScenes });
}

/**
 * A layer by id or name ("kick", "the pad"). Candidates are the caller's
 * preferred pool (e.g. the instance's home-scene layers); `fallback` (e.g.
 * every layer, for a guest) is tried only when the pool has no match.
 */
export function findCatalogLayerBySelector(
  selector: string,
  action: string,
  pool: readonly CatalogLayerOption[],
  fallback: readonly CatalogLayerOption[] = []
): PrereqResult<{ trackId: string; trackName: string; sceneId: string }> {
  recordObservedPrereq(action, 'findCatalogLayerBySelector');
  const toCandidate = (l: CatalogLayerOption): TrackCandidate => ({ id: l.id, name: l.name, role: l.role ?? null });
  const bySceneOf = new Map([...pool, ...fallback].map((l) => [l.id, l]));
  let result = resolveTrack({ selector }, pool.map(toCandidate));
  if (result.status === 'not_found' && fallback.length > 0) result = resolveTrack({ selector }, fallback.map(toCandidate));
  if (result.status === 'resolved' && result.match) {
    const layer = bySceneOf.get(result.match.id);
    return { ok: true, trackId: result.match.id, trackName: result.match.name, sceneId: layer?.sceneId ?? '' };
  }
  const describe = (l: CatalogLayerOption | undefined, id: string, name: string): string => (l ? `${l.name} (${l.sceneName})` : name || id);
  const availableLayers = (pool.length > 0 ? pool : fallback).map((l) => ({ id: l.id, name: l.name, scene: l.sceneName }));
  if (result.status === 'ambiguous' && result.candidates) {
    return clarify(
      action,
      selector,
      'layer',
      result.candidates.map((c) => ({
        label: describe(bySceneOf.get(c.candidate.id), c.candidate.id, c.candidate.name),
        detail: `id=${c.candidate.id}${c.matchedOn.length > 0 ? ` [${c.matchedOn.join(', ')}]` : ''}`,
        cli: `sas run ${action} -p track=${c.candidate.id}`,
        mcp: { tool: action, args: { track: c.candidate.id } },
      })),
      { availableLayers }
    );
  }
  return notFound(
    action,
    'track_not_found',
    `No layer '${selector}' here. Name another, or add scene=<name> for a layer from another scene.`,
    availableLayers.map((l) => `${l.name} (${l.scene})`),
    { availableLayers }
  );
}

/** An arrangement instance by id, label ("Chorus 2"), scene ("the verse") or position ("the second chorus"). */
export function findInstanceBySelector(
  selector: string,
  action: string,
  instances: readonly InstanceCandidate[]
): PrereqResult<{ instanceId: string; label: string; index: number }> {
  recordObservedPrereq(action, 'findInstanceBySelector');
  const result = resolveInstance({ selector }, instances);
  if (result.status === 'resolved' && result.match) {
    return { ok: true, instanceId: result.match.id, label: result.match.label, index: result.match.index };
  }
  const availableInstances = instances.map((i) => ({ index: i.index, instanceId: i.id, label: i.label, scene: i.sceneName ?? null }));
  if (result.status === 'ambiguous' && result.candidates) {
    return clarify(
      action,
      selector,
      'section',
      [...result.candidates]
        .sort((a, b) => a.candidate.index - b.candidate.index)
        .map((c) => ({
          label: `#${c.candidate.index} ${c.candidate.label}`,
          detail: `instanceId=${c.candidate.id}`,
          cli: `sas run ${action} -p index=${c.candidate.index}`,
          mcp: { tool: action, args: { index: c.candidate.index } },
        })),
      { availableInstances }
    );
  }
  return notFound(
    action,
    'unsupported_value',
    `No section '${selector}' in this arrangement.`,
    instances.map((i) => `#${i.index} ${i.label}`),
    { availableInstances }
  );
}
