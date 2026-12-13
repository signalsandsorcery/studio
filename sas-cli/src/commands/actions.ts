/**
 * `sas` action-surface commands.
 *
 * These match the auto-discovery + help pattern described in Section 23.2 of
 * sas-app/docs-ai-planning/ai-orchestration-design.md: agents should
 * be able to discover every tool registered on the main process without
 * the CLI needing a hand-written subcommand per tool.
 *
 *   sas list-actions              — list visible (core) actions
 *   sas list-actions --all        — include deferred actions
 *   sas help <action>             — man-page-style docs for one action
 *   sas run <action> [--json BODY | -p K=V ...]
 *                                 — generic dispatch of POST /api/v1/execute
 */

import type { Command } from 'commander';
import { SASClient } from '../client';
import {
  printToolResult,
  exitCodeFromToolResult,
  isJsonMode,
  type OperationResultLike,
} from '../output';
import { inferGrouping, loadCachedManifest } from '../generated-commands';

export interface ActionInfo {
  name: string;
  description: string;
  inputSchema?: {
    type?: string;
    properties?: Record<string, { type?: string; description?: string; enum?: unknown[] }>;
    required?: string[];
  };
  deferLoading?: boolean;
  cli?: {
    command?: string;
    examples?: string[];
  };
  /**
   * Ordered prerequisite IDs from the dependency graph. Surfaced in
   * `sas help <action>` so agents see the full state-precondition chain
   * before invoking. Same data the runtime returns as `prerequisiteChain`
   * on failure.
   */
  prerequisites?: ReadonlyArray<string>;
  /**
   * Declared output keys for `${steps.<this-step-id>.outputs.<key>}`
   * references in plans. Surfaced in `sas help <action>` so agents can see
   * what's emitted before they pipe a step's outputs into the next step.
   * Mirrors the `outputSchema` field on the server's ToolDefinition.
   */
  outputs?: {
    type?: string;
    properties?: Record<string, { type?: string; description?: string }>;
    required?: string[];
  };
}

/**
 * Human-readable description of each prerequisite id. Mirrors the
 * dispatch in `prerequisite-graph.ts`'s `materializeStep`. Updated when
 * a new PrereqId is added to the graph (rare, controlled change).
 */
const PREREQ_LABELS: Record<string, string> = {
  project_bound: 'A project is bound (sas project bind <path>)',
  scene_active: 'A scene is active (sas scene activate <id>)',
  scene_exists: 'The referenced scene exists (sas scene list)',
  track_exists: 'The referenced track exists (sas track list)',
  track_role: 'The referenced track has the required role',
};

/**
 * Classify how a tool is reachable from the CLI today. Used to annotate
 * `sas list-actions` so agents can see at a glance which surface they get.
 */
type Surface = 'hand-written' | 'generated' | 'run-only';

function classifySurface(action: ActionInfo, handWrittenGroups: Map<string, Set<string>>): Surface {
  const grouping = inferGrouping(action);
  if (!grouping || !grouping.verb) return 'run-only';
  const verbs = handWrittenGroups.get(grouping.group);
  if (verbs?.has(grouping.verb)) return 'hand-written';
  // Generated only when the cached manifest exists — otherwise it's
  // effectively run-only until `sas refresh` runs.
  return loadCachedManifest() ? 'generated' : 'run-only';
}

async function fetchActions(client: SASClient, includeDeferred: boolean): Promise<ActionInfo[]> {
  const path = includeDeferred ? '/actions?include_deferred=true' : '/actions';
  const res = await client.get<ActionInfo[] | { actions: ActionInfo[] }>(path);
  if (!res.success || !res.data) return [];
  if (Array.isArray(res.data)) return res.data;
  return (res.data as { actions?: ActionInfo[] }).actions ?? [];
}

