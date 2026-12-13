/**
 * db_query / db_describe_schema: retired (D-672). They read the music database, which the app retires at startup and
 * never opens; projects are documents the engine core owns. Both stay registered so an agent or script that calls them
 * gets a plain refusal naming the tools that answer the question now, instead of an "SQLite error" that invites a retry
 * (#589: with no project open the query path reached the retired database and answered as a malformed query).
 */

import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 5000;

/** The one answer both tools give. */
export function retiredRefusal(action: 'db_query' | 'db_describe_schema'): OperationResult {
  const remediation = mkRemediation('unsupported_value', {
    reason: 'The app no longer keeps a SQL database of project state: the music database was retired, and projects are documents the engine core owns.',
    fix: 'Read the project with project_document_read, the sas_inspect_* tools (scenes, tracks, clips), project_intent_log (what changed) or get_musical_context (key, chords, genre). Do not retry this tool.',
  });
  return {
    success: false,
    action,
    message: `${action} is retired: there is no SQL database to read. Use project_document_read or the sas_inspect_* tools instead.`,
    error: 'LEGACY_DB_RETIRED',
    remediation,
    suggestion: remediationToSuggestion(remediation),
  };
}

export const dbQuery: ToolDefinition = {
  name: 'db_query',
  cli: {
    command: 'db query',
    examples: [
      'sas db query --sql "SELECT id, display_name FROM loop_sections"',
      `sas run db_query --json '{"sql":"SELECT COUNT(*) AS n FROM tracks WHERE project_id = ?","params":["proj-abc"]}'`,
    ],
  },
  description: `RETIRED: always refuses. The app no longer keeps a SQL database of project state (the music database was retired; projects are documents the engine core owns), so there is nothing to query.

WHEN TO USE: Never. Read the project instead: project_document_read (the whole document), the sas_inspect_* tools (scenes, tracks, clips), project_intent_log (what changed), get_musical_context (key, chords, genre).
OUTPUTS: always { success: false, error: 'LEGACY_DB_RETIRED' } with the tools to use instead.`,
  inputSchema: {
    type: 'object',
    properties: {
      sql: {
        type: 'string',
        description: 'Single SELECT / WITH (CTE) / PRAGMA statement. Multi-statement and any mutation verb are rejected.',
      },
      params: {
        type: 'array',
        items: { type: ['string', 'number', 'boolean', 'null'] },
        description: 'Positional bind values for ? placeholders. Strings are quoted by better-sqlite3 — literal "; DROP" inside a string is harmless.',
      },
      limit: {
        type: 'number',
        description: `Max rows returned (default ${DEFAULT_LIMIT}, hard cap ${MAX_LIMIT}). When the underlying query yields more, the response sets truncated:true so you know to LIMIT / paginate.`,
      },
    },
    required: ['sql'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      rows: { type: 'array', description: 'Result rows as JSON objects keyed by column name.' },
      rowCount: { type: 'number', description: 'Number of rows in `rows` (after truncation).' },
      columns: { type: 'array', description: 'Ordered column names from the result set.' },
      truncated: { type: 'boolean', description: 'True if the query yielded more rows than `limit` and `rows` was clipped.' },
    },
    required: ['rows', 'rowCount', 'columns', 'truncated'],
  },
  async handler(): Promise<OperationResult> {
    return retiredRefusal('db_query');
  },
};

export const dbDescribeSchema: ToolDefinition = {
  name: 'db_describe_schema',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  cli: {
    command: 'db schema',
    examples: [
      'sas db schema',
      'sas db schema --table tracks',
    ],
  },
  description: `RETIRED: always refuses. The app no longer keeps a SQL database of project state (the music database was retired), so there is no schema to describe.

WHEN TO USE: Never. Read the project with project_document_read or the sas_inspect_* tools.
OUTPUTS: always { success: false, error: 'LEGACY_DB_RETIRED' } with the tools to use instead.`,
  inputSchema: {
    type: 'object',
    properties: {
      table: {
        type: 'string',
        description: 'Single table to describe. Omit to list every user table.',
      },
    },
    required: [],
  },
  outputSchema: {
    type: 'object',
    properties: {
      tables: {
        type: 'array',
        description: 'One entry per table with its column + foreign-key listing.',
      },
    },
    required: ['tables'],
  },
  async handler(): Promise<OperationResult> {
    return retiredRefusal('db_describe_schema');
  },
};

export const dbTools: ToolDefinition[] = [dbQuery, dbDescribeSchema];
