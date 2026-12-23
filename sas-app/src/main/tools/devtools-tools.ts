/**
 * Devtools tools — Phase 7 of the CLI/PI-Agent coverage plan.
 *
 * Surfaces:
 *   logs_query                 — read tail of renderer-logs.ndjson with optional grep/tag filters
 *   pi_ai_export_conversation  — dump current PI-Agent chat history as JSON
 *
 * These are diagnostic tools — they let an agent debug "what just
 * happened" without leaving the CLI. Both are read-only.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import { getConsistentUserDataPath, rendererLogPathUnder } from '../../shared/paths';
import type {
  OperationResult,
  ToolDefinition,
} from '../../shared/types/tool-registry.types';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';

// ---------------------------------------------------------------------------
// logs_query
// ---------------------------------------------------------------------------

export const logs_query: ToolDefinition = {
  name: 'logs_query',
  // S-509 F3 (r3, N4): reads <userData>/renderer-logs.ndjson only (machine state); never gated by a project transition.
  readOnly: true,
  deferLoading: true,
  cli: {
    command: 'logs',
    examples: [
      'sas logs_query --tail 50',
      'sas logs_query --tag TRACK_FILTERING',
      'sas logs_query --level error --tail 20',
    ],
  },
  description: `Read the tail of the renderer-logs.ndjson file with optional filters.

NDJSON shape: one JSON object per line, with fields {src, level, ts, tag?, args}. Useful when an agent needs to debug "what did the UI just do?" without a separate viewer.

WHEN TO USE: After a UI-driven flow that the agent didn't observe directly ("the user said the track disappeared — show me the renderer log around that time"). Combine with --tag to filter to a specific subsystem.
WHEN NOT TO USE: For main-process debugging, the equivalent log is output.log in the project root — not yet wrapped here. For domain events live, use 'sas events stream' (already in core CLI).
INPUTS: tail=<int> (default 50, max 500); tag="<string>" (optional, filters to entries with this tag); level="error|warn|info|debug" (optional).
OUTPUTS: success → { changes: { entries: [...] } }. Failure → fs_path_invalid when the log file is missing.
PREREQUISITES: none — diagnostic, doesn't require a project.`,
  scope: 'project',
  inputSchema: {
    type: 'object',
    properties: {
      tail: { type: 'number', description: 'How many lines to read (default 50, max 500)' },
      tag: { type: 'string', description: 'Filter entries by tag' },
      level: {
        type: 'string',
        description: 'Filter entries by log level',
        enum: ['error', 'warn', 'info', 'debug'],
      },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'logs_query';
    const tail = Math.min(
      Math.max(Number(params.tail ?? 50), 1),
      500,
    );
    const tag = typeof params.tag === 'string' ? params.tag : undefined;
    const level = typeof params.level === 'string' ? params.level : undefined;

    // #591 census: the folder the renderer log is WRITTEN to (index.ts: getConsistentUserDataPath), not Electron's
    // userData, which a dev launch names `Electron` (the log was never found there).
    const userData = getConsistentUserDataPath();
    const logPath = rendererLogPathUnder(os.homedir(), userData);

    let raw: string;
    try {
      raw = await fs.readFile(logPath, 'utf8');
    } catch (err) {
      const remediation = mkRemediation('fs_path_invalid', {
        reason: `Renderer log file not found at ${logPath}.`,
        fix: 'Make sure the app has run at least once and emitted a renderer log.',
      });
      return {
        success: false,
        action,
        message: 'Renderer log not found',
        error: err instanceof Error ? err.message : String(err),
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    const lines = raw.split('\n').filter((l) => l.trim().length > 0);
    const tailed = lines.slice(-tail);
    const entries: Array<Record<string, unknown>> = [];
    for (const line of tailed) {
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        if (tag && obj.tag !== tag) continue;
        if (level && obj.level !== level) continue;
        entries.push(obj);
      } catch {
        // Skip malformed lines — keep the rest readable.
      }
    }

    return {
      success: true,
      action,
      message: `Returned ${entries.length} log entries`,
      changes: { entries, sourcePath: logPath },
    };
  },
};

// ---------------------------------------------------------------------------
// pi_ai_export_conversation
// ---------------------------------------------------------------------------

const CHAT_PANEL = '@signalsandsorcery/chat-panel';
/** The chat panel's own key for a project's conversation (sas-chat-plugin conversation-store.ts). */
const CONVERSATION_KEY = 'chat.conversation.v1';

export const pi_ai_export_conversation: ToolDefinition = {
  name: 'pi_ai_export_conversation',
  deferLoading: true,
  cli: {
    command: 'pi-ai export',
    examples: ['sas pi_ai_export_conversation'],
  },
  description: `Export the open project's chat history as JSON.

The conversation belongs to the open project: this reads what the chat panel has saved in it.

WHEN TO USE: User asks for the chat history ("show me what we talked about", "export the conversation"). Also useful for friction-baseline diffs — you can see exactly what the user said when something went wrong.
WHEN NOT TO USE: For per-tool execution history, use sas_inspect_history (it tracks ToolRegistry calls, not chat turns).
INPUTS: none.
OUTPUTS: success → { changes: { messages: [{ role, parts }], savedAt } }, with an empty list when this project has no chat history. Failure → 'chat_history_unreadable' when the chat panel is off.
PREREQUISITES: project_bound.`,
  scope: 'project',
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const action = 'pi_ai_export_conversation';
    let saved: { contents?: unknown; savedAt?: unknown } | null;
    try {
      const { invokePluginHostMethod } = await import('../ipc-plugin-host');
      saved = (await invokePluginHostMethod(CHAT_PANEL, 'getProjectData', [CONVERSATION_KEY], undefined)) as typeof saved;
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return { success: false, action, message: `The chat history could not be read: ${reason}`, error: 'chat_history_unreadable', remediation: mkRemediation('unknown', { reason, fix: 'Turn the chat panel on in Settings > Plugins and open the project, then try again.' }) };
    }
    const messages = Array.isArray(saved?.contents) ? (saved.contents as unknown[]) : [];
    return {
      success: true,
      action,
      message: messages.length === 0 ? 'This project has no chat history' : `Returned ${messages.length} chat message(s)`,
      changes: { messages, ...(typeof saved?.savedAt === 'number' ? { savedAt: saved.savedAt } : {}) },
    };
  },
};

export const devtoolsTools: ToolDefinition[] = [
  logs_query,
  pi_ai_export_conversation,
];
