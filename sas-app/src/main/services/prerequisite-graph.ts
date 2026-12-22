/**
 * Prerequisite-graph service.
 *
 * Public surface: `getPrerequisiteChain(toolName, state, goal?)`.
 *
 * Reads the AST-extracted graph (`prerequisite-graph.generated.ts`) to find
 * the `PrereqId[]` chain for a tool, then materializes each id against the
 * current state into a `PrerequisiteStep`. The chain is what the agent sees
 * in `Remediation.prerequisiteChain` — the entire ordered list of
 * preconditions, including already-satisfied ones, so a first-turn agent
 * can plan the next ~3 actions in one round-trip instead of failing in
 * series.
 *
 * `materializeStep` is the only place that knows how to turn a `PrereqId`
 * into status / observed text / cli command / mcp call. Adding a new
 * `PrereqId` requires extending this function (and writing a helper in
 * `src/main/tools/lib/prerequisites.ts` that produces it, so the AST
 * walker has something to attach to).
 *
 * State plumbing: `gatherCurrentState` collects the live snapshot from the
 * project-binding service and the engine (best-effort, never throws). The
 * caller can also pass `{ selectedSceneId, selectedTrackId, requiredRole }`
 * to scope steps to a specific resolution attempt.
 */

import type {
  PrereqId,
  PrerequisiteStep,
  PrereqStatus,
} from '../../shared/types/tool-result';
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import { getSharedEngine } from '../../audio-engine/engine-client';
import { TOOL_PREREQUISITES } from './prerequisite-graph.generated';
import { isDeckCloneName } from './deck-clone-name';
import { POOL_SCENE_NAME } from './track-pool-service';
import { getCurrentCoreProject, isCoreProjectOpen } from './core-project-state';
import { activeCoreDocument } from './core-document-runtime';
import { coreCurrentState } from './core-dto-adapter';

// ---------------------------------------------------------------------------
// State shape
// ---------------------------------------------------------------------------

export interface CurrentState {
  /** Bound project (or null when none). */
  boundProject: { id: string; name: string; activeSceneId: string | null } | null;
  /** Live scene list from the engine, or null if the engine couldn't be reached. */
  scenes: ReadonlyArray<{ id: string; name: string }> | null;
  /** Live track list from the engine. */
  tracks: ReadonlyArray<{
    id: string;
    name: string;
    sceneId?: string;
    role?: string;
    muted?: boolean;
    solo?: boolean;
  }> | null;
  /** Optional selector context — e.g. agent attempted to resolve a specific scene. */
  selectedSceneId?: string;
  /** Optional selector context — agent attempted to resolve a specific track. */
  selectedTrackId?: string;
  /** Optional role filter for `track_role`. */
  requiredRole?: string;
  /** Engine reachability — true when at least one engine call succeeded. */
  engineReachable: boolean;

  // ---------------------------------------------------------------------------
  // Optional state surfaces — populated when the gatherer can reach them.
  // `undefined` means "not collected" (the materializer treats it as
  // 'optional' rather than 'missing').
  // ---------------------------------------------------------------------------

