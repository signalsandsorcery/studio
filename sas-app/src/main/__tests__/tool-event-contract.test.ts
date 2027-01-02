/**
 * Event-contract static guard.
 *
 * Mutating tools are the renderer's source of reactivity: when an agent
 * mutates state through `ToolRegistry.execute`, the returned
 * `OperationResult.events` are what keep the UI live. A mutating tool that
 * declares nothing can silently leave the UI stale.
 *
 * This test enforces the contract as a RATCHET rather than a big-bang:
 *
 *   - Every mutating tool referenced by a covered (non-planned) entry in the
 *     coverage ledger must either declare a non-empty `emits` on its
 *     ToolDefinition or appear in `KNOWN_UNDECLARED_EMITS` below.
 *   - The known-undeclared list can only shrink: once a tool declares
 *     `emits`, the test fails until its entry is removed.
 *   - NEW mutating tools (not on the list) must declare `emits` from day one.
 *   - A tool that changes no observable state may declare `emits: []` ONLY with a non-empty string-literal
 *     `emitsNone: '<why>'` (sas-mgmt ruling, S-871). `emits: []` alone, `emitsNone` beside a non-empty `emits`,
 *     or a non-literal reason all fail.
 *   - Every declared `emits` value must be a real DomainEventType (extracted
 *     from domain-events.ts by AST, so the two cannot drift).
 *
 * Runtime half of the contract: `ToolRegistry.execute` warns (throws under
 * SAS_STRICT_EVENT_CONTRACT=1, which jest.setup.js sets) when a tool with
 * declared `emits` succeeds without returning events. See
 * `src/main/services/__tests__/tool-registry-event-contract.test.ts`.
 */

import * as path from 'path';
import { CHANNEL_TOOL_MAP } from '../tools/tool-coverage-ledger';
import * as ts from 'typescript';
import {
  collectDomainEventTypes,
  collectToolDefinitions,
  findTsFiles,
  hasDeclaredEmits,
  parse,
  type ScannedToolDefinition,
} from './helpers/ast-scan';

const MAIN_DIR = path.resolve(__dirname, '..');
const TOOL_SCAN_DIRS = [
  path.join(MAIN_DIR, 'tools'),
  path.join(MAIN_DIR, 'workflows'),
];
const TOOL_SCAN_FILES = [path.join(MAIN_DIR, 'services', 'tool-search.ts')];
const DOMAIN_EVENTS_FILE = path.resolve(
  MAIN_DIR,
  '..',
  'shared',
  'types',
  'domain-events.ts',
);

/**
 * Ratchet list: mutating, ledger-covered tools that predate the event
 * contract and do not (yet) declare `emits`. Shrink-only — annotating a
 * tool requires removing it here, and nothing may be added except by
 * deliberate decision (a new mutating tool must declare `emits` instead).
 *
 * When you touch one of these tools, declare its `emits` (matching the
 * events its handler actually returns) and delete its entry.
 */
const KNOWN_UNDECLARED_EMITS: ReadonlySet<string> = new Set([
  // Initial enforcement snapshot (2026-06-10). Shrink-only.
  'audio_set_input_device',
  'audio_set_input_gain',
  'audio_set_output_device',
  'create_project',
  'deck_play',
  'deck_set_global_bpm',
  'deck_set_mute',
  'deck_stop',
  'deck_stop_all',
  'dsl_set_tempo',
  'export_audio',
  'scene_delete',
  'scene_duplicate',
  'scene_rename',
  'scene_set_bars',
  'set_musical_context',
]);

// ---------------------------------------------------------------------------
// Collect once.
// ---------------------------------------------------------------------------

const toolDefs = new Map<string, ScannedToolDefinition>();
for (const file of [...TOOL_SCAN_DIRS.flatMap(findTsFiles), ...TOOL_SCAN_FILES]) {
  collectToolDefinitions(parse(file), toolDefs);
}

const domainEventTypes = collectDomainEventTypes(parse(DOMAIN_EVENTS_FILE));

/** Tool names referenced by covered (non-planned) mutating ledger entries. */
const mutatingCoveredTools = new Set<string>();
for (const entry of Object.values(CHANNEL_TOOL_MAP)) {
  if (entry.status === 'planned') continue;
  if (entry.kind !== 'mutating') continue;
  for (const tool of entry.tools) mutatingCoveredTools.add(tool);
}