export function parseParamFlags(
  pairs: string[],
  schemaProps?: Record<string, { type?: string }>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const raw of pairs) {
    const eq = raw.indexOf('=');
    if (eq < 0) throw new Error(`expected KEY=VALUE, got: ${raw}`);
    const k = raw.slice(0, eq);
    const v = raw.slice(eq + 1);
    // When we know the schema and the property is declared as a string,
    // pass the value through as-is. This is load-bearing for engine track
    // IDs like `trackGuid=1442` — the engine wants the string "1442", not
    // the JS number 1442 (the C++ JSON validator rejects type mismatches).
    const declaredType = schemaProps?.[k]?.type;
    if (declaredType === 'string') {
      out[k] = v;
      continue;
    }
    // Heuristic coercion for everything else: bool, number, JSON shape,
    // string fallback. Used when the schema doesn't pin a type or the
    // manifest cache is missing.
    if (v === 'true') out[k] = true;
    else if (v === 'false') out[k] = false;
    else if (/^-?\d+$/.test(v)) out[k] = Number(v);
    else if (/^-?\d+\.\d+$/.test(v)) out[k] = Number(v);
    else if (v.length > 0 && (v[0] === '[' || v[0] === '{')) {
      // JSON-shaped value: tracks=[{...}], options={...}
      // Parse-or-pass-through so agents can compose nested structures.
      try {
        out[k] = JSON.parse(v);
      } catch {
        out[k] = v;
      }
    } else out[k] = v;
  }
  return out;
}

