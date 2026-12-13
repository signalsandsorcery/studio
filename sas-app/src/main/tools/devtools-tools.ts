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

export const pi_ai_export_conversation: ToolDefinition = {
  name: 'pi_ai_export_conversation',
  deferLoading: true,
  cli: {
    command: 'pi-ai export',
    examples: ['sas pi_ai_export_conversation'],
  },
  description: `Export the current PI-Agent chat history as JSON.

The PI-Agent's conversation lives in plugin_data under scope='global' for the @signalsandsorcery/chat-panel plugin. This tool reads that bag without going through the chat plugin itself, so it works even when the plugin is disabled.

WHEN TO USE: User asks for the chat history ("show me what we talked about", "export the conversation"). Also useful for friction-baseline diffs — you can see exactly what the user said when something went wrong.
WHEN NOT TO USE: For per-tool execution history, use sas_inspect_history (it tracks ToolRegistry calls, not chat turns).
INPUTS: none.
OUTPUTS: success → { changes: { messages: [...] } }. Failure → soft fall-through with empty list when the chat plugin has never been activated.
PREREQUISITES: project_bound.`,
  scope: 'project',
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const action = 'pi_ai_export_conversation';
    let messages: unknown[] = [];
    try {
      const mod = (await import(
        '../services/plugin-data-service'
      )) as {
        pluginDataService?: {
          read?: (
            pluginId: string,
            scope: 'global' | 'project' | 'scene',
            scopeId: string,
            key: string,
          ) => Promise<unknown>;
        };
      };
      const svc = mod.pluginDataService;
      if (svc?.read) {
        const data = await svc.read(
          '@signalsandsorcery/chat-panel',
          'global',
          '',
          'conversation',
        );
        if (Array.isArray(data)) messages = data;
      }
    } catch {
      // Plugin data service not available — return empty history.
    }
    return {
      success: true,
      action,
      message: `Returned ${messages.length} chat message(s)`,
      changes: { messages },
    };
  },
};

export const devtoolsTools: ToolDefinition[] = [
  logs_query,
  pi_ai_export_conversation,
];
