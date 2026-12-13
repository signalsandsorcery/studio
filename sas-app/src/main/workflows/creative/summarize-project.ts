import { formatProjectSummary } from '../../services/project-summary-format';
/**
 * summarize_project — read-only prose summary the agent can paste into
 * a conversation. Phase 5C composite (read-only, no plan loop).
 *
 * Aggregates the project / scene / track inventory + musical context +
 * recent checkpoint history into a 1–3-paragraph summary tuned for two
 * verbosity modes:
 *
 *   - `concise`  → one paragraph, headline-style. Default.
 *   - `detailed` → multi-paragraph; per-scene track roster and roles.
 *
 * Distinct from `sas_inspect_project` (structured JSON for tool chaining)
 * — this one shapes the same data into prose for human-friendly output.
 *
 * Implementation note: pure aggregation over the existing inspect plumbing.
 * No engine RPC beyond what `gatherCurrentState` already does.
 */

import type {
  ToolDefinition,
  OperationResult,
} from '../../../shared/types/tool-registry.types';
import { gatherCurrentState } from '../../services/prerequisite-graph';
import { listCheckpoints } from '../../services/checkpoint-service';
import { projectBindingService } from '../../../music-engine/services/project-binding-service';
import { requireProjectAsync } from '../../tools/lib/prerequisites';
import {
  startTrace,
  recordNote,
  endTrace,
} from '../../services/agent-trace-recorder';

export type SummarizeVerbosity = 'concise' | 'detailed';

export interface LegacySummarizeProjectChanges {
  /** Free-form prose suitable for paste-into-conversation. */
  summary: string;
  /** Verbosity actually rendered (after defaulting). */
  verbosity: SummarizeVerbosity;
  /** Counts so the agent can branch on emptiness without re-parsing prose. */
  counts: {
    scenes: number;
    tracks: number;
    checkpoints: number;
  };
}

export interface CoreSummarizeProjectChanges {
  summary: string; verbosity: SummarizeVerbosity;
  counts: { scenes: number; tracks: number; checkpoints?: never };
  checkpointHistory: { available: false; reason: 'unsupported' };
}
export type SummarizeProjectChanges = LegacySummarizeProjectChanges | CoreSummarizeProjectChanges;

// ---------------------------------------------------------------------------
// Public workflow function — composable from other tools/tests.
// ---------------------------------------------------------------------------

export interface SummarizeProjectOptions {
  verbosity?: SummarizeVerbosity;
}

export async function summarizeProjectWorkflow(
  opts: SummarizeProjectOptions = {}
): Promise<{ ok: true; data: LegacySummarizeProjectChanges } | { ok: false; error: string }> {
  const project = projectBindingService.getCurrentProject();
  if (!project) {
    return { ok: false, error: 'No project is bound — open or create one first.' };
  }

  const verbosity: SummarizeVerbosity = opts.verbosity ?? 'concise';

  // Phase 5D — opt-in trace recording. Read-only flow; just bracket
  // run_started ↔ run_ended around the gather + format work.
  const trace = startTrace({
    intent: 'summarize project',
    tool: 'summarize_project',
    source: 'workflow',
    context: { verbosity, projectId: project.id, projectName: project.name },
  });

  const state = await gatherCurrentState();
  const checkpoints = listCheckpoints({ limit: 5 });

  const sceneCount = (state.scenes ?? []).length;
  const trackCount = (state.tracks ?? []).length;
  const summary = formatProjectSummary({ project, state, checkpoints, verbosity });

  recordNote(trace, {
    counts: { scenes: sceneCount, tracks: trackCount, checkpoints: checkpoints.length },
    verbosity,
  });
  endTrace(trace, { ok: true });

  return {
    ok: true,
    data: {
      summary,
      verbosity,
      counts: {
        scenes: sceneCount,
        tracks: trackCount,
        checkpoints: checkpoints.length,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// ToolDefinition (registered with ToolRegistry)
// ---------------------------------------------------------------------------

export const summarize_project: ToolDefinition = {
  name: 'summarize_project',
  cli: {
    command: 'summarize project',
    examples: [
      'sas summarize project',
      'sas summarize project --verbosity detailed',
    ],
  },
  description: `Free-text summary of the current project — scene + track inventory,
active scene, tempo, and recent checkpoints on legacy projects. Core reports checkpointHistory unavailable and omits counts.checkpoints. Suitable for paste-into-conversation
output. Read-only; never mutates.

WHEN TO USE: When the user (or you) asks "what does this project look like?" or
needs a one-shot situational summary before deciding what to do next. Faster than
sas_inspect_project for output where you want prose instead of structured JSON.
WHEN NOT TO USE: For programmatic chaining — use sas_inspect_project so you get
typed JSON. Don't call summarize_project in tight loops; it's meant for narration.
INPUTS: verbosity="concise"|"detailed" (string, optional, default=concise).
OUTPUTS: { changes: { summary, verbosity, counts: { scenes, tracks, checkpoints } } }`,
  scope: 'project',
  inputSchema: {
    type: 'object',
    properties: {
      verbosity: {
        type: 'string',
        description: "'concise' (default) or 'detailed'.",
      },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('summarize_project');
    if (!projectCheck.ok) return projectCheck.errorResult;

    const verbosity = parseVerbosity(params.verbosity);
    const result = await summarizeProjectWorkflow({ verbosity });
    if (!result.ok) {
      return {
        success: false,
        action: 'summarize_project',
        message: result.error,
        error: result.error,
      };
    }

    return {
      success: true,
      action: 'summarize_project',
      message: result.data.summary,
      changes: { ...result.data },
    };
  },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseVerbosity(raw: unknown): SummarizeVerbosity { return raw === 'detailed' ? 'detailed' : 'concise'; }
