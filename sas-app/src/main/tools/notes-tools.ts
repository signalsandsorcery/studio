/**
 * Project notes / journal tools — agent-facing freeform text store.
 *
 * `sas_project_notes_read()` / `sas_project_notes_write({ body, mode })`
 * give the chat-plugin's PI agent a per-project memory it can read at
 * session start and append to as the user makes decisions. Pairs with
 * the "Project Journal" feature (Phase 1.1).
 *
 * v1 design: one freeform body per project (Migration 065). Agent
 * decides how to format internally — typically dated markdown headings,
 * but the schema doesn't enforce shape. Append + replace are the only
 * two write modes; deletion is "write empty body".
 *
 * No consent gate (unlike fs-tools): the data lives inside the
 * project's own database, not on the user's filesystem at large. This
 * is no different in trust from other project mutations.
 */

import type {
  ToolDefinition,
  OperationResult,
} from '../../shared/types/tool-registry.types';
import { requireProjectAsync } from './lib/prerequisites';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';


interface NotesRow {
  body: string;
  updated_at: string;
}

/** The legacy route's notes row: the retired music DB's (D-672). Core projects take core-app-data-handlers. */
async function readNotesRow(projectId: string): Promise<NotesRow | null> {
  throw new LegacyDatabaseRetiredError(`sas_project_notes: read ${projectId}`);
}

// ---------------------------------------------------------------------------
// sas_project_notes_read
// ---------------------------------------------------------------------------

export const sas_project_notes_read: ToolDefinition = {
  name: 'sas_project_notes_read',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  cli: {
    command: 'notes read',
    examples: ['sas notes read', 'sas --json notes read'],
  },
  description: `Read the freeform creative-decision journal for the active project. Returns the journal body (a single string the agent maintains across sessions) and a last-updated timestamp. Empty string if no notes have been written yet.

WHEN TO USE: At the start of an agent session to recall past decisions ("what was I working on?", "why did I structure this scene this way?"). Also when the user asks a memory question.
WHEN NOT TO USE: For ephemeral session state (use the in-conversation context). For per-checkpoint notes, use sas_inspect_history.
INPUTS: none.
OUTPUTS: { changes: { body, updatedAt | null, exists } }.`,
  scope: 'project',
  inputSchema: {
    type: 'object',
    properties: {},
    required: [],
  },
  async handler(): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('sas_project_notes_read');
    if (!projectCheck.ok) return projectCheck.errorResult;

    const row = await readNotesRow(projectCheck.project.id);
    if (!row) {
      return {
        success: true,
        action: 'sas_project_notes_read',
        message: `No journal entries yet for '${projectCheck.project.name}'`,
        changes: { body: '', updatedAt: null, exists: false },
      };
    }
    return {
      success: true,
      action: 'sas_project_notes_read',
      message: `Read ${row.body.length} char(s) of journal for '${projectCheck.project.name}' (last updated ${row.updated_at})`,
      changes: { body: row.body, updatedAt: row.updated_at, exists: true },
    };
  },
};

// ---------------------------------------------------------------------------
// sas_project_notes_write
// ---------------------------------------------------------------------------

export const sas_project_notes_write: ToolDefinition = {
  name: 'sas_project_notes_write',
  cli: {
    command: 'notes write',
    examples: [
      'sas notes write --body "Decided to drop the bridge — too busy" --mode append',
      'sas notes write --body "# Reset" --mode replace',
    ],
  },
  description: `Write to the project's freeform journal. Two modes: 'append' adds to the existing body (with a single newline separator); 'replace' overwrites entirely. The body is capped at 1 MB to protect the DB from runaway appends — older entries should be summarized into the body before reaching that cap.

WHEN TO USE: Significant creative decisions ("decided to make this scene 2-bar instead of 4"), reasoning the user explicitly asks to remember, end-of-session summaries. Default to 'append'; only 'replace' on user request or after a deliberate journal reset.
WHEN NOT TO USE: For per-call diagnostic logging (use console.log). For checkpoint annotations (use sas_history_checkpoint with a notes argument).
INPUTS: body (string, required), mode='append'|'replace' (optional, default 'append').
OUTPUTS: success → { changes: { mode, bytesWritten, totalBytes, updatedAt } }. Failure → { error: 'body_too_large' } when total exceeds 1 MB.`,
  scope: 'project',
  inputSchema: {
    type: 'object',
    properties: {
      body: { type: 'string', description: 'Text to append or write.' },
      mode: { type: 'string', enum: ['append', 'replace'], description: "Default 'append'." },
    },
    required: ['body'],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('sas_project_notes_write');
    if (!projectCheck.ok) return projectCheck.errorResult;

    const body = params.body;
    if (typeof body !== 'string') {
      return {
        success: false,
        action: 'sas_project_notes_write',
        message: 'body must be a string',
        error: 'invalid_body',
        suggestion: 'Pass body as a string. For binary data, use a different tool.',
      };
    }
    const mode = (params.mode as string) ?? 'append';
    if (mode !== 'append' && mode !== 'replace') {
      return {
        success: false,
        action: 'sas_project_notes_write',
        message: `mode must be 'append' or 'replace', got '${mode}'`,
        error: 'invalid_mode',
      };
    }

    const projectId = projectCheck.project.id;
    // The legacy route merged into and wrote the retired music DB's notes row (D-672): it throws as getDatabase()
    // did there. Core projects take core-app-data-handlers.
    throw new LegacyDatabaseRetiredError(`sas_project_notes: write ${projectId} (${mode}, ${body.length} chars)`);
  },
};

export const notesTools: ToolDefinition[] = [
  sas_project_notes_read,
  sas_project_notes_write,
];