  /** Transitions registered in the project, keyed by `<fromSceneId>→<toSceneId>`. */
  transitions?: ReadonlyArray<{
    id: string;
    fromSceneId: string;
    toSceneId: string;
    fromName?: string;
    toName?: string;
  }>;
  /** True when the global stop-the-world transition-render lock is held. */
  transitionRenderInProgress?: boolean;
  /** Selector for `transition_exists` — agent named a specific transition. */
  selectedTransitionId?: string;
  /** Per-track plugin counts. Keyed by `engine_track_id`. */
  trackPluginCounts?: Readonly<Record<string, number>>;
  /** Per-track MIDI clip counts. Keyed by `engine_track_id`. */
  trackMidiClipCounts?: Readonly<Record<string, number>>;
  /** Selector for `track_has_plugin` — agent named a specific plugin id. */
  requiredPluginId?: string;
  /** Decks indexed by deck id (loop-a / loop-b). */
  decks?: Readonly<Record<string, { hasClip: boolean; clipKind?: 'scene' | 'transition' }>>;
  /** Selector for `deck_has_clip`. */
  selectedDeckId?: string;
  /** Plugin enablement map keyed by plugin id (e.g. `'@my/stems'`). */
  enabledPlugins?: Readonly<Record<string, boolean>>;
  /** Sample library scan state. `'indexed'` when at least one search has succeeded. */
  sampleLibState?: 'unknown' | 'indexed' | 'empty';
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Gather the live state needed to materialize prereq steps. Best-effort;
 * never throws — engine timeouts surface as `engineReachable: false` and
 * empty / null collections, which `materializeStep` handles gracefully.
 */
export async function gatherCurrentState(
  opts: {
    selectedSceneId?: string;
    selectedTrackId?: string;
    requiredRole?: string;
  } = {}
): Promise<CurrentState> {
  // S-485 (doc 12 §2.3): a core project's state is its document (no engine call, no DB read).
  if (isCoreProjectOpen()) return gatherCoreState(opts);
  const project = projectBindingService.getCurrentProject();
  const boundProject = project
    ? { id: project.id, name: project.name, activeSceneId: project.activeSceneId }
    : null;

  let scenes: CurrentState['scenes'] = null;
  let tracks: CurrentState['tracks'] = null;
  let engineReachable = false;

  // No-project short-circuit: when no project is bound there's nothing
  // useful to gather from the engine (scenes/tracks are project-scoped),
  // and the only prereq step that matters is `project_bound`, which is
  // static. Calling getSharedEngine here can block for the full
  // 5-attempt × backoff window (~10s) when the engine isn't running —
  // In-process, no engine RPC: the render-lock state is always collectable.
  // Left undefined, the transition_not_rendering step degrades to a
  // "best-effort — proceed cautiously" plan line, which reads as an unmet
  // step even when the lock is free.
  let transitionRenderInProgress: boolean | undefined;
  try {
    const { isTransitionRenderInProgress } = await import('./transition-render-lock');
    transitionRenderInProgress = isTransitionRenderInProgress();
  } catch {
    // lock service unavailable (isolated tests) — leave undefined
  }

  // long enough to push unit tests past their default 5s timeout.
  if (!project) {
    return {
      boundProject,
      scenes,
      tracks,
      engineReachable,
      transitionRenderInProgress,
      selectedSceneId: opts.selectedSceneId,
      selectedTrackId: opts.selectedTrackId,
      requiredRole: opts.requiredRole,
    };
  }

  try {
    const engine = await getSharedEngine();
    const sceneRes = await engine.getSceneList();
    // Track-id → scene-id map from the engine's membership-derived
    // SceneInfo.trackIds, plus the set of known scene ids. Together these keep
    // the reported sceneId a REAL scene even when a track's direct parent is a
    // nested folder (e.g. a panel-bus submix) rather than the scene folder.
    const trackIdToSceneId = new Map<string, string>();
    const sceneIds = new Set<string>();
    // S-346: only this project's scenes count — scene.list also returns deck
    // clones (`perf_<uuid>`), the track pool and folders left from other
    // projects, which agents saw (and the plan validator accepted) as scenes.
    // The tracks inside those folders drop out with them.
    const notSceneTrackIds = new Set<string>();
    if (sceneRes.ok && sceneRes.data) {
      // S-591C: the bound project's DB scene ids came from the legacy binding store, which is retired (D-672) and never
      // read: the engine's list stands, minus deck clones and the pool (S-346's rule when those rows can't be read).
      // This tail runs only under a bound legacy project, which production never has.
      const isScene = (name: string): boolean => !isDeckCloneName(name) && name !== POOL_SCENE_NAME;
      const kept = sceneRes.data.filter((s) => isScene(s.name));
      for (const s of sceneRes.data) {
        if (!isScene(s.name)) for (const trackId of s.trackIds ?? []) notSceneTrackIds.add(trackId);
      }
      scenes = kept.map((s) => ({ id: s.id, name: s.name }));
      engineReachable = true;
      for (const s of kept) {
        sceneIds.add(s.id);
        for (const trackId of s.trackIds ?? []) {
          if (!trackIdToSceneId.has(trackId)) trackIdToSceneId.set(trackId, s.id);
        }
      }
    }
    const trackRes = await engine.getTrackList();
    if (trackRes.ok && trackRes.data) {
      // Pass through scene affiliation, mute, and solo so agents can answer
      // cross-scene questions ("which scene has the most tracks?", "are any
      // tracks muted?") without a second tool call. role lives in the DB, not
      // the engine — surfaced separately by inspect tools that join.
      const trackData = trackRes.data as ReadonlyArray<{
        id: string;
        name: string;
        parentId?: string;
        muted?: boolean;
        solo?: boolean;
      }>;
      tracks = trackData.filter((t) => !notSceneTrackIds.has(t.id) || trackIdToSceneId.has(t.id)).map((t) => {
        // Membership first; fall back to parentId only when it IS a known
        // scene (never report a non-scene folder id as sceneId). If the scene
        // list was unavailable (sceneIds empty) keep the legacy raw-parentId
        // behavior rather than dropping affiliation entirely.
        const sceneId =
          trackIdToSceneId.get(t.id) ??
          (t.parentId && (sceneIds.size === 0 || sceneIds.has(t.parentId))
            ? t.parentId
            : undefined);
        return {
          id: t.id,
          name: t.name,
          ...(sceneId ? { sceneId } : {}),
          ...(typeof t.muted === 'boolean' ? { muted: t.muted } : {}),
          ...(typeof t.solo === 'boolean' ? { solo: t.solo } : {}),
        };
      });
      engineReachable = true;
    }
  } catch {
    // Engine unreachable — leave nulls. The chain renderer treats this as
    // "missing" and produces an engine_unreachable hint rather than a hard
    // failure.
  }

  return {
    boundProject,
    scenes,
    tracks,
    engineReachable,
    transitionRenderInProgress,
    selectedSceneId: opts.selectedSceneId,
    selectedTrackId: opts.selectedTrackId,
    requiredRole: opts.requiredRole,
  };
}

/** `gatherCurrentState` on a core project: the store's document, or an unreachable state while it is not held. */
async function gatherCoreState(opts: { selectedSceneId?: string; selectedTrackId?: string; requiredRole?: string }): Promise<CurrentState> {
  let transitionRenderInProgress: boolean | undefined;
  try {
    const { isTransitionRenderInProgress } = await import('./transition-render-lock');
    transitionRenderInProgress = isTransitionRenderInProgress();
  } catch {
    // lock service unavailable (isolated tests) — leave undefined
  }
  const a = activeCoreDocument();
  const view = a ? coreCurrentState(a.doc, a.state) : null;
  const cur = getCurrentCoreProject();
  return {
    boundProject: view?.boundProject ?? (cur ? { id: cur.id, name: cur.name, activeSceneId: null } : null),
    scenes: view?.scenes ?? null,
    tracks: view?.tracks ?? null,
    engineReachable: view !== null,
    transitionRenderInProgress,
    ...(view ? { trackPluginCounts: view.trackPluginCounts, decks: view.decks } : {}),
    selectedSceneId: opts.selectedSceneId,
    selectedTrackId: opts.selectedTrackId,
    requiredRole: opts.requiredRole,
  };
}

/**
 * Build the ordered prerequisite chain for a tool. Returns `undefined` if
 * the tool has no declared prereqs in the generated graph (treat as "no
 * chain to paint" — the caller falls back to the existing remediation).
 */
export function getPrerequisiteChain(
  toolName: string,
  state: CurrentState,
  goal?: string
): PrerequisiteStep[] | undefined {
  void goal; // reserved for future per-goal hints; keep the signature stable
  const required = TOOL_PREREQUISITES[toolName];
  if (!required || required.length === 0) return undefined;
  return required.map((id) => materializeStep(id, state));
}

// ---------------------------------------------------------------------------
// materializeStep — id × state → PrerequisiteStep
// ---------------------------------------------------------------------------

/**
 * Build a `PrerequisiteStep` for a single `PrereqId` against the current
 * state. Pure function: no I/O, no caching, no side effects.
 *
 * Extending: add a `case` for the new id in the switch below. Status logic
 * is the only place where "is this satisfied right now?" lives.
 */
export function materializeStep(id: PrereqId, state: CurrentState): PrerequisiteStep {
  switch (id) {
    case 'project_bound':
      return state.boundProject
        ? {
            id,
            status: 'satisfied',
            description: 'A bound project',
            observed: state.boundProject.name,
            cli: `# already done — bound to '${state.boundProject.name}'`,
            mcp: { tool: 'project_get_status', args: {} },
          }
        : {
            id,
            status: 'missing',
            description: 'A bound project',
            observed: 'no project bound',
            cli: 'sas run create_project -p name="My Set"',
            mcp: { tool: 'create_project', args: { name: 'My Set' } },
          };

    case 'scene_active': {
      if (!state.boundProject) {
        return {
          id,
          status: 'missing',
          description: 'An active scene',
          observed: 'no project bound (cannot have an active scene)',
          cli: 'sas scene create "Verse"',
          mcp: { tool: 'scene_create', args: { name: 'Verse' } },
        };
      }
      const activeId = state.boundProject.activeSceneId;
      if (!activeId) {
        return {
          id,
          status: 'missing',
          description: 'An active scene',
          observed: 'no active scene',
          cli: 'sas scene create "Verse"',
          mcp: { tool: 'scene_create', args: { name: 'Verse' } },
        };
      }
      const match = state.scenes?.find((s) => s.id === activeId);
      const label = match?.name ?? activeId;
      return {
        id,
        status: 'satisfied',
        description: 'An active scene',
        observed: label,
        cli: `# already done — active scene '${label}'`,
        mcp: { tool: 'scene_activate', args: { sceneId: activeId } },
      };
    }

    case 'scene_exists': {
      const selector = state.selectedSceneId;
      if (!selector) {
        // No specific selector provided — interpret as "any scene exists".
        const have = (state.scenes?.length ?? 0) > 0;
        return have
          ? {
              id,
              status: 'satisfied',
              description: 'At least one scene',
              observed: `${state.scenes!.length} scene(s)`,
              cli: 'sas scene list',
              mcp: { tool: 'scene_get_all', args: {} },
            }
          : {
              id,
              status: 'missing',
              description: 'A scene',
              observed: 'no scenes in project',
              cli: 'sas scene create "Verse"',
              mcp: { tool: 'scene_create', args: { name: 'Verse' } },
            };
      }
      const match = state.scenes?.find(
        (s) => s.id === selector || s.name === selector
      );
      return match
        ? {
            id,
            status: 'satisfied',
            description: `Scene '${selector}'`,
            observed: match.name,
            cli: `# already exists — scene '${match.name}'`,
            mcp: { tool: 'scene_find_by_name', args: { name: match.name } },
          }
        : {
            id,
            status: 'missing',
            description: `Scene '${selector}'`,
            observed: `'${selector}' did not resolve`,
            cli: `sas scene create "${selector}"`,
            mcp: { tool: 'scene_create', args: { name: selector } },
          };
    }

    case 'track_exists': {
      const haveAny = (state.tracks?.length ?? 0) > 0;
      if (!haveAny) {
        return {
          id,
          status: 'missing',
          description: 'A track in the active scene',
          observed: 'no tracks',
          cli: 'sas run dsl_track_create -p name=Bass -p role=bass',
          mcp: { tool: 'dsl_track_create', args: { name: 'Bass', role: 'bass' } },
        };
      }
      const selector = state.selectedTrackId;
      if (selector) {
        const match = state.tracks!.find(
          (t) => t.id === selector || t.name === selector
        );
        return match
          ? {
              id,
              status: 'satisfied',
              description: `Track '${selector}'`,
              observed: match.name,
              cli: `# already exists — track '${match.name}'`,
              mcp: { tool: 'dsl_list_tracks', args: {} },
            }
          : {
              id,
              status: 'missing',
              description: `Track '${selector}'`,
              observed: `'${selector}' did not resolve`,
              cli: `sas run dsl_track_create -p name=${selector} -p role=bass`,
              mcp: { tool: 'dsl_track_create', args: { name: selector, role: 'bass' } },
            };
      }
      return {
        id,
        status: 'satisfied',
        description: 'A track in the active scene',
        observed: `${state.tracks!.length} track(s)`,
        cli: 'sas run dsl_list_tracks',
        mcp: { tool: 'dsl_list_tracks', args: {} },
      };
    }

    case 'track_role': {
      const role = state.requiredRole;
      if (!role) {
        // Fallback when no role is specified — treat as "any track exists".
        return materializeStep('track_exists', state);
      }
      const match = state.tracks?.find(
        (t) => (t.role ?? '').toLowerCase() === role.toLowerCase()
      );
      return match
        ? {
            id,
            status: 'satisfied',
            description: `A track of role=${role}`,
            observed: `'${match.name}'`,
            cli: `# already exists — '${match.name}' is role=${role}`,
            mcp: { tool: 'dsl_list_tracks', args: {} },
          }
        : {
            id,
            status: 'missing',
            description: `A track of role=${role}`,
            observed: `no role=${role} track`,
            cli: `sas run dsl_track_create -p name=${capitalize(role)} -p role=${role}`,
            mcp: { tool: 'dsl_track_create', args: { name: capitalize(role), role } },
          };
    }

    case 'engine_running': {
      return state.engineReachable
        ? {
            id,
            status: 'satisfied',
            description: 'Audio engine reachable',
            observed: 'engine responding',
            cli: 'sas engine status',
            mcp: { tool: 'project_get_status', args: {} },
          }
        : {
            id,
            status: 'missing',
            description: 'Audio engine reachable',
            observed: 'engine not responding',
            cli: 'sas engine status',
            mcp: { tool: 'project_get_status', args: {} },
          };
    }

    case 'sample_in_lib': {
      // No live snapshot of the sample library is maintained on `state`.
      // Surface as a hint rather than a hard miss — agents can act on it
      // even when we can't compute satisfaction.
      return {
        id,
        status: 'optional',
        description: 'A matching sample in the library',
        observed: 'sample-library state not collected',
        cli: 'sas sample search <keyword>',
        mcp: { tool: 'search_samples', args: { query: '<keyword>' } },
      };
    }

    case 'transition_exists': {
      const list = state.transitions;
      if (list === undefined) {
        return {
          id,
          status: 'optional',
          description: 'A transition exists between two scenes',
          observed: 'transition list not collected',
          cli: 'sas run scene_get_all',
          mcp: { tool: 'scene_get_all', args: {} },
        };
      }
      const selector = state.selectedTransitionId;
      if (selector) {
        const match = list.find(
          (t) => t.id === selector ||
                 `${t.fromName ?? t.fromSceneId}→${t.toName ?? t.toSceneId}` === selector
        );
        return match
          ? {
              id,
              status: 'satisfied',
              description: `Transition '${selector}'`,
              observed: `${match.fromName ?? match.fromSceneId} → ${match.toName ?? match.toSceneId}`,
              cli: '# already exists',
              mcp: { tool: 'scene_get_all', args: {} },
            }
          : {
              id,
              status: 'missing',
              description: `Transition '${selector}'`,
              observed: `'${selector}' did not resolve`,
              cli: 'sas run create_transition_scene -p fromScene=<a> -p toScene=<b>',
              mcp: { tool: 'create_transition_scene', args: { fromScene: '<a>', toScene: '<b>' } },
            };
      }
      return list.length > 0
        ? {
            id,
            status: 'satisfied',
            description: 'A transition exists',
            observed: `${list.length} transition(s)`,
            cli: 'sas run scene_get_all',
            mcp: { tool: 'scene_get_all', args: {} },
          }
        : {
            id,
            status: 'missing',
            description: 'A transition between two scenes',
            observed: 'no transitions in project',
            cli: 'sas run create_transition_scene -p fromScene=<a> -p toScene=<b>',
            mcp: { tool: 'create_transition_scene', args: { fromScene: '<a>', toScene: '<b>' } },
          };
    }

    case 'transition_not_rendering': {
      if (state.transitionRenderInProgress === undefined) {
        return {
          id,
          status: 'optional',
          description: 'No transition render in progress',
          observed: 'render-lock state not collected',
          cli: '# best-effort — proceed cautiously',
          mcp: { tool: 'project_get_status', args: {} },
        };
      }
      return state.transitionRenderInProgress
        ? {
            id,
            status: 'missing',
            description: 'No transition render in progress',
            observed: 'a transition render is currently running',
            cli: 'sas run list_jobs -p status=running',
            mcp: { tool: 'list_jobs', args: { status: 'running' } },
          }
        : {
            id,
            status: 'satisfied',
            description: 'No transition render in progress',
            observed: 'render lock free',
            cli: '# already free',
            mcp: { tool: 'project_get_status', args: {} },
          };
    }

    case 'track_has_plugin': {
      const map = state.trackPluginCounts;
      const selector = state.selectedTrackId;
      if (map === undefined) {
        return {
          id,
          status: 'optional',
          description: 'Track has at least one plugin in its rack',
          observed: 'plugin counts not collected',
          cli: 'sas inspect track <id>',
          mcp: { tool: 'sas_inspect_track', args: {} },
        };
      }
      if (!selector) {
        const anyHas = Object.values(map).some((n) => n > 0);
        return anyHas
          ? {
              id,
              status: 'satisfied',
              description: 'A track with at least one plugin',
              observed: `${Object.values(map).filter((n) => n > 0).length} track(s) have plugins`,
              cli: 'sas inspect project',
              mcp: { tool: 'sas_inspect_project', args: {} },
            }
          : {
              id,
              status: 'missing',
              description: 'A track with at least one plugin',
              observed: 'no tracks have plugins yet',
              cli: 'sas run dsl_load_fx_chain -p trackId=<id>',
              mcp: { tool: 'dsl_load_fx_chain', args: {} },
            };
      }
      const count = map[selector] ?? 0;
      return count > 0
        ? {
            id,
            status: 'satisfied',
            description: `Track '${selector}' has plugins`,
            observed: `${count} plugin(s)`,
            cli: `sas inspect track ${selector}`,
            mcp: { tool: 'sas_inspect_track', args: { trackId: selector } },
          }
        : {
            id,
            status: 'missing',
            description: `Track '${selector}' has at least one plugin`,
            observed: 'rack is empty',
            cli: `sas run dsl_load_fx_chain -p trackId=${selector}`,
            mcp: { tool: 'dsl_load_fx_chain', args: { trackId: selector } },
          };
    }

    case 'track_has_midi': {
      const map = state.trackMidiClipCounts;
      const selector = state.selectedTrackId;
      if (map === undefined) {
        return {
          id,
          status: 'optional',
          description: 'Track has at least one MIDI clip',
          observed: 'midi-clip counts not collected',
          cli: 'sas inspect track <id>',
          mcp: { tool: 'sas_inspect_track', args: {} },
        };
      }
      if (!selector) {
        const anyHas = Object.values(map).some((n) => n > 0);
        return anyHas
          ? {
              id,
              status: 'satisfied',
              description: 'A track with at least one MIDI clip',
              observed: `${Object.values(map).filter((n) => n > 0).length} track(s) have MIDI`,
              cli: 'sas inspect project',
              mcp: { tool: 'sas_inspect_project', args: {} },
            }
          : {
              id,
              status: 'missing',
              description: 'A track with at least one MIDI clip',
              observed: 'no MIDI yet',
              cli: 'sas run dsl_generate_midi -p trackId=<id> -p prompt=<style>',
              mcp: { tool: 'dsl_generate_midi', args: {} },
            };
      }
      const count = map[selector] ?? 0;
      return count > 0
        ? {
            id,
            status: 'satisfied',
            description: `Track '${selector}' has MIDI`,
            observed: `${count} clip(s)`,
            cli: `sas inspect track ${selector}`,
            mcp: { tool: 'sas_inspect_track', args: { trackId: selector } },
          }
        : {
            id,
            status: 'missing',
            description: `Track '${selector}' has at least one MIDI clip`,
            observed: 'no MIDI yet',
            cli: `sas run dsl_generate_midi -p trackId=${selector} -p prompt=<style>`,
            mcp: { tool: 'dsl_generate_midi', args: { trackId: selector } },
          };
    }

    case 'deck_has_clip': {
      const decks = state.decks;
      const selector = state.selectedDeckId;
      if (decks === undefined) {
        return {
          id,
          status: 'optional',
          description: 'Deck has a scene or transition loaded',
          observed: 'deck state not collected',
          cli: 'sas inspect project',
          mcp: { tool: 'sas_inspect_project', args: {} },
        };
      }
      if (selector) {
        const d = decks[selector];
        if (!d) {
          return {
            id,
            status: 'missing',
            description: `Deck '${selector}' has a clip loaded`,
            observed: `deck '${selector}' is unknown`,
            cli: 'sas inspect project',
            mcp: { tool: 'sas_inspect_project', args: {} },
          };
        }
        return d.hasClip
          ? {
              id,
              status: 'satisfied',
              description: `Deck '${selector}' has a clip`,
              observed: `${d.clipKind ?? 'clip'} loaded`,
              cli: `sas run dsl_play -p deckId=${selector}`,
              mcp: { tool: 'dsl_play', args: { deckId: selector } },
            }
          : {
              id,
              status: 'missing',
              description: `Deck '${selector}' has a clip loaded`,
              observed: 'deck is empty',
              cli: `sas run deck_load_scene -p deckId=${selector} -p sceneId=<id>`,
              mcp: { tool: 'deck_load_scene', args: { deckId: selector } },
            };
      }
      const anyLoaded = Object.values(decks).some((d) => d.hasClip);
      return anyLoaded
        ? {
            id,
            status: 'satisfied',
            description: 'A deck with a loaded clip',
            observed: 'at least one deck loaded',
            cli: 'sas run dsl_play',
            mcp: { tool: 'dsl_play', args: {} },
          }
        : {
            id,
            status: 'missing',
            description: 'A deck with a loaded clip',
            observed: 'no decks loaded',
            cli: 'sas run deck_load_scene -p deckId=loop-a -p sceneId=<id>',
            mcp: { tool: 'deck_load_scene', args: { deckId: 'loop-a' } },
          };
    }

    case 'plugin_enabled': {
      const map = state.enabledPlugins;
      const id_ = state.requiredPluginId;
      if (map === undefined) {
        return {
          id,
          status: 'optional',
          description: id_ ? `Plugin '${id_}' enabled` : 'Required plugin enabled',
          observed: 'plugin enablement not collected',
          cli: 'sas plugin list',
          mcp: { tool: 'plugin_list', args: {} },
        };
      }
      if (!id_) {
        // No specific plugin asked for — treat as "any plugin enabled".
        const anyOn = Object.values(map).some(Boolean);
        return anyOn
          ? {
              id,
              status: 'satisfied',
              description: 'At least one plugin enabled',
              observed: `${Object.values(map).filter(Boolean).length} enabled`,
              cli: 'sas plugin list',
              mcp: { tool: 'plugin_list', args: {} },
            }
          : {
              id,
              status: 'missing',
              description: 'A plugin enabled',
              observed: 'no plugins enabled',
              cli: 'sas plugin enable <id>',
              mcp: { tool: 'plugin_enable', args: {} },
            };
      }
      return map[id_]
        ? {
            id,
            status: 'satisfied',
            description: `Plugin '${id_}' enabled`,
            observed: 'enabled',
            cli: '# already enabled',
            mcp: { tool: 'plugin_list', args: {} },
          }
        : {
            id,
            status: 'missing',
            description: `Plugin '${id_}' enabled`,
            observed: id_ in map ? 'disabled' : 'not installed',
            cli: `sas plugin enable ${id_}`,
            mcp: { tool: 'plugin_enable', args: { pluginId: id_ } },
          };
    }

    case 'sample_lib_indexed': {
      const s = state.sampleLibState;
      if (s === undefined || s === 'unknown') {
        return {
          id,
          status: 'optional',
          description: 'Sample library indexed',
          observed: 'index state not collected',
          cli: 'sas run library_sync',
          mcp: { tool: 'library_sync', args: {} },
        };
      }
      return s === 'indexed'
        ? {
            id,
            status: 'satisfied',
            description: 'Sample library indexed',
            observed: 'library indexed',
            cli: 'sas sample search <keyword>',
            mcp: { tool: 'search_samples', args: { query: '<keyword>' } },
          }
        : {
            id,
            status: 'missing',
            description: 'Sample library indexed',
            observed: 'library is empty',
            cli: 'sas sample import <path>',
            mcp: { tool: 'import_samples', args: {} },
          };
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function capitalize(s: string): string {
  return s.length === 0 ? s : s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Re-export the canonical id ordering used by the AST walker when emitting
 * the generated graph. Kept here so consumers (and tests) can validate
 * head→leaf order without depending on the generator script.
 */
export const PREREQ_ORDER: readonly PrereqId[] = [
  'engine_running',
  'project_bound',
  'plugin_enabled',
  'sample_lib_indexed',
  'scene_active',
  'scene_exists',
  'transition_exists',
  'transition_not_rendering',
  'deck_has_clip',
  'track_exists',
  'track_role',
  'track_has_plugin',
  'track_has_midi',
  'sample_in_lib',
];

/**
 * Stable status badge for renderers (`'✓' | '✗' | '○'`). Kept in this file
 * so both CLI and HTTP renderings stay in sync.
 */
export function statusBadge(status: PrereqStatus): string {
  switch (status) {
    case 'satisfied':
      return '✓';
    case 'missing':
      return '✗';
    case 'optional':
      return '○';
  }
}
