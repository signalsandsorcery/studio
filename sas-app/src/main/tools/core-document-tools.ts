/**
 * S-487 (L5 slice S4, doc 12 §4 "Tools that change meaning"): the reads that replace `db_query` on core projects.
 *
 * Both are CORE-ONLY (tool-core-classification.ts `CORE_ONLY_TOOLS`): with no core project open they are hidden
 * from every listing and refused before their handler runs, so the legacy surface is unchanged. On a core project
 * the registry routes them to their core handlers (core/core-tool-handlers.ts); the handlers below only answer if
 * that routing were ever bypassed.
 */

import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { unsupportedInCoreResult } from './lib/core-tool-result';

function onlyOnCore(action: string): OperationResult {
  return unsupportedInCoreResult(action, 'it reads projects made with the new engine only');
}

export const project_document_read: ToolDefinition = {
  name: 'project_document_read',
  readOnly: true,
  deferLoading: true,
  cli: { command: 'project document', examples: ['sas run project_document_read', 'sas run project_document_read -p path=scene:<id>'] },
  description: `Read the open project's document as the new engine holds it (projects made with the new engine only).

WHEN TO USE: To see exactly what the project holds (scenes, tracks, mix, chains, chords, session) after a change, or one scene, track or MIDI clip by id. Replaces db_query on these projects: their truth is the project file, not the database.
INPUTS: path (optional): scene:<id>, track:<id> or clip:<id>. Omit for a summary (scenes, track ids, session); full=true for the whole document (past 256 KiB the summary comes back with truncated: true: read by path then).
OUTPUTS: success → { changes: { seq, committed, mode, readOnly, undo, project | scene | track | clip } }. Clip notes are in ticks (ticksPerQuarter 48000).`,
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'scene:<id>, track:<id> or clip:<id>; omit for a summary.' },
      full: { type: 'boolean', description: 'With no path: the whole document (past 256 KiB: the summary, truncated: true).' },
    },
    required: [],
  },
  async handler(): Promise<OperationResult> {
    return onlyOnCore('project_document_read');
  },
};

export const project_intent_log: ToolDefinition = {
  name: 'project_intent_log',
  readOnly: true,
  deferLoading: true,
  cli: { command: 'project intents', examples: ['sas run project_intent_log', 'sas run project_intent_log -p fromSeq=1 -p limit=100'] },
  description: `List the changes the new engine logged for the open project (projects made with the new engine only): who made each one (app, agent:<run>, cli, mcp, plugin:<id>), the command, and what it touched.

WHEN TO USE: "what changed?", "what did the agent do?", before an undo to see what it will revert.
INPUTS: fromSeq (optional, default: the last 50), limit (optional, 1..1000, default 50).
OUTPUTS: success → { changes: { entries: [{ seq, actor, command, group, at, scope, undo, setAside? }], firstSeq, lastSeq, seq, setAsideCount } }. An entry with command "intent.skipped" (actor "core:open", undo false) is an edit set aside when the project opened because a file it needs is missing (setAside: { ref, why, saved }); it changed nothing and is never undone.`,
  inputSchema: {
    type: 'object',
    properties: {
      fromSeq: { type: 'number', description: 'The first seq to list.' },
      limit: { type: 'number', description: 'How many entries (1..1000).' },
    },
    required: [],
  },
  async handler(): Promise<OperationResult> {
    return onlyOnCore('project_intent_log');
  },
};

export const coreDocumentTools: ToolDefinition[] = [project_document_read, project_intent_log];
