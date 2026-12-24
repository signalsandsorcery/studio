/**
 * IPC → tool coverage guard.
 *
 * Walks every production `*.ts` file under `src/main/` with the TypeScript
 * AST (precedent: scripts/generate-prereq-graph.ts), collects every
 * `ipcMain.handle(<channel>)` registration, and asserts each channel is
 * classified in `src/main/tools/tool-coverage-ledger.ts` — either mapped to
 * a ToolRegistry tool (existing or `status: 'planned'`) or excluded with a
 * reason.
 *
 * What each assertion buys:
 *   1. A NEW `ipcMain.handle` channel fails the suite until it is classified
 *      → "ALL app functionality is agent-reachable" stays true by default.
 *   2. A ledger entry for a channel that no longer exists fails → no rot.
 *   3. A covered (non-planned) entry must reference tool names that really
 *      exist (AST-collected from src/main/tools + src/main/workflows +
 *      tool-search) → no fictional coverage.
 *   4. A `planned` entry whose tool has since shipped fails → the entry gets
 *      flipped to covered, keeping the planned set an honest TODO list.
 *
 * Channel names must be string literals or same-file `const X = '...'`
 * (e.g. SEND_CHANNEL in ipc-chat-plugin.ts). Anything dynamic fails test 1
 * so it cannot dodge classification.
 */

import * as path from 'path';
import {
  CHANNEL_TOOL_MAP,
  EXCLUDED_CHANNELS,
} from '../tools/tool-coverage-ledger';
import {
  collectIpcChannels,
  collectToolDefinitions,
  findTsFiles,
  parse,
  type ScannedToolDefinition,
  type UnresolvedRegistration,
} from './helpers/ast-scan';

const MAIN_DIR = path.resolve(__dirname, '..');
const TOOL_SCAN_DIRS = [
  path.join(MAIN_DIR, 'tools'),
  path.join(MAIN_DIR, 'workflows'),
];
const TOOL_SCAN_FILES = [path.join(MAIN_DIR, 'services', 'tool-search.ts')];

// ---------------------------------------------------------------------------
// Collect once for all assertions.
// ---------------------------------------------------------------------------

const discoveredChannels = new Set<string>();
const unresolvedRegistrations: UnresolvedRegistration[] = [];
// A panel that is only being tried is in no published app (scripts/__tests__/trial-panels-guard.test.ts sees to it), and the
// ledger is. Its channels are classified here when it moves out of that folder.
const TRIAL_DIR = path.join(MAIN_DIR, 'trial') + path.sep;
for (const file of findTsFiles(MAIN_DIR).filter((one) => !one.startsWith(TRIAL_DIR))) {
  collectIpcChannels(parse(file), discoveredChannels, unresolvedRegistrations, MAIN_DIR);
}

const toolDefs = new Map<string, ScannedToolDefinition>();
for (const file of [...TOOL_SCAN_DIRS.flatMap(findTsFiles), ...TOOL_SCAN_FILES]) {
  collectToolDefinitions(parse(file), toolDefs);
}
const toolUniverse = new Set(toolDefs.keys());

const mappedKeys = new Set(Object.keys(CHANNEL_TOOL_MAP));
const excludedKeys = new Set(Object.keys(EXCLUDED_CHANNELS));

describe('IPC → tool coverage ledger', () => {
  test('walker sanity: a meaningful number of channels and tools were found', () => {
    // Backstop against a refactor silently emptying the scan (which would
    // make later assertions pass vacuously or fail confusingly).
    expect(discoveredChannels.size).toBeGreaterThan(250);
    expect(toolUniverse.size).toBeGreaterThan(100);
    // Known fixtures spanning literal + const-named tools:
    expect(toolUniverse.has('scene_create')).toBe(true);
    expect(toolUniverse.has('dsl_track_mute')).toBe(true);
    expect(toolUniverse.has('import_track_from_scene')).toBe(true); // name: ACTION
    expect(toolUniverse.has('sas_split_stems')).toBe(true); // name: ACTION
  });

  test('every ipcMain.handle channel is a string literal or same-file const', () => {
    const report = unresolvedRegistrations
      .map((u) => `  ${u.file}:${u.line} → ipcMain.handle(${u.text}, …)`)
      .join('\n');
    expect(
      unresolvedRegistrations.length === 0
        ? ''
        : `Dynamic channel names cannot be classified by the coverage ledger:\n${report}`,
    ).toBe('');
  });

  test('every discovered channel is classified in the ledger', () => {
    const missing = [...discoveredChannels]
      .filter((c) => !mappedKeys.has(c) && !excludedKeys.has(c))
      .sort();
    expect(
      missing.length === 0
        ? ''
        : `New/unclassified IPC channels — add each to CHANNEL_TOOL_MAP (tool twin, ` +
            `or status:'planned') or EXCLUDED_CHANNELS (with a reason) in ` +
            `src/main/tools/tool-coverage-ledger.ts:\n  ${missing.join('\n  ')}`,
    ).toBe('');
  });

  test('no stale ledger entries for channels that no longer exist', () => {
    const stale = [...mappedKeys, ...excludedKeys]
      .filter((c) => !discoveredChannels.has(c))
      .sort();
    expect(
      stale.length === 0
        ? ''
        : `Ledger entries with no matching ipcMain.handle registration — remove or ` +
            `rename:\n  ${stale.join('\n  ')}`,
    ).toBe('');
  });

  test('no channel is both mapped and excluded', () => {
    const both = [...mappedKeys].filter((c) => excludedKeys.has(c)).sort();
    expect(both).toEqual([]);
  });

  test('covered entries reference tools that actually exist', () => {
    const broken: string[] = [];
    for (const [channel, entry] of Object.entries(CHANNEL_TOOL_MAP)) {
      if (entry.status === 'planned') continue;
      for (const tool of entry.tools) {
        if (!toolUniverse.has(tool)) {
          broken.push(`  ${channel} → '${tool}' (not found in registered tool definitions)`);
        }
      }
    }
    expect(
      broken.length === 0 ? '' : `Fictional coverage — fix the mapping:\n${broken.join('\n')}`,
    ).toBe('');
  });

  test("planned entries whose tools have shipped must be flipped to covered", () => {
    const shipped: string[] = [];
    for (const [channel, entry] of Object.entries(CHANNEL_TOOL_MAP)) {
      if (entry.status !== 'planned') continue;
      if (entry.tools.length > 0 && entry.tools.every((t) => toolUniverse.has(t))) {
        shipped.push(`  ${channel} → [${entry.tools.join(', ')}]`);
      }
    }
    expect(
      shipped.length === 0
        ? ''
        : `These planned tools now exist — remove status:'planned' from the ledger ` +
            `entry (and verify the tool really covers the channel):\n${shipped.join('\n')}`,
    ).toBe('');
  });

  test('mapped entries declare at least one tool', () => {
    const empty = Object.entries(CHANNEL_TOOL_MAP)
      .filter(([, entry]) => entry.tools.length === 0)
      .map(([channel]) => channel);
    expect(empty).toEqual([]);
  });
});
