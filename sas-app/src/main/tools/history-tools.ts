/**
 * History tools: the project's one undo history.
 *
 *   sas_history_list — the undo and redo steps, newest first
 *   user_undo        — undo the newest step (the same stack as Cmd/Ctrl+Z)
 *   user_redo        — redo it
 *
 * The named checkpoint tools are retired (RETIRED_TOOLS in tool-core-classification.ts).
 */

import type {
  ToolDefinition,
  OperationResult,
} from '../../shared/types/tool-registry.types';
import { listCheckpoints } from '../services/checkpoint-service';
import { requireProjectAsync } from './lib/prerequisites';
import { makeDomainEvent } from '../../shared/types/domain-events';

export const sas_history_list: ToolDefinition = {
  name: 'sas_history_list',
  cli: {
    command: 'history list',
    examples: ['sas history list', 'sas history list --limit 5'],
  },
  description: `List the project's one undo history (history = undo steps newest first, history[0] is what user_undo undoes; redo = the redo steps; max 16 per side).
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

// -----------------------------------------------------------------------------
// user_undo / user_redo — the USER'S Cmd-Z stack (Tier-B 4 undo bridge).
//
// Two reversibility systems coexist by design (see undo-service.ts header):
//   - user_undo/redo = the fine-grained per-operation stack behind Cmd/Ctrl+Z
//     (delete track/scene, regenerate MIDI, clear track — USER-initiated
//     destructive edits).
// On a project made with the new engine there is ONE undo history over every actor (ADR 0006 Q10; D-679 "Undo only
// for now").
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
  sas_history_list,
  user_undo,
  user_redo,
];