export function registerActionCommands(program: Command): void {
  // ── list-actions ──────────────────────────────────────────────────
  program
    .command('list-actions')
    .description('List every action the SAS server exposes (grouped by surface)')
    .option('--core-only', 'Hide deferred/low-traffic actions')
    .action(async (opts: { coreOnly?: boolean }) => {
      const client = new SASClient(program.opts());
      // Default = include deferred actions. Hiding them by default kept basic
      // mixing surfaces (volume/mute/pan/solo) invisible to agents that only
      // ran `sas list-actions`, pushing them toward generation actions
      // instead. `--core-only` preserves the legacy filtered view.
      const actions = await fetchActions(client, !opts.coreOnly);
      if (isJsonMode()) {
        console.log(JSON.stringify(actions, null, 2));
        return;
      }
      if (actions.length === 0) {
        console.log('(no actions visible)');
        return;
      }
      // Build the hand-written index from Commander's program tree once,
      // so each action's surface annotation is cheap.
      const handWrittenGroups = new Map<string, Set<string>>();
      for (const cmd of program.commands) {
        const verbs = new Set<string>();
        for (const sub of cmd.commands) verbs.add(sub.name());
        handWrittenGroups.set(cmd.name(), verbs);
      }
      // Group + sort actions so vague-prompt agents can scan by category
      // (track/mixer, scene, generation, etc.) rather than name-substring
      // matching across a flat list. Reuses the same `inferGrouping` that
      // builds the auto-generated CLI tree, so the structures align.
      //
      // The header below is load-bearing — without it agents seeing
      // `=== fx ===` then `dsl_get_track_fx` infer that the group is a
      // namespace and try `sas fx.dsl_get_track_fx` (dotted form), which
      // doesn't exist. The usage block tells them the actual call shapes
      // before they read the list.
      console.log(
        'WORKFLOWS (start here for multi-step goals)\n' +
        '  sas plan "<intent>" --plan-out plan.json   # produce a typed Plan with ordered steps\n' +
        '  sas validate plan.json                      # check the plan against current state\n' +
        '  sas apply plan.json                         # execute (auto-checkpoint, reversible)\n' +
        '  → Use this path whenever the goal needs more than one mutation.\n' +
        '\n' +
        'USAGE (single-action calls)\n' +
        '  sas <action> param=value param=value     # auto-routed; param names come from `sas help <action>`\n' +
        '  sas <group> <verb> [options]             # hand-written subcommand (when present)\n' +
        '  sas help <action>                        # full schema + examples for one action\n' +
        '\nExamples:\n' +
        '  sas plan "build a verse with bass and pads" --plan-out plan.json && sas apply plan.json\n' +
        '  sas dsl_track_create name=Bass role=bass\n' +
        '  sas track volume <track-id> 0.5\n' +
        '\nGroups below are display categories, not namespaces — call actions by name directly.\n'
      );
      const grouped = new Map<string, ActionInfo[]>();
      const uncategorized: ActionInfo[] = [];
      for (const a of actions) {
        const g = inferGrouping(a);
        if (g && g.group) {
          if (!grouped.has(g.group)) grouped.set(g.group, []);
          grouped.get(g.group)!.push(a);
        } else {
          uncategorized.push(a);
        }
      }
      const printAction = (a: ActionInfo): void => {
        const surface = classifySurface(a, handWrittenGroups);
        const surfaceTag = `[${surface}]`;
        const deferred = a.deferLoading ? '  [deferred]' : '';
        const short = (a.description ?? '').split('\n')[0].slice(0, 90);
        console.log(`  ${a.name}  ${surfaceTag}${deferred}\n    ${short}`);
      };
      const groupNames = Array.from(grouped.keys()).sort();
      for (const group of groupNames) {
        console.log(`\n=== ${group} ===`);
        const sortedActions = grouped.get(group)!.sort((x, y) => x.name.localeCompare(y.name));
        for (const a of sortedActions) printAction(a);
      }
      if (uncategorized.length > 0) {
        console.log('\n=== other ===');
        const sorted = uncategorized.sort((x, y) => x.name.localeCompare(y.name));
        for (const a of sorted) printAction(a);
      }
    });

  // ── help <action> ─────────────────────────────────────────────────
  program
    .command('help <action>')
    .description('Show schema + description for one action (man-page style)')
    .action(async (actionName: string) => {
      const client = new SASClient(program.opts());
      // Need the full registry for help on deferred tools too.
      const actions = await fetchActions(client, true);
      const found = actions.find((a) => a.name === actionName);
      if (!found) {
        console.error(`Unknown action: ${actionName}`);
        const names = actions.map((a) => a.name).slice(0, 40).join(', ');
        if (names) console.error(`Known actions include: ${names}${actions.length > 40 ? ', ...' : ''}`);
        process.exit(1);
      }
      if (isJsonMode()) {
        console.log(JSON.stringify(found, null, 2));
        return;
      }
      renderHelp(found);
    });

  // ── describe <action> ─────────────────────────────────────────────
  // Alias of `help` plus examples and surface annotation. Designed for
  // agent consumption: under `--json`, returns the full action object so
  // the calling agent can introspect schema + examples in one call.
  program
    .command('describe <action>')
    .description('Show schema, examples, and CLI surface annotation for one action')
    .action(async (actionName: string) => {
      const client = new SASClient(program.opts());
      const actions = await fetchActions(client, true);
      const found = actions.find((a) => a.name === actionName);
      if (!found) {
        console.error(`Unknown action: ${actionName}`);
        process.exit(1);
      }
      if (isJsonMode()) {
        console.log(JSON.stringify(found, null, 2));
        return;
      }
      const handWrittenGroups = new Map<string, Set<string>>();
      for (const cmd of program.commands) {
        const verbs = new Set<string>();
        for (const sub of cmd.commands) verbs.add(sub.name());
        handWrittenGroups.set(cmd.name(), verbs);
      }
      const surface = classifySurface(found, handWrittenGroups);
      renderHelp(found);
      console.log(`SURFACE`);
      console.log(`  ${surface}`);
      console.log('');
      const examples = found.cli?.examples ?? deriveDefaultExamples(found);
      if (examples.length > 0) {
        console.log('EXAMPLES');
        for (const e of examples) console.log(`  ${e}`);
        console.log('');
      }
    });

  // ── examples <action> ─────────────────────────────────────────────
  // Just the example lines, one per line, for shell-friendly piping.
  program
    .command('examples <action>')
    .description('Print example invocations of an action, one per line')
    .action(async (actionName: string) => {
      const client = new SASClient(program.opts());
      const actions = await fetchActions(client, true);
      const found = actions.find((a) => a.name === actionName);
      if (!found) {
        console.error(`Unknown action: ${actionName}`);
        process.exit(1);
      }
      const examples = found.cli?.examples ?? deriveDefaultExamples(found);
      if (isJsonMode()) {
        console.log(JSON.stringify(examples, null, 2));
        return;
      }
      for (const e of examples) console.log(e);
    });

  // ── run <action> ──────────────────────────────────────────────────
  const runCmd = program
    .command('run <action> [params...]')
    .description('Dispatch an action against POST /api/v1/execute. Params accept either bare KEY=VALUE positional args or -p flags.')
    .option('-p, --param <kv...>', 'Repeatable --param KEY=VALUE (alternative to bare positional args)')
    .option('--json-body <json>', 'Full params as a JSON string (overrides positional/--param)')
    .allowUnknownOption(false)
    .action(
      async (
        actionName: string,
        positionalParams: string[] | undefined,
        opts: { param?: string[]; jsonBody?: string },
      ) => {
        const client = new SASClient(program.opts());
        let params: Record<string, unknown> = {};
        if (opts.jsonBody) {
          try {
            params = JSON.parse(opts.jsonBody) as Record<string, unknown>;
          } catch (err) {
            console.error(`--json-body is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
            process.exit(2);
          }
        } else {
          // Accept BOTH bare positional `key=value` args and `-p key=value` flags.
          // This lets agents type the form they discovered (the hint in error
          // messages says `tracks=[...]`, agents naturally try that as a
          // positional arg). Bare and -p form are interchangeable; mixing is OK.
          const allKvPairs = [...(positionalParams ?? []), ...(opts.param ?? [])];
          if (allKvPairs.length > 0) {
            // Look up the action's schema in the cached manifest so
            // string-typed properties (e.g. `trackGuid`, `presetPath`)
            // don't get coerced to numbers when the value is numeric-
            // looking. Falls back to heuristic-only when the manifest
            // is missing — same behavior as before.
            const cached = loadCachedManifest();
            const schemaProps =
              cached?.find((a) => a.name === actionName)?.inputSchema?.properties;
            try {
              params = parseParamFlags(allKvPairs, schemaProps);
            } catch (err) {
              console.error(err instanceof Error ? err.message : String(err));
              process.exit(2);
            }
          }
        }
        // Use the double-envelope helpers so an inner-tool failure becomes
        // exit code 2 (not 0), and so that nextSteps + remediation render
        // in human mode just like every other CLI subcommand.
        const envelope = await client.execute<OperationResultLike>(actionName, params);
        printToolResult<OperationResultLike>(envelope);
        process.exit(exitCodeFromToolResult(envelope));
      },
    );
  // Mirror the top-level --help on the subcommand so `sas run <action> --help`
  // always works even if Commander gets confused by unknown options upstream.
  runCmd.addHelpText(
    'after',
    `
Examples:
  sas run compose_scene --json-body '{"description":"lo-fi","sceneName":"Verse","tracks":[...]}'
  sas run dsl_track_create -p name=Bass -p role=bass
  sas --json run project_get_status
`,
  );
}

/**
 * Derive a default examples list from the schema when `cli.examples` is
 * absent. We always include a `sas run <name>` form (works for every tool)
 * and, when grouping is inferable, a more ergonomic `sas <group> <verb>`
 * form using kebab-cased flags.
 */
function deriveDefaultExamples(action: ActionInfo): string[] {
  const out: string[] = [];
  const grouping = inferGrouping(action);
  const props = action.inputSchema?.properties ?? {};
  const required = action.inputSchema?.required ?? [];

  // Build a sample `-p` chain for the run-form using the required properties.
  const reqPairs = required.map((p) => `-p ${p}=<${p}>`).join(' ');
  out.push(`sas run ${action.name}${reqPairs ? ' ' + reqPairs : ''}`);

  if (grouping?.verb) {
    const reqFlags = required
      .map((p) => `--${p.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()} <${p}>`)
      .join(' ');
    out.push(`sas ${grouping.group} ${grouping.verb}${reqFlags ? ' ' + reqFlags : ''}`);
  }

  // If there's at least one prop, add a JSON-body form as a third example.
  if (Object.keys(props).length > 0) {
    const sample: Record<string, string> = {};
    for (const p of required) sample[p] = `<${p}>`;
    out.push(`sas run ${action.name} --json-body '${JSON.stringify(sample)}'`);
  }

  return out;
}

// Exported for unit tests. The rendering logic is the agent-facing
// surface for `sas help <action>`; pinning it down with a snapshot-style
// test prevents accidental drift in section order, header text, or
// missing fields like `outputs`.
export function renderHelp(action: ActionInfo): void {
  const lines: string[] = [];
  lines.push(`NAME`);
  lines.push(`  ${action.name}${action.deferLoading ? '  [deferred]' : ''}`);
  lines.push('');
  if (action.description) {
    lines.push('DESCRIPTION');
    for (const l of action.description.split('\n')) lines.push(`  ${l}`);
    lines.push('');
  }
  const props = action.inputSchema?.properties ?? {};
  const required = new Set(action.inputSchema?.required ?? []);
  const propKeys = Object.keys(props);
  if (propKeys.length > 0) {
    lines.push('INPUTS');
    for (const k of propKeys) {
      const p = props[k] as { type?: string; description?: string; enum?: unknown[]; default?: unknown } | undefined;
      // Mark required vs optional explicitly so agents can scan at a glance
      // which params they are expected to provide vs which have defaults.
      const req = required.has(k) ? ' (required)' : ' (optional)';
      const type = p?.type ?? 'unknown';
      const enumHint = p?.enum ? ` — one of: ${p.enum.join(', ')}` : '';
      const defaultHint = p?.default !== undefined
        ? ` — default: ${JSON.stringify(p.default)}`
        : '';
      lines.push(`  ${k} : ${type}${req}${enumHint}${defaultHint}`);
      if (p?.description) lines.push(`    ${p.description}`);
    }
    lines.push('');
  }
  const outputProps = action.outputs?.properties ?? {};
  const outputKeys = Object.keys(outputProps);
  if (outputKeys.length > 0) {
    const requiredOut = new Set(action.outputs?.required ?? []);
    lines.push(`OUTPUTS (downstream as \${steps.<this-step-id>.outputs.<key>})`);
    for (const k of outputKeys) {
      const p = outputProps[k];
      const type = p?.type ?? 'unknown';
      const req = requiredOut.has(k) ? ' (always)' : ' (sometimes)';
      lines.push(`  ${k} : ${type}${req}`);
      if (p?.description) lines.push(`    ${p.description}`);
    }
    lines.push('');
  }
  if (action.prerequisites && action.prerequisites.length > 0) {
    lines.push('PREREQUISITES (in order — same data the runtime returns on failure)');
    action.prerequisites.forEach((id, i) => {
      const label = PREREQ_LABELS[id] ?? id;
      lines.push(`  ${i + 1}. ${id}  — ${label}`);
    });
    lines.push('');
    lines.push(`  Tip: \`sas plan "<your goal>"\` returns a typed plan that walks the chain end-to-end.`);
    lines.push('');
  }
  lines.push('USAGE');
  lines.push(`  sas ${action.name} key=value key=value     # bare positional KV (recommended)`);
  lines.push(`  sas run ${action.name} -p key=value ...    # explicit --param flags`);
  lines.push(`  sas run ${action.name} --json-body '{"key":"value"}'`);
  if (propKeys.length > 0 && propKeys.some((k) => !required.has(k))) {
    lines.push('');
    lines.push('  Optional params use defaults if omitted. Override any of them via the forms above.');
  }
  console.log(lines.join('\n'));
}
