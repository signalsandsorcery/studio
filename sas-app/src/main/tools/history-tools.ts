/**
 * History tools — explicit user-driven reversibility.
 *
 * These wrap `checkpoint-service` for the agent. Most plans auto-create
 * checkpoints during `sas_apply_plan`; these tools give the user / agent
 * direct control to checkpoint manually, list, undo, or prune.
 *
 *   sas_history_checkpoint — manual snapshot
 *   sas_history_undo       — restore to a named checkpoint
 *   sas_history_list       — list newest-first
 *   sas_history_prune      — drop expired (or all old) checkpoints
 *   sas_history_delete     — drop one named checkpoint
 *
 * `redo` is intentionally not yet exposed — it requires snapshotting
 * post-undo state. Phase 6 candidate.
 */

import type {
  ToolDefinition,
  OperationResult,
} from '../../shared/types/tool-registry.types';
import {
  createCheckpoint,
  restoreCheckpoint,
  listCheckpoints,
  pruneExpired,
  deleteCheckpoint,
} from '../services/checkpoint-service';
import { requireProjectAsync } from './lib/prerequisites';
import { makeDomainEvent } from '../../shared/types/domain-events';

export const sas_history_checkpoint: ToolDefinition = {
  name: 'sas_history_checkpoint',
  cli: {
    command: 'history checkpoint',
    examples: [
      'sas history checkpoint pre-mix',
      'sas history checkpoint v1 --notes "before re-arranging"',
    ],
  },
  description: `Manually create a named checkpoint of the current project state.
Captures DB rows + engine surface state — restorable via sas_history_undo.

WHEN TO USE: Before any risky agent-driven mutation that didn't go through
sas_apply_plan (which auto-checkpoints). Cheap (sub-second).
INPUTS: name (string, required, unique per project), notes (string, optional).
OUTPUTS: { changes: { checkpoint } } — the checkpoint row.`,
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Unique label for this checkpoint within the project' },
      notes: { type: 'string', description: 'Optional free-form annotation' },
    },
    required: ['name'],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('sas_history_checkpoint');
    if (!projectCheck.ok) return projectCheck.errorResult;

    const name = (params.name as string | undefined)?.trim();
    if (!name) {
      return {
        success: false,
        action: 'sas_history_checkpoint',
        message: 'Checkpoint name is required',
        error: 'missing_required_fields',
        suggestion: 'Pass name="my-checkpoint"',
      };
    }
    const r = await createCheckpoint({
      name,
      createdBy: 'cli',
      notes: params.notes as string | undefined,
    });
    if (!r.ok) {
      return {
        success: false,
        action: 'sas_history_checkpoint',
        message: r.error,
        error: r.code,
        suggestion:
          r.code === 'name_collision'
            ? `Pick a different name. Existing: ${listCheckpoints({ limit: 10 }).map((c) => c.name).join(', ')}`
            : undefined,
      };
    }
    return {
      success: true,
      action: 'sas_history_checkpoint',
      message: `Saved checkpoint '${name}'`,
      changes: { checkpoint: r.checkpoint },
    };
  },
};

export const sas_history_undo: ToolDefinition = {
  name: 'sas_history_undo',
  cli: {
    command: 'history undo',
    examples: ['sas history undo pre-mix'],
  },
  description: `Restore the project to a named checkpoint. Atomic — DB rows
replace inside one transaction; engine state reapplied after commit.

WHEN TO USE: User says "undo that", or the agent self-detects a regression
after an apply. Render cache is content-addressable and survives undo
independently — cached audio for the restored state remains valid.
INPUTS: name (string, required).
OUTPUTS: { changes: { restored: { id, name, created_at } } }`,
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Name of the checkpoint to restore' },
    },
    required: ['name'],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('sas_history_undo');
    if (!projectCheck.ok) return projectCheck.errorResult;

    const name = (params.name as string | undefined)?.trim();
    if (!name) {
      return {
        success: false,
        action: 'sas_history_undo',
        message: 'Checkpoint name is required',
        error: 'missing_required_fields',
      };
    }
    const r = await restoreCheckpoint(name);
    if (!r.ok) {
      return {
        success: false,
        action: 'sas_history_undo',
        message: r.error,
        error: r.code,
        suggestion:
          r.code === 'not_found'
            ? `Available: ${listCheckpoints({ limit: 10 }).map((c) => c.name).join(', ') || '(none)'}`
            : undefined,
      };
    }
    return {
      success: true,
      action: 'sas_history_undo',
      message: `Restored checkpoint '${name}'`,
      changes: {
        restored: {
          id: r.checkpoint.id,
          name: r.checkpoint.name,
          created_at: r.checkpoint.created_at,
        },
      },
    };
  },
};

