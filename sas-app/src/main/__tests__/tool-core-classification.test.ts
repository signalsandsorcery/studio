/**
 * @jest-environment node
 *
 * S-487 (L5 S4, doc 12 §4): the core-project classification guard, modelled on tool-coverage-ledger /
 * tool-surface-parity. It walks the tool sources (the same AST shapes the prerequisite-graph generator reads: an object
 * literal with a `name` string and a `handler`) under src/main/tools, src/main/workflows and src/main/services, and
 * fails when:
 *   - a tool is not in TOOL_CORE_CLASSIFICATION (classify it: core route, as-is, or an unsupported family);
 *   - the ledger names a tool the sources do not define (a rename or a removal left it behind);
 *   - a `route: 'core'` tool has no core handler, or a core handler has no `route: 'core'` entry;
 *   - a core-only tool is not core-routed.
 */
import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';
import {
  CORE_FAMILY_REASON,
  CORE_ONLY_TOOLS,
  CORE_ROUTED_READS,
  CORE_ROUTED_DOC_FREE,
  CORE_ROUTED_TOOLS,
  RETIRED_TOOLS,
  TOOL_CORE_CLASSIFICATION,
  classifyToolForCore,
  isPreviewRecordingTool,
} from '../tools/tool-core-classification';

jest.mock('../../audio-engine/engine-client', () => ({ getSharedEngine: jest.fn(), onSharedEngineEvent: jest.fn() }));
jest.mock('../../music-engine/services/project-binding-service', () => ({ projectBindingService: { getCurrentProject: jest.fn(() => null) } }));

const MAIN = path.resolve(__dirname, '..');

/**
 * J1 (S-871): a tool may be registered with `name: ACTION`, an identifier bound in the same file to a string literal
 * (`const ACTION = 'sas_split_stems'`). The walk resolves those (file-level `const` string bindings), so such a tool is
 * seen like a literal one; a tool-shaped literal whose name identifier it cannot resolve is collected here and fails
 * the guard (it would otherwise fall to the fail-closed `later` with no words).
 */
const unresolvedToolNames: string[] = [];
/** Names built at runtime and classified by their prefix, not by the ledger: the panels' skills (`plugin:<id>:<skill>`). */
const RUNTIME_NAMED = new Set([`${path.join('services', 'plugin-registry.ts')}: name: toolName`]);

function sourceTools(): Map<string, string> {
  const out = new Map<string, string>();
  const scan = (file: string): void => {
    const src = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const consts = new Map<string, string>();
    for (const st of src.statements) {
      if (!ts.isVariableStatement(st) || !(st.declarationList.flags & ts.NodeFlags.Const)) continue;
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer && ts.isStringLiteralLike(d.initializer)) consts.set(d.name.text, d.initializer.text);
      }
    }
    const visit = (n: ts.Node): void => {
      if (ts.isObjectLiteralExpression(n)) {
        let name: string | undefined;
        let unresolved: string | undefined;
        let handler = false;
        for (const p of n.properties) {
          const key = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : undefined;
          if (key === 'name' && ts.isPropertyAssignment(p)) {
            if (ts.isStringLiteralLike(p.initializer)) name = p.initializer.text;
            else if (ts.isIdentifier(p.initializer)) {
              name = consts.get(p.initializer.text);
              if (name === undefined) unresolved = p.initializer.text;
            }
          }
          if (key === 'handler') handler = true;
        }
        if (name && handler) out.set(name, path.relative(MAIN, file));
        else if (unresolved && handler) {
          const where = `${path.relative(MAIN, file)}: name: ${unresolved}`;
          if (!RUNTIME_NAMED.has(where)) unresolvedToolNames.push(where);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(src);
  };
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '__tests__' || e.name.startsWith('.')) continue;
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f);
      else if (/\.ts$/.test(e.name) && !e.name.endsWith('.d.ts')) scan(f);
    }
  };
  for (const d of ['tools', 'workflows', 'services']) walk(path.join(MAIN, d));
  return out;
}