describe('Tool event contract (static)', () => {
  test('sanity: event-type universe extracted from domain-events.ts', () => {
    expect(domainEventTypes.size).toBeGreaterThan(40);
    expect(domainEventTypes.has('scene:created')).toBe(true);
    expect(domainEventTypes.has('deck:queue-changed')).toBe(true); // Phase 1b addition
  });

  test('every mutating covered tool declares emits or is on the ratchet list', () => {
    const violations = [...mutatingCoveredTools]
      .filter((name) => !KNOWN_UNDECLARED_EMITS.has(name))
      .filter((name) => !hasDeclaredEmits(toolDefs.get(name)))
      .sort();
    expect(
      violations.length === 0
        ? ''
        : `Mutating tools without a declared \`emits\` contract — declare the ` +
            `DomainEventType[] the handler returns on success (preferred), or for ` +
            `pre-existing tools add to KNOWN_UNDECLARED_EMITS in this file:\n  ` +
            violations.join('\n  '),
    ).toBe('');
  });

  test('ratchet list only shrinks: entries that now declare emits must be removed', () => {
    const done = [...KNOWN_UNDECLARED_EMITS]
      .filter((name) => hasDeclaredEmits(toolDefs.get(name)))
      .sort();
    expect(
      done.length === 0
        ? ''
        : `These tools now declare emits — remove them from KNOWN_UNDECLARED_EMITS:\n  ` +
            done.join('\n  '),
    ).toBe('');
  });

  test('ratchet list has no stale entries', () => {
    const stale = [...KNOWN_UNDECLARED_EMITS]
      .filter((name) => !mutatingCoveredTools.has(name))
      .sort();
    expect(
      stale.length === 0
        ? ''
        : `KNOWN_UNDECLARED_EMITS entries that are no longer mutating covered ` +
            `tools — remove:\n  ${stale.join('\n  ')}`,
    ).toBe('');
  });

  test('every declared emits value is a real DomainEventType', () => {
    const invalid: string[] = [];
    for (const def of toolDefs.values()) {
      if (def.emits === undefined || def.emits === 'unresolved') continue;
      for (const eventType of def.emits) {
        if (!domainEventTypes.has(eventType)) {
          invalid.push(`  ${def.name} → '${eventType}'`);
        }
      }
    }
    expect(
      invalid.length === 0
        ? ''
        : `Unknown event types in emits declarations (must exist in ` +
            `src/shared/types/domain-events.ts):\n${invalid.join('\n')}`,
    ).toBe('');
  });
});

describe('the emitsNone opt-out (S-871 ruling)', () => {
  function scan(body: string): ScannedToolDefinition | undefined {
    const src = ts.createSourceFile('synthetic.ts', `const REASON = 'x';\nexport const t = { name: 'synthetic_tool', ${body} async handler() { return { success: true }; } };`, ts.ScriptTarget.Latest, true);
    const defs = new Map<string, ScannedToolDefinition>();
    collectToolDefinitions(src, defs);
    return defs.get('synthetic_tool');
  }

  test('passes: emits: [] with a non-empty string-literal emitsNone reason', () => {
    expect(hasDeclaredEmits(scan(`emits: [], emitsNone: 'acknowledges a request; observes no state',`))).toBe(true);
  });

  test('fails: emits: [] without emitsNone', () => {
    expect(hasDeclaredEmits(scan('emits: [],'))).toBe(false);
  });

  test('fails: emitsNone beside a non-empty emits', () => {
    expect(hasDeclaredEmits(scan(`emits: ['settings:changed'], emitsNone: 'contradiction',`))).toBe(false);
  });

  test('fails: an empty, blank or non-literal reason, or emitsNone without emits', () => {
    expect(hasDeclaredEmits(scan(`emits: [], emitsNone: '',`))).toBe(false);
    expect(hasDeclaredEmits(scan(`emits: [], emitsNone: '   ',`))).toBe(false);
    expect(hasDeclaredEmits(scan('emits: [], emitsNone: REASON,'))).toBe(false);
    expect(hasDeclaredEmits(scan(`emitsNone: 'no emits property',`))).toBe(false);
  });

  // S-871 (jest-zero review MED-2): the opt-out is a closed list. A new `emitsNone` is a visible edit here, for a
  // reviewer to check that the tool really announces nothing. (input_monitoring_start/stop are refused in the 6.0.0
  // preview, S-903, but stay registered with their opt-out.)
  const EMITS_NONE_TOOLS: readonly string[] = ['input_monitoring_start', 'input_monitoring_stop', 'recording_clear_input_clip_indicator', 'arrangement_set_hear_without', 'dsl_saved_sound_save', 'dsl_saved_sound_rename', 'dsl_saved_sound_delete', 'transition_move', 'audio_engine_restart', 'plugin_scan_cancel', 'logs_clear', 'diagnostics_save_bundle', 'panel_settings_set',
    'generate_transition_options', // makes sounds beside the project; its job says how far it is
    'select_transition', // the choice is kept beside the project
    'remove_transition_option', // takes away what was kept beside the project
    'publish_song', 'take_down_song', 'update_song_glyphs', // the music site, and a list beside the project
    'song_visuals_set_film', 'song_visuals_update', 'song_visuals_clear', // a song's film: files in a folder beside the project
    'project_export', // a copy elsewhere; `project:exported` counts as a save and would clear the unsaved mark
  ];

  test('only the pinned tools use emitsNone', () => {
    const users = [...toolDefs.values()].filter((d) => d.emitsNone !== undefined).map((d) => d.name).sort();
    expect(users).toEqual([...EMITS_NONE_TOOLS].sort());
  });

  test('every tool in the tree that declares emitsNone pairs it with emits: [] and a literal reason', () => {
    const misuse = [...toolDefs.values()]
      .filter((d) => d.emitsNone !== undefined && !hasDeclaredEmits(d))
      .map((d) => d.name)
      .sort();
    expect(misuse).toEqual([]);
  });
});
