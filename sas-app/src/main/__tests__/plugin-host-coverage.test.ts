/**
 * PluginHost-surface coverage enforcement — mirrors ipc-tool-coverage.test.ts
 * for the panel-capability surface.
 *
 * Contract:
 *   1. Every member of `interface PluginHost` (src/shared/types/
 *      plugin-sdk.types.ts) is classified in EXACTLY one of
 *      HOST_METHOD_TOOL_MAP / EXCLUDED_HOST_METHODS.
 *   2. No stale ledger entries: a renamed/removed interface member fails.
 *   3. Covered (non-planned) entries reference tools that actually exist
 *      (AST-collected from src/main/tools + src/main/workflows + tool-search).
 *   4. `status: 'planned'` entries reference tools that do NOT exist yet —
 *      the moment the tool ships this fails, forcing the flip to covered in
 *      the same change.
 *
 * Net effect: a future panel feature (= new PluginHost method) is a red test
 * until someone consciously decides its agent story — tool twin or excluded
 * with a reason. Panel features can no longer skip agent parity silently.
 */

import * as path from 'path';

import {
  EXCLUDED_HOST_METHODS,
  HOST_METHOD_TOOL_MAP,
} from '../tools/plugin-host-coverage-ledger';
import {
  collectInterfaceMethods,
  collectToolDefinitions,
  findTsFiles,
  parse,
  type ScannedToolDefinition,
} from './helpers/ast-scan';

const MAIN_DIR = path.resolve(__dirname, '..');
const SDK_TYPES = path.resolve(MAIN_DIR, '..', 'shared', 'types', 'plugin-sdk.types.ts');

// Same tool-scan universe as ipc-tool-coverage.test.ts.
const TOOL_SCAN_DIRS = [path.join(MAIN_DIR, 'tools'), path.join(MAIN_DIR, 'workflows')];
const TOOL_SCAN_FILES = [path.join(MAIN_DIR, 'services', 'tool-search.ts')];

const hostMethods = collectInterfaceMethods(parse(SDK_TYPES), 'PluginHost');

const toolDefs = new Map<string, ScannedToolDefinition>();
for (const file of [...TOOL_SCAN_DIRS.flatMap(findTsFiles), ...TOOL_SCAN_FILES]) {
  collectToolDefinitions(parse(file), toolDefs);
}
const toolUniverse = new Set(toolDefs.keys());

const mappedKeys = new Set(Object.keys(HOST_METHOD_TOOL_MAP));
const excludedKeys = new Set(Object.keys(EXCLUDED_HOST_METHODS));

describe('PluginHost → tool coverage ledger', () => {
  test('walker sanity: the interface and tool scans found meaningful surfaces', () => {
    // Backstop against a refactor silently emptying either scan.
    expect(hostMethods.size).toBeGreaterThan(120);
    expect(toolUniverse.size).toBeGreaterThan(100);
    // Known fixtures.
    expect(hostMethods.has('createTrack')).toBe(true);
    expect(hostMethods.has('shufflePreset')).toBe(true);
    expect(toolUniverse.has('dsl_track_create')).toBe(true);
  });

  test('every PluginHost member is classified (mapped or excluded)', () => {
    const unclassified = [...hostMethods].filter(
      (m) => !mappedKeys.has(m) && !excludedKeys.has(m),
    );
    expect({
      hint:
        'New PluginHost method(s) with no agent-parity decision. Add each to ' +
        'HOST_METHOD_TOOL_MAP (tool twin, or status:planned with the agreed ' +
        'future name) or EXCLUDED_HOST_METHODS (with a reason) in ' +
        'src/main/tools/plugin-host-coverage-ledger.ts.',
      unclassified: unclassified.sort(),
    }).toEqual({ hint: expect.any(String), unclassified: [] });
  });

  test('no member is BOTH mapped and excluded', () => {
    const both = [...mappedKeys].filter((k) => excludedKeys.has(k)).sort();
    expect(both).toEqual([]);
  });

  test('no stale ledger entries (every classified name is a live interface member)', () => {
    const stale = [...mappedKeys, ...excludedKeys].filter((k) => !hostMethods.has(k)).sort();
    expect({
      hint:
        'Ledger references PluginHost members that no longer exist — the ' +
        'method was renamed or removed; update the ledger in the same change.',
      stale,
    }).toEqual({ hint: expect.any(String), stale: [] });
  });

  test('covered entries reference tools that exist', () => {
    const fictional: Array<{ method: string; tool: string }> = [];
    for (const [method, mapping] of Object.entries(HOST_METHOD_TOOL_MAP)) {
      if (mapping.status === 'planned') continue;
      for (const tool of mapping.tools) {
        if (!toolUniverse.has(tool)) fictional.push({ method, tool });
      }
    }
    expect(fictional).toEqual([]);
  });

  test('planned entries flip to covered the moment their tool ships', () => {
    const mustFlip: Array<{ method: string; tool: string }> = [];
    for (const [method, mapping] of Object.entries(HOST_METHOD_TOOL_MAP)) {
      if (mapping.status !== 'planned') continue;
      for (const tool of mapping.tools) {
        if (toolUniverse.has(tool)) mustFlip.push({ method, tool });
      }
    }
    expect({
      hint:
        "These planned host-ledger entries reference tools that NOW exist — " +
        "remove `status: 'planned'` in plugin-host-coverage-ledger.ts in the " +
        'same change that ships the tool.',
      mustFlip,
    }).toEqual({ hint: expect.any(String), mustFlip: [] });
  });

  test('ledger totals stay coherent', () => {
    // Every classification accounted for, none double-counted (asserted
    // above), so the two maps partition the interface exactly.
    expect(mappedKeys.size + excludedKeys.size).toBe(hostMethods.size);
  });
});