describe('tool core classification (doc 12 §4)', () => {
  const defined = sourceTools();

  it('finds the tool sources (a broken walk would pass everything)', () => {
    expect(defined.size).toBeGreaterThan(300);
    expect(defined.get('dsl_track_mute')).toBe(path.join('tools', 'track-operations.ts'));
  });

  it('J1: sees the tools registered with `name: ACTION` and leaves no tool name unresolved', () => {
    expect(defined.get('sas_split_stems')).toBe(path.join('tools', 'stem-tools.ts'));
    expect(defined.get('import_track_from_scene')).toBe(path.join('tools', 'track-import-tools.ts'));
    expect(unresolvedToolNames).toEqual([]);
  });

  it('classifies every tool the sources define', () => {
    const missing = [...defined.keys()].filter((n) => !TOOL_CORE_CLASSIFICATION.has(n)).sort();
    expect(missing).toEqual([]);
  });

  it('names no tool the sources do not define', () => {
    const stale = [...TOOL_CORE_CLASSIFICATION.keys()].filter((n) => !defined.has(n)).sort();
    expect(stale).toEqual([]);
  });

  it('every core route has a core handler and every core handler a core route', async () => {
    const { CORE_TOOL_HANDLERS } = await import('../tools/core/core-tool-handlers');
    const routed = [...TOOL_CORE_CLASSIFICATION.entries()].filter(([, c]) => c.core === 'native' && c.route === 'core').map(([n]) => n).sort();
    expect(Object.keys(CORE_TOOL_HANDLERS).sort()).toEqual(routed);
    expect([...CORE_ROUTED_TOOLS].sort()).toEqual(routed);
    for (const r of CORE_ROUTED_READS) expect(routed).toContain(r);
    for (const c of CORE_ONLY_TOOLS) expect(routed).toContain(c);
  });

  it('every unsupported family has a reason, and an unknown name is unsupported (fail-closed)', () => {
    for (const c of TOOL_CORE_CLASSIFICATION.values()) if (c.core === 'unsupported') expect(CORE_FAMILY_REASON[c.family]).toBeTruthy();
    expect(classifyToolForCore('plugin:sas-drum:shuffle')).toEqual({ core: 'unsupported', family: 'plugin-hosting' });
    expect(classifyToolForCore('a_tool_added_at_runtime').core).toBe('unsupported');
  });

  it('D-674 / D-686 / S-591C: no retired tool (performance stack, Deck B, MatterGraph, the legacy cloud sync) is defined, classified or core-handled', async () => {
    const retired = Object.keys(RETIRED_TOOLS);
    expect(retired.sort()).toEqual([
      'arrangement_import_proposal',
      'arrangement_share',
      'arrangement_sync',
      'arrangement_sync_status',
      'deck_clear_queue',
      'deck_get_queue',
      'deck_queue_scene',
      'deck_set_volume',
      'mattergraph_list_skins',
      'mattergraph_render_track',
      'mattergraph_save_skin',
      'performance_stack_add_node',
      'performance_stack_get',
      'performance_stack_remove_node',
      'performance_stack_update_node',
      'render_to_performance',
    ]);
    for (const n of retired) expect(RETIRED_TOOLS[n]).toMatch(n.startsWith('mattergraph_') ? /^D-686: / : n.startsWith('arrangement_') ? /^S-591C: / : /^D-674: /);
    expect(retired.filter((n) => defined.has(n))).toEqual([]);
    expect(retired.filter((n) => TOOL_CORE_CLASSIFICATION.has(n))).toEqual([]);
    expect(retired.filter((n) => CORE_ROUTED_TOOLS.includes(n))).toEqual([]);
    const { CORE_TOOL_HANDLERS } = await import('../tools/core/core-tool-handlers');
    expect(retired.filter((n) => Object.prototype.hasOwnProperty.call(CORE_TOOL_HANDLERS, n))).toEqual([]);
  });

  it('db_query and the history checkpoints are off on core projects; user_undo is the core undo', () => {
    for (const n of ['db_query', 'db_describe_schema', 'sas_history_checkpoint', 'sas_history_undo']) expect(classifyToolForCore(n).core).toBe('unsupported');
    expect(classifyToolForCore('user_undo')).toEqual({ core: 'native', route: 'core' });
    expect(classifyToolForCore('user_redo')).toEqual({ core: 'native', route: 'core' });
  });
});

describe('recording READ slice classifications', () => {
  it('routes only the implemented device/capability reads (S-903: the input level is refused in the preview)', () => {
    for (const name of ['audio_list_input_devices', 'audio_get_device_capabilities']) {
      expect(CORE_ROUTED_TOOLS).toContain(name);
    }
    expect(CORE_ROUTED_TOOLS).not.toContain('recording_get_input_level');
    for (const name of ['audio_get_routing_config', 'recording_start', 'recording_stop', 'audio_apply_routing_config', 'recording_get_input_level']) {
      expect(classifyToolForCore(name).core).toBe('unsupported');
    }
  });
});

it('clip clear is a routed session mutation, not a project-document write or read', () => {
  const name = 'recording_clear_input_clip_indicator';
  expect(classifyToolForCore(name)).toEqual({ core: 'native', route: 'core' });
  expect(CORE_ROUTED_DOC_FREE.has(name)).toBe(true);
  expect(CORE_ROUTED_READS.has(name)).toBe(false);
});

// S-903 (review MED-1): input metering would open the microphone; the preview refuses it as recording
it.each(['input_monitoring_start', 'input_monitoring_stop', 'recording_get_input_level'])('%s is refused as preview recording', name => {
  expect(classifyToolForCore(name)).toEqual({ core: 'unsupported', family: 'recording' });
  expect(isPreviewRecordingTool(name)).toBe(true);
  expect(CORE_ROUTED_DOC_FREE.has(name)).toBe(false);
  expect(CORE_ROUTED_READS.has(name)).toBe(false);
});

it('manual latency is a routed document-free mutation; probe is refused by the handler', () => {
  expect(classifyToolForCore('input_set_latency')).toEqual({ core: 'native', route: 'core' });
  expect(CORE_ROUTED_DOC_FREE.has('input_set_latency')).toBe(true);
  expect(CORE_ROUTED_READS.has('input_set_latency')).toBe(false);
});
