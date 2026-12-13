/**
 * Cross-repo guard: every tool name the chat plugin promotes onto its
 * default declaration surface must exist in this app's ToolRegistry scan.
 *
 * Why: the promotion filter in sas-chat-plugin/src/panel-tools.ts silently
 * drops unknown names — by design, so a missing tool degrades the surface
 * instead of breaking the chat panel. That silence bit us once:
 * `create_transition` / `list_transitions` stayed promoted long after the
 * legacy transition pipeline deleted those tools, leaving the chat agent
 * transition-blind with no failing signal anywhere. This test makes
 * registry drift loud on the sas-app side, where the registry lives.
 *
 * The chat plugin is read as SOURCE via the TS AST (same technique as
 * ipc-tool-coverage.test.ts) rather than imported — its dist barrel pulls
 * in React UI components that have no business in a main-process test.
 */

import * as fs from 'fs';
import * as path from 'path';

import {
  collectExportedStringArray,
  collectToolDefinitions,
  findTsFiles,
  parse,
  type ScannedToolDefinition,
} from './helpers/ast-scan';

const MAIN_DIR = path.resolve(__dirname, '..');
const APP_ROOT = path.resolve(MAIN_DIR, '..', '..');

// The `file:../sas-chat-plugin` dependency symlinks into node_modules; the
// sibling-checkout path is the fallback for environments where the symlink
// hasn't been materialized yet.
const PANEL_TOOLS_CANDIDATES = [
  path.join(APP_ROOT, 'node_modules', '@signalsandsorcery', 'chat-plugin', 'src', 'panel-tools.ts'),
  path.resolve(APP_ROOT, '..', 'sas-chat-plugin', 'src', 'panel-tools.ts'),
];

// Registry tool names the chat plugin surfaces via HAND-WRITTEN declarations
// (buildMemoryToolDeclarations in panel-tools.ts) instead of the promotion
// list. Same drift risk, same guard.
const HAND_DECLARED_REGISTRY_TOOLS = ['sas_project_notes_read', 'sas_project_notes_write'];

// Same scan universe as ipc-tool-coverage.test.ts.
const TOOL_SCAN_DIRS = [path.join(MAIN_DIR, 'tools'), path.join(MAIN_DIR, 'workflows')];
const TOOL_SCAN_FILES = [path.join(MAIN_DIR, 'services', 'tool-search.ts')];

const panelToolsPath = PANEL_TOOLS_CANDIDATES.find((p) => fs.existsSync(p));

const toolDefs = new Map<string, ScannedToolDefinition>();
for (const file of [...TOOL_SCAN_DIRS.flatMap(findTsFiles), ...TOOL_SCAN_FILES]) {
  collectToolDefinitions(parse(file), toolDefs);
}
const toolUniverse = new Set(toolDefs.keys());

describe('chat plugin promoted tools exist in the registry', () => {
  test('the chat plugin source is reachable', () => {
    expect(panelToolsPath).toBeDefined();
  });

  test('walker sanity: the registry scan found a meaningful tool universe', () => {
    expect(toolUniverse.size).toBeGreaterThan(100);
  });

  test('every PROMOTED_PROJECT_TOOLS entry names a registered tool', () => {
    const promoted = collectExportedStringArray(
      parse(panelToolsPath as string),
      'PROMOTED_PROJECT_TOOLS',
    );
    expect(promoted).toBeDefined();
    expect((promoted as string[]).length).toBeGreaterThan(0);

    const dangling = (promoted as string[]).filter((name) => !toolUniverse.has(name));
    expect({
      hint:
        'These names are promoted by sas-chat-plugin/src/panel-tools.ts but no ' +
        'ToolRegistry tool defines them. Either the tool was renamed/deleted ' +
        '(fix the promotion list) or it has not shipped yet (ship it first).',
      dangling,
    }).toEqual({ hint: expect.any(String), dangling: [] });
  });

  test('hand-declared memory tools still exist in the registry', () => {
    const missing = HAND_DECLARED_REGISTRY_TOOLS.filter((name) => !toolUniverse.has(name));
    expect(missing).toEqual([]);
  });
});