export const sas_history_list: ToolDefinition = {
  name: 'sas_history_list',
  cli: {
    command: 'history list',
    examples: ['sas history list', 'sas history list --limit 5'],
  },
  description: `List checkpoints for the current project, newest first.
On a project made with the new engine: its one undo history instead (history = undo steps newest first, history[0] is what user_undo undoes; redo = the redo steps; max 16 per side).
INPUTS: limit (number, optional, default=10, max=500).
OUTPUTS: { changes: { history: [...] } }`,
  inputSchema: {
    type: 'object',
    properties: {
      limit: { type: 'number' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('sas_history_list');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const list = listCheckpoints({
      limit: (params.limit as number | undefined) ?? 10,
    });
    return {
      success: true,
      action: 'sas_history_list',
      message: `${list.length} checkpoint(s)`,
      changes: { history: list },
    };
  },
};

export const sas_history_prune: ToolDefinition = {
  name: 'sas_history_prune',
  // Deletes checkpoints — removes the very undo safety net. Approval-gated.
  irreversible: true,
  cli: {
    command: 'history prune',
    examples: ['sas history prune'],
  },
  description: `Drop checkpoints whose expires_at has passed. Safe to call
periodically.
INPUTS: (none)
OUTPUTS: { changes: { removed: number } }`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const r = pruneExpired();
    return {
      success: true,
      action: 'sas_history_prune',
      message: `Removed ${r.removed} expired checkpoint(s)`,
      changes: { removed: r.removed },
    };
  },
};

export const sas_history_delete: ToolDefinition = {
  name: 'sas_history_delete',
  // Deletes a checkpoint — removes part of the undo safety net. Approval-gated.
  irreversible: true,
  cli: {
    command: 'history delete',
    examples: ['sas history delete pre-mix'],
  },
  description: `Delete a single named checkpoint. Use sparingly — checkpoints
are an undo safety net.
INPUTS: name (string, required).
OUTPUTS: { changes: { removed: bool } }`,
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string' },
    },
    required: ['name'],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('sas_history_delete');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const name = (params.name as string | undefined)?.trim();
    if (!name) {
      return {
        success: false,
        action: 'sas_history_delete',
        message: 'Checkpoint name is required',
        error: 'missing_required_fields',
      };
    }
    const r = deleteCheckpoint(name);
    return {
      success: true,
      action: 'sas_history_delete',
      message: r.removed
        ? `Removed checkpoint '${name}'`
        : `No checkpoint named '${name}'`,
      changes: { removed: r.removed },
    };
  },
};


// -----------------------------------------------------------------------------
// user_undo / user_redo — the USER'S Cmd-Z stack (Tier-B 4 undo bridge).
//
// Two reversibility systems coexist by design (see undo-service.ts header):
//   - sas_history_* = whole-project NAMED checkpoints for agent/plan work.
//   - user_undo/redo = the fine-grained per-operation stack behind Cmd/Ctrl+Z
//     (delete track/scene, regenerate MIDI, clear track — USER-initiated
//     destructive edits).
// Before this bridge, "undo that" failed whenever "that" was something the
// user did by hand — the agent could only restore its own checkpoints.
// On a project made with the new engine there is ONE undo history over every actor (ADR 0006 Q10; D-679 "Undo only
// for now"): sas_history_undo is refused there, so user_undo's words never send the agent to it.
// -----------------------------------------------------------------------------

