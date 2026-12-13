/**
 * #589: db_query and db_describe_schema are retired (D-672). Every call, with or without a project, with any input,
 * answers one plain refusal that names the tools to use instead. Before, a query with no project open answered as an
 * "SQLite error" whose fix was to check the column names, inviting a retry that could never succeed.
 */

import { describe, it, expect } from '@jest/globals';
import { dbQuery, dbDescribeSchema, retiredRefusal } from '../db-tools';

const inputs: Array<Record<string, unknown>> = [
  {},
  { sql: '' },
  { sql: 'SELECT id FROM loop_sections' },
  { sql: 'SELECT * FROM tracks' },
  { sql: 'SELECT * FROM tracks WHERE project_id = ?', params: ['p'] },
  { sql: 'DELETE FROM tracks' },
  { sql: 'PRAGMA writable_schema' },
  { sql: 'SELECT 1; SELECT 2' },
];

describe('db_query (retired)', () => {
  it.each(inputs)('refuses %j as retired, never as a query error', async (params) => {
    const r = await dbQuery.handler(params);
    expect(r).toMatchObject({ success: false, action: 'db_query', error: 'LEGACY_DB_RETIRED' });
    expect(r.message).toMatch(/retired/);
    expect(r.message).toMatch(/project_document_read/);
    expect(JSON.stringify(r)).not.toMatch(/SQLite error|column names|bind a project|db_describe_schema/i);
  });

  it('says so in its description, so an agent does not reach for it', () => {
    expect(dbQuery.description.startsWith('RETIRED: always refuses.')).toBe(true);
    expect(dbQuery.description).not.toMatch(/primary tool/);
  });
});

describe('db_describe_schema (retired)', () => {
  it.each([{}, { table: 'tracks' }, { table: 'bad name;' }])('refuses %j as retired', async (params) => {
    const r = await dbDescribeSchema.handler(params);
    expect(r).toMatchObject({ success: false, action: 'db_describe_schema', error: 'LEGACY_DB_RETIRED' });
    expect(r.message).toMatch(/project_document_read/);
  });

  it('says so in its description', () => {
    expect(dbDescribeSchema.description.startsWith('RETIRED: always refuses.')).toBe(true);
  });
});

describe('the refusal', () => {
  it('tells the agent not to retry and where to read instead', () => {
    const r = retiredRefusal('db_query');
    expect(r.suggestion).toBeTruthy();
    expect(JSON.stringify(r.remediation)).toMatch(/Do not retry this tool/);
    expect(JSON.stringify(r.remediation)).toMatch(/sas_inspect_\*/);
  });
});
