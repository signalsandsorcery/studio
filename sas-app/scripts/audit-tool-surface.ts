/**
 * Tool-surface parity audit.
 *
 * Iterates the live ToolRegistry (after `register-all-tools` has run) and
 * verifies each tool meets the CLI surface contract:
 *
 *   1. The tool is reachable via `sas run <name>` (always true unless
 *      explicitly excluded — `sas run` accepts any registered action).
 *   2. The tool's name + inputSchema can be rendered by `sas help <name>`
 *      (i.e. the description and inputSchema parse without throwing).
 *   3. Soft check: `tool.cli?.examples` is populated. We warn rather than
 *      fail until the metadata backfill is complete.
 *   4. Prerequisite-graph drift gate: regenerates
 *      `prerequisite-graph.generated.ts` and fails if `git diff` shows any
 *      drift (a developer added/removed a prereq helper call without
 *      regenerating the graph).
 *   5. Inverse drift: every tool name that appears in `TOOL_PREREQUISITES`
 *      must still resolve to a registered tool whose source file imports
 *      at least one prereq helper. Catches the "graph entry exists but the
 *      tool no longer needs it" mode.
 *
 * Per the project plan (best practice for agent-consumed surfaces),
 * we deliberately do NOT audit "every tool has a YAML plan" — MCP plans
 * stay outcome-shaped, not 1:1.
 *
 * Run with:
 *   npx ts-node scripts/audit-tool-surface.ts
 *   AUDIT_STRICT_EXAMPLES=true npx ts-node scripts/audit-tool-surface.ts
 *     (treats missing `cli.examples` as a hard failure, not a warning)
 */

import * as path from 'path';
import * as fs from 'fs';
import { execSync } from 'child_process';
import { ToolRegistry } from '../src/main/services/tool-registry';
import { registerAllTools } from '../src/main/tools/register-all-tools';
import { TOOL_PREREQUISITES } from '../src/main/services/prerequisite-graph.generated';

type CheckStatus = 'PASS' | 'FAIL' | 'WARN';

interface CheckResult {
  status: CheckStatus;
  message: string;
}

interface AuditEntry {
  tool: string;
  checks: Record<string, CheckResult>;
}

const STRICT_EXAMPLES = process.env.AUDIT_STRICT_EXAMPLES === 'true';

function ok(message: string): CheckResult {
  return { status: 'PASS', message };
}
function fail(message: string): CheckResult {
  return { status: 'FAIL', message };
}
function warn(message: string): CheckResult {
  return { status: 'WARN', message };
}

function auditTool(tool: ReturnType<ToolRegistry['get']>): AuditEntry {
  if (!tool) {
    return { tool: '<unknown>', checks: { exists: fail('tool is undefined') } };
  }
  const checks: Record<string, CheckResult> = {};

  // 1. Reachable via `sas run <name>` — every registered tool satisfies
  //    this by default, since `/api/v1/execute` accepts the registry name.
  checks.runReachable = ok(`sas run ${tool.name}`);

  // 2. Schema renderable by `sas help`.
  if (!tool.description || tool.description.trim().length === 0) {
    checks.helpRenderable = fail('description is empty — `sas help` would render no DESCRIPTION block');
  } else if (!tool.inputSchema || tool.inputSchema.type !== 'object') {
    checks.helpRenderable = fail('inputSchema is not a valid JSON-Schema object');
  } else {
    checks.helpRenderable = ok('renders ok');
  }

  // 3. `cli.examples` populated.
  if (!tool.cli) {
    checks.examples = STRICT_EXAMPLES
      ? fail('no cli metadata; add cli.examples for first-class CLI surface')
      : warn('no cli metadata — generated CLI command will use derived examples');
  } else if (!tool.cli.examples || tool.cli.examples.length === 0) {
    checks.examples = STRICT_EXAMPLES
      ? fail('cli.examples is empty')
      : warn('cli.examples is empty — generated CLI command will use derived examples');
  } else {
    checks.examples = ok(`${tool.cli.examples.length} example(s)`);
  }

  return { tool: tool.name, checks };
}

// ---------------------------------------------------------------------------
// Prerequisite-graph drift checks
// ---------------------------------------------------------------------------

const PROJECT_ROOT = path.resolve(__dirname, '..');
const GRAPH_FILE = path.join(
  PROJECT_ROOT,
  'src/main/services/prerequisite-graph.generated.ts'
);
const SCAN_DIRS = [
  path.join(PROJECT_ROOT, 'src/main/tools'),
  path.join(PROJECT_ROOT, 'src/main/workflows'),
];