export const user_undo: ToolDefinition = {
  name: 'user_undo',
  deferLoading: true,
  emits: ['undo:applied'],
  cli: {
    command: 'undo',
    examples: ['sas run user_undo'],
  },
  description: `Undo the most recent edit — the same stack as Cmd/Ctrl+Z. On a project made with the new engine this is the project's one undo history: every edit lands on it, the user's and yours alike (sas_history_list shows the steps; history[0] is what this undoes). Playback-safe.

WHEN TO USE: "undo that" / "bring back the track I just deleted" / roll back the change you just made. Check the result's label to narrate what was restored.
WHEN NOT TO USE: Inside an agent run (a plan in progress) undo is refused: make the inverse edit with the tool that made the change. To re-apply after an undo, use user_redo.
INPUTS: none.
OUTPUTS: success → { changes: { label, op, canUndo, canRedo } } (label = what was undone). Failure → { error: 'nothing_to_undo' } with a suggestion (the stack is empty or fully unwound).`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const action = 'user_undo';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const { undo } = await import('../services/undo-service');
    const res = await undo();
    if (!res.ok) {
      return {
        success: false,
        action,
        message:
          res.error === 'nothing_to_undo'
            ? 'Nothing to undo — the user-edit stack is empty'
            : `Undo failed: ${res.error ?? 'unknown'}`,
        error: res.error ?? 'undo failed',
        suggestion:
          res.error === 'nothing_to_undo'
            ? 'Nothing is left on the undo history (sas_history_list shows it). To change something back now, make the inverse edit with the tool that made it.'
            : 'Re-inspect state (sas_inspect_project) before retrying.',
      };
    }
    return {
      success: true,
      action,
      message: `Undid: ${res.label ?? res.op ?? 'last user edit'}`,
      changes: { label: res.label, op: res.op, canUndo: res.canUndo, canRedo: res.canRedo },
      events: [
        makeDomainEvent('undo:applied', { direction: 'undo', label: res.label }),
      ],
      nextSteps: res.canRedo
        ? [
            {
              description: 'Changed your mind — re-apply it',
              cli: 'sas run user_redo',
              mcp: { tool: 'user_redo', args: {} },
              priority: 'secondary',
            },
          ]
        : undefined,
    };
  },
};

export const user_redo: ToolDefinition = {
  name: 'user_redo',
  deferLoading: true,
  emits: ['undo:applied'],
  cli: {
    command: 'redo',
    examples: ['sas run user_redo'],
  },
  description: `Re-apply the user edit most recently reverted by user_undo (or the UI's Cmd/Ctrl+Shift+Z). Same stack, opposite direction.

WHEN TO USE: "actually, redo that" after an undo — yours via user_undo or the user's own keyboard undo.
WHEN NOT TO USE: Agent-checkpoint restores have no redo — re-apply by re-running the original tools. A new destructive user edit truncates the redo tail (nothing to redo afterwards).
INPUTS: none.
OUTPUTS: success → { changes: { label, op, canUndo, canRedo } }. Failure → { error: 'nothing_to_redo' } with a suggestion.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const action = 'user_redo';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const { redo } = await import('../services/undo-service');
    const res = await redo();
    if (!res.ok) {
      return {
        success: false,
        action,
        message:
          res.error === 'nothing_to_redo'
            ? 'Nothing to redo'
            : `Redo failed: ${res.error ?? 'unknown'}`,
        error: res.error ?? 'redo failed',
        suggestion:
          'Redo only re-applies edits reverted by undo; a new destructive edit clears the redo tail.',
      };
    }
    return {
      success: true,
      action,
      message: `Redid: ${res.label ?? res.op ?? 'last undone edit'}`,
      changes: { label: res.label, op: res.op, canUndo: res.canUndo, canRedo: res.canRedo },
      events: [
        makeDomainEvent('undo:applied', { direction: 'redo', label: res.label }),
      ],
    };
  },
};

export const historyTools: ToolDefinition[] = [
  sas_history_checkpoint,
  sas_history_undo,
  sas_history_list,
  sas_history_prune,
  sas_history_delete,
  user_undo,
  user_redo,
];