function regenerateGraphAndCheckDrift(): { ok: boolean; message: string } {
  // Regenerate in-place, then `git diff` to detect drift.
  try {
    // -P tsconfig.scripts.json (same as the generate:prereq-graph npm script)
    // instead of inline --compiler-options JSON: cmd.exe doesn't treat single
    // quotes as quoting, so the JSON reached ts-node mangled on Windows.
    execSync(
      `npx ts-node --transpile-only -P tsconfig.scripts.json scripts/generate-prereq-graph.ts`,
      { cwd: PROJECT_ROOT, stdio: 'pipe' }
    );
  } catch (err) {
    return {
      ok: false,
      message: `prereq-graph generator failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  let diff = '';
  try {
    diff = execSync(`git diff -- "${GRAPH_FILE}"`, {
      cwd: PROJECT_ROOT,
      encoding: 'utf8',
    });
  } catch (err) {
    return {
      ok: false,
      message: `git diff failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (diff.trim().length > 0) {
    return {
      ok: false,
      message:
        'prerequisite-graph.generated.ts is out of date. Run `npm run generate:prereq-graph` and commit the result.',
    };
  }
  return { ok: true, message: 'graph clean' };
}

function findToolSourceFile(toolName: string): string | undefined {
  // Heuristic: scan `src/main/tools/**` and `src/main/workflows/**` for a
  // file containing `name: '<toolName>'` (single or double quotes).
  function recurse(dir: string): string | undefined {
    if (!fs.existsSync(dir)) return undefined;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === '__tests__') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = recurse(full);
        if (found) return found;
      } else if (entry.isFile() && /\.ts$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
        const text = fs.readFileSync(full, 'utf8');
        const re = new RegExp(`name:\\s*['"\`]${toolName}['"\`]`);
        if (re.test(text)) return full;
      }
    }
    return undefined;
  }
  for (const dir of SCAN_DIRS) {
    const found = recurse(dir);
    if (found) return found;
  }
  return undefined;
}

function checkInverseDrift(): { ok: boolean; failures: string[] } {
  const failures: string[] = [];
  // Match both relative and deep imports of the helpers module:
  //   ./lib/prerequisites
  //   ../tools/lib/prerequisites
  //   ../../main/tools/lib/prerequisites
  const helperImportRe = /from\s+['"][^'"]*lib\/prerequisites['"]/;
  for (const toolName of Object.keys(TOOL_PREREQUISITES)) {
    const source = findToolSourceFile(toolName);
    if (!source) {
      failures.push(
        `${toolName}: graph entry exists but no source file declares a tool with this name (run \`npm run generate:prereq-graph\` to refresh).`
      );
      continue;
    }
    const text = fs.readFileSync(source, 'utf8');
    if (!helperImportRe.test(text)) {
      failures.push(
        `${toolName}: graph entry exists but ${path.relative(PROJECT_ROOT, source)} no longer imports any prereq helper.`
      );
    }
  }
  return { ok: failures.length === 0, failures };
}

function main(): void {
  // Stand the registry up.
  const registry = ToolRegistry.getInstance();
  registry.clear();
  registerAllTools();

  const tools = registry.listTools({ includeDeferred: true });
  if (tools.length === 0) {
    console.error('audit-tool-surface: no tools registered (registerAllTools failed?)');
    process.exit(1);
  }

  const entries: AuditEntry[] = tools.map((info) => auditTool(registry.get(info.name)));

  // Tally + print
  let passes = 0;
  let warns = 0;
  let fails = 0;
  const failures: string[] = [];
  const warnings: string[] = [];

  for (const e of entries) {
    let toolFailed = false;
    let toolWarned = false;
    for (const [check, result] of Object.entries(e.checks)) {
      if (result.status === 'FAIL') {
        toolFailed = true;
        failures.push(`${e.tool}.${check}: ${result.message}`);
      } else if (result.status === 'WARN') {
        toolWarned = true;
        warnings.push(`${e.tool}.${check}: ${result.message}`);
      }
    }
    if (toolFailed) fails++;
    else if (toolWarned) warns++;
    else passes++;
  }

  console.log(`Tool surface audit — ${entries.length} tools`);
  console.log(`  ${passes} pass, ${warns} warn, ${fails} fail`);

  if (warnings.length > 0) {
    console.log('');
    console.log(`WARNINGS (${warnings.length}):`);
    for (const w of warnings) console.log(`  - ${w}`);
  }

  // Prereq-graph drift gate — the AST walker must not produce changes
  // relative to the committed file.
  console.log('');
  console.log('Prerequisite-graph drift gate:');
  const drift = regenerateGraphAndCheckDrift();
  if (drift.ok) {
    console.log('  PASS — generated graph matches the committed file');
  } else {
    console.error(`  FAIL — ${drift.message}`);
    failures.push(`prereq-graph drift: ${drift.message}`);
  }

  // Inverse drift — every entry in the generated graph must point at a
  // real tool whose source still imports a prereq helper.
  console.log('Prerequisite-graph inverse drift:');
  const inverse = checkInverseDrift();
  if (inverse.ok) {
    console.log(
      `  PASS — ${Object.keys(TOOL_PREREQUISITES).length} graph entries all backed by helper-importing source files`
    );
  } else {
    for (const f of inverse.failures) {
      console.error(`  FAIL — ${f}`);
      failures.push(`prereq-graph inverse drift: ${f}`);
    }
  }

  if (failures.length > 0) {
    console.log('');
    console.error(`FAILURES (${failures.length}):`);
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }

  // Soft warnings don't fail the build unless STRICT mode is on.
  process.exit(0);
}

main();
