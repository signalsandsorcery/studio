#!/usr/bin/env node
/**
 * `sas` — Signals & Sorcery Studio CLI.
 *
 * Wraps the local HTTP API (default http://localhost:7655) so shell-capable
 * agents (Claude Code, OpenClaw, terminal users) can drive the workstation
 * with composable shell pipelines:
 *
 *   sas scene_create --name "Verse" | jq .data.sceneId
 *   sas dsl_track_create --scene-id "abc" --name "Bass" --role bass
 *   sas events stream | grep 'track:created'
 *
 * Tools are auto-discovered from /api/v1/actions, so adding a new tool to the
 * ToolRegistry adds a CLI subcommand for free.
 *
 * See Section 23.2 of docs-ai-planning/ai-orchestration-design.md for design.
 */

import * as fs from 'fs';
import * as path from 'path';
import { quitApp, startApp } from './app-process';
import { windowsCommand } from './windows-command';
import { ApiClient, type JobState, type ToolInfo } from './api-client';
import { readDoorToken, readDoorUrl } from './door';
import { parseArgv, type InputSchema } from './argv';
import { forPeople, planForPeople } from './for-people';
import { comesFromElsewhere, readGiven } from './given-json';

const PROGRAM = 'sas';

interface ParsedArgv {
  flags: { pretty: boolean; human: boolean; quiet: boolean; help: boolean; baseUrl?: string };
  rest: string[];
}

/** Pull out top-level flags before subcommand dispatch. */
function extractTopFlags(argv: string[]): ParsedArgv {
  const out: ParsedArgv = { flags: { pretty: false, human: false, quiet: false, help: false }, rest: [] };
  let i = 0;
  while (i < argv.length) {
    const t = argv[i];
    if (t === '--pretty') { out.flags.pretty = true; i++; continue; }
    if (t === '--human') { out.flags.human = true; i++; continue; }
    if (t === '--json' && !argv[i + 1]?.startsWith('{') && !comesFromElsewhere(argv[i + 1])) { i++; continue; } // it prints JSON anyway
    if (t === '--quiet') { out.flags.quiet = true; i++; continue; }
    if (t === '--help' || t === '-h') { out.flags.help = true; i++; continue; }
    if (t === '--api') { out.flags.baseUrl = argv[i + 1]; i += 2; continue; }
    out.rest.push(t);
    i++;
  }
  return out;
}

type Flags = ParsedArgv['flags'];

/** The answer: JSON, or with --human text, a refusal then on stderr. */
function print(value: unknown, flags: Pick<Flags, 'pretty' | 'human'>): void {
  if (value === undefined) return;
  if (!flags.human) {
    process.stdout.write(JSON.stringify(value, null, flags.pretty ? 2 : 0) + '\n');
    return;
  }
  const said = forPeople(value);
  (said.refused ? process.stderr : process.stdout).write(`${said.text}\n`);
}

function printError(message: string, quiet: boolean): void {
  if (!quiet) process.stderr.write(`${PROGRAM}: ${message}\n`);
}

const EXIT_CODES = `EXIT CODES
  0  Done
  1  Refused, failed, unknown or not reached; also a plan that is not valid, words whose tool still
     lacks something, and a job that failed or was cancelled
  2  The parameters of an action were not understood; it was not run
  4  jobs wait: the time is over and the job still runs`;

/** The program's own commands: how each is written, and what it does. Every tool of the app is one more. */
export const COMMANDS: readonly (readonly [usage: string, does: string])[] = [
  ['<action> [--key value]...', 'Run a tool action by name'],
  ['run <action> [-p key=value]...', "The same, as the app's hints write it"],
  ['<words> [--key value]...', `The same, by its words (for example: ${PROGRAM} scene create)`],
  ['plan "<words>"', 'Say which tool the words lead to, and what has to be there first; nothing is run'],
  ['list-actions', 'List the curated tool actions'],
  ['tool_search --query "<terms>"', 'Search for tools (incl. hidden ones) by topic'],
  ['help [action]', 'Show usage for a specific action'],
  ['health', 'Check that the API is reachable'],
  ['start [--no-window]', 'Start Studio and wait until it can work; without a window nothing is shown or asked'],
  ['quit [--discard-unsaved]', 'Quit Studio as its menu does; the open song is kept. Refused while its last changes could not be saved, unless they may go'],
  ['command add|remove|status', 'Windows: put sas on your PATH, take it off, or say which sas runs'],
  ['status', 'Say what runs: API, engine, database, sign-in, project'],
  ['events stream [--filter <name>]', 'Stream typed domain events (SSE); with a filter, those with it in their name'],
  ['jobs list [--status <s>]', 'List background jobs'],
  ['jobs get <id>', "Get one job's state"],
  ['jobs wait <id> [--timeout <ms>]', 'Wait until a job ends (default: five minutes)'],
  ['jobs cancel <id>', 'Cancel a running job'],
];

function topLevelHelp(): string {
  return `${PROGRAM} — Signals & Sorcery Studio CLI

USAGE
${COMMANDS.map(([usage, does]) => `  ${PROGRAM} ${usage.padEnd(32)}${does}`).join('\n')}

ON EVERY ACTION
  --json '{…}'             The parameters as JSON; --json @plan.json from a file, --json - from what is piped in
  --idempotency-key <key>  Safe to repeat: the same key, action and parameters answer the first result

GLOBAL FLAGS
  --human             The answer as text to read; without it, it is JSON
  --pretty            Indent JSON output (default: compact, pipe-friendly)
  --quiet             Suppress error messages on stderr
  --api <url>         Override API base URL (default $SAS_API_URL, or where Studio listens)
  -h, --help          Show this help
  --version           Show Studio's version

DISCOVERY
  list-actions shows the curated default surface. Many tools (deck control,
  transitions, rendering, planning, bulk generation) are hidden by default
  to keep the listing short — reach them via tool_search:
      ${PROGRAM} tool_search --query "deck"          # find deck_play, deck_stop, ...
      ${PROGRAM} tool_search --query "transition"    # find transition_* tools
      ${PROGRAM} tool_search --query "render"        # find render_* tools
  Tool names returned by tool_search can be invoked directly with
  '${PROGRAM} <name> --flag value' — no special path needed.

EXAMPLES
  ${PROGRAM} scene_create --name "Verse"
  ${PROGRAM} dsl_track_create --scene-id "$SCENE" --name Bass --role bass
  ${PROGRAM} dsl_set_track_fx --track Bass --category reverb --enabled --preset 3
  ${PROGRAM} plan create --intent "a lo-fi beat" | ${PROGRAM} apply --json -
  ${PROGRAM} events stream --filter track:created

${EXIT_CODES}
`;
}

function actionHelp(tool: ToolInfo): string {
  const props = tool.inputSchema.properties ?? {};
  const required = new Set(tool.inputSchema.required ?? []);
  const lines: string[] = [];
  lines.push(`${tool.name} — ${tool.description || '(no description)'}`);
  lines.push('');
  lines.push('USAGE');
  lines.push(`  ${PROGRAM} ${tool.name} ${Object.keys(props).map(k => `[--${camelToKebab(k)} <value>]`).join(' ') || '[no parameters]'}`);
  if (Object.keys(props).length > 0) {
    lines.push('');
    lines.push('PARAMETERS');
    for (const [key, prop] of Object.entries(props)) {
      const t = Array.isArray(prop.type) ? prop.type.join('|') : (prop.type ?? 'any');
      const req = required.has(key) ? ' (required)' : '';
      const desc = prop.description ? ` — ${prop.description}` : '';
      lines.push(`  --${camelToKebab(key)} <${t}>${req}${desc}`);
    }
  }
  if (tool.cli?.command) lines.push('', 'BY ITS WORDS', `  ${PROGRAM} ${tool.cli.command}`);
  if (tool.cli?.examples?.length) lines.push('', 'EXAMPLES', ...tool.cli.examples.map((example) => `  ${example}`));
  if (tool.prerequisites && tool.prerequisites.length > 0) {
    lines.push('');
    lines.push('PREREQUISITES');
    lines.push(`  This tool requires the following state (in order):`);
    for (const id of tool.prerequisites) {
      lines.push(`    - ${id}`);
    }
    lines.push(`  When unmet, the response carries remediation.prerequisiteChain[]`);
    lines.push(`  with the exact next-step command to run.`);
  }
  lines.push('');
  lines.push('OUTPUT');
  lines.push('  JSON OperationResult on stdout. Pipe to `jq` to extract fields.');
  if (tool.outputs?.properties) {
    lines.push('');
    lines.push('OUTPUT FIELDS (in changes.*)');
    for (const [key, prop] of Object.entries(tool.outputs.properties)) {
      const t = prop.type ?? 'any';
      const desc = prop.description ? ` — ${prop.description}` : '';
      lines.push(`  ${key} <${t}>${desc}`);
    }
  }
  lines.push('');
  lines.push('FAILURE ENVELOPE');
  lines.push('  On failure, response includes:');
  lines.push('    - error: short message');
  lines.push('    - remediation.{reason,fix,cli,mcp,category,prerequisiteChain[]}');
  lines.push('    - clarification.{question,options[]} when the request was ambiguous');
  lines.push('', EXIT_CODES);
  return lines.join('\n');
}

function camelToKebab(s: string): string {
  return s.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

/** The tool that the first words name, and what is left for it: its name, `run` and its name, or its command's words. */
async function actionOf(client: ApiClient, words: readonly string[]): Promise<{ tool: ToolInfo | null; name: string; rest: string[] }> {
  const [first = '', ...after] = words[0] === 'run' && words[1] !== undefined && !words[1].startsWith('-') ? words.slice(1) : words;
  // Include deferred tools so chat-plugin agents can invoke any tool they
  // discovered via tool_search. Without this, deferred tools like scene_create
  // resolve to "unknown action" even though /api/v1/actions?include_deferred=true
  // clearly advertises them. The user-facing `list-actions` command intentionally
  // keeps the curated surface (no include_deferred) to avoid clutter.
  const actions = await client.listActions({ includeDeferred: true });
  const named = actions.find((a) => a.name === first);
  if (named) return { tool: named, name: first, rest: after };
  for (let n = Math.min(4, words.length); n >= 1; n--) {
    const said = words.slice(0, n).join(' ');
    const tool = actions.find((a) => a.cli?.command === said);
    if (tool) return { tool, name: tool.name, rest: words.slice(n) };
  }
  return { tool: null, name: first, rest: after };
}

/** The refusal code the registry answers for a tool the open project cannot run (core-tool-result.ts). */
const UNSUPPORTED_REFUSAL = 'unsupported_in_core_project';

/**
 * S-871 P12: the app's typed refusal of an action the listing left out, or null (an unknown name, a network error).
 * Only a refusal is returned: a listed-out tool is refused before any handler runs, so this never runs a tool.
 */
async function typedRefusal(client: ApiClient, action: string, rest: string[]): Promise<Record<string, unknown> | null> {
  try {
    const result = await client.execute(action, parseArgv(rest, { type: 'object' }, readGiven).params);
    if (result === null || typeof result !== 'object') return null;
    const r = result as Record<string, unknown>;
    return r.success === false && r.error === UNSUPPORTED_REFUSAL ? r : null;
  } catch {
    return null;
  }
}

async function cmdListActions(client: ApiClient, flags: Flags): Promise<number> {
  const [curated, full] = await Promise.all([
    client.listActions(),
    client.listActions({ includeDeferred: true }),
  ]);
  const hiddenCount = Math.max(0, full.length - curated.length);
  const codes = "exit codes: 0 done, 1 refused or failed, 2 parameters not understood, 4 'jobs wait' ran out of time";
  if (flags.pretty || flags.human) {
    // Human-readable: name + description, alphabetized
    const sorted = [...curated].sort((a, b) => a.name.localeCompare(b.name));
    for (const a of sorted) {
      process.stdout.write(`${a.name}\n  ${a.description || '(no description)'}\n`);
    }
    if (hiddenCount > 0) {
      process.stdout.write(`\n[${hiddenCount} more tools hidden by default — discover them via:`);
      process.stdout.write(`\n   ${PROGRAM} tool_search --query "<topic>"   (e.g. "deck", "transition", "render", "plan")]\n`);
    }
    process.stdout.write(`\n[${codes}]\n`);
  } else {
    // Pipe-friendly: JSON array, with a deferred-count hint on stderr so
    // the agent sees it without polluting the JSON payload on stdout.
    print(curated.map((a) => ({ name: a.name, description: a.description })), flags);
    if (hiddenCount > 0) {
      process.stderr.write(
        `${PROGRAM}: hint: ${hiddenCount} additional tool(s) hidden by default. ` +
          `Use '${PROGRAM} tool_search --query "<topic>"' to find them (e.g. deck, transition, render, plan).\n`,
      );
    }
    process.stderr.write(`${PROGRAM}: ${codes}\n`);
  }
  return 0;
}

async function cmdHelp(
  client: ApiClient,
  rest: string[],
  _flags: Flags
): Promise<number> {
  if (rest.length === 0) {
    process.stdout.write(topLevelHelp());
    return 0;
  }
  const { tool, name: action } = await actionOf(client, rest);
  if (!tool) {
    process.stderr.write(`${PROGRAM}: unknown action: ${action}\n`);
    return 1;
  }
  process.stdout.write(actionHelp(tool) + '\n');
  return 0;
}

async function cmdHealth(client: ApiClient, flags: Flags): Promise<number> {
  const result = await client.health();
  print(result, flags);
  return 0;
}

async function cmdStatus(client: ApiClient, flags: Flags): Promise<number> {
  print(await client.status(), flags);
  return 0;
}

async function cmdEvents(client: ApiClient, rest: string[]): Promise<number> {
  const sub = rest[0];
  if (sub !== 'stream') {
    process.stderr.write(`${PROGRAM}: events: expected 'stream' subcommand\n`);
    return 1;
  }
  const { params } = parseArgv(rest.slice(1), { type: 'object', properties: { filter: { type: 'string' } } });
  const wanted = params.filter as string | undefined;
  // One JSON object per line so consumers can `| jq` or `| grep`
  for await (const ev of client.streamEvents()) {
    const type = (ev.data as { type?: unknown } | null)?.type;
    if (wanted !== undefined && ![ev.event, type].some((name) => typeof name === 'string' && name.includes(wanted))) continue;
    process.stdout.write(JSON.stringify({ event: ev.event, data: ev.data }) + '\n');
  }
  return 0;
}

const STILL_RUNNING = 4;
/** A request that waits longer is given up by Node itself after five minutes. */
const LONGEST_WAIT_MS = 60_000;

/** The job as it ended, or as it is when the time is over. */
async function waitFor(client: ApiClient, id: string, timeout: number): Promise<JobState> {
  const until = Date.now() + timeout;
  for (;;) {
    try {
      return await client.waitJob(id, Math.max(1, Math.min(until - Date.now(), LONGEST_WAIT_MS)));
    } catch (err) {
      if (!(err instanceof Error && err.message.includes('timed out after'))) throw err;
    }
    if (Date.now() >= until) return await client.getJob(id);
  }
}

async function cmdJobs(client: ApiClient, rest: string[], flags: Flags): Promise<number> {
  const sub = rest[0];
  if (sub === 'list') {
    const { params } = parseArgv(rest.slice(1), {
      type: 'object',
      properties: { status: { type: 'string' } },
    });
    const jobs = await client.listJobs(params.status as string | undefined);
    print(jobs, flags);
    return 0;
  }
  if (sub === 'get') {
    const id = rest[1];
    if (!id) { process.stderr.write(`${PROGRAM}: jobs get: missing <id>\n`); return 1; }
    const job = await client.getJob(id);
    print(job, flags);
    return 0;
  }
  if (sub === 'wait') {
    const id = rest[1];
    if (!id) { process.stderr.write(`${PROGRAM}: jobs wait: missing <id>\n`); return 1; }
    const { params } = parseArgv(rest.slice(2), {
      type: 'object',
      properties: { timeout: { type: 'number' } },
    });
    const timeout = (params.timeout as number | undefined) ?? 300000;
    const job = await waitFor(client, id, timeout);
    print(job, flags);
    if (job.status === 'queued' || job.status === 'running') {
      process.stderr.write(`${PROGRAM}: job ${id} is still ${job.status} after ${timeout} ms\n`);
      return STILL_RUNNING;
    }
    return job.status === 'completed' ? 0 : 1;
  }
  if (sub === 'cancel') {
    const id = rest[1];
    if (!id) { process.stderr.write(`${PROGRAM}: jobs cancel: missing <id>\n`); return 1; }
    const result = await client.cancelJob(id);
    print(result, flags);
    return result.cancelled ? 0 : 1;
  }
  process.stderr.write(`${PROGRAM}: jobs: unknown subcommand: ${sub ?? '(none)'}\n`);
  return 1;
}

async function cmdAction(
  client: ApiClient,
  words: string[],
  flags: Flags
): Promise<number> {
  const { tool, name: action, rest } = await actionOf(client, words);
  if (!tool && words[0] === 'plan' && words.length > 1 && !words.slice(1).some((word) => word.startsWith('-'))) {
    const plan = await client.planForGoal(words.slice(1).join(' '));
    if (flags.human) process.stdout.write(`${planForPeople(plan)}\n`);
    else print(plan, flags);
    return plan.prerequisiteChain.some((step) => step.status === 'missing') ? 1 : 0;
  }
  if (!tool) {
    // S-871 P12 (D-714, D-499): /actions leaves out the tools the open project cannot run (recording_start in the
    // preview). Ask the app anyway: its typed refusal (unsupported_in_core_project + words) beats "unknown action".
    const refused = await typedRefusal(client, action, rest);
    if (refused !== null) {
      print(refused, flags);
      return 1;
    }
    process.stderr.write(
      `${PROGRAM}: unknown action: ${action}\n` +
        `Try:\n` +
        `  ${PROGRAM} list-actions                           # curated default surface\n` +
        `  ${PROGRAM} tool_search --query "${action.replace(/_/g, ' ').slice(0, 40)}"  # search hidden tools by topic\n` +
        `(Many tools are hidden by default — tool_search reaches both surfaces.)\n`,
    );
    return 1;
  }
  if (flags.help) {
    process.stdout.write(actionHelp(tool) + '\n');
    return 0;
  }
  let parsed: ReturnType<typeof parseArgv>;
  try {
    parsed = parseArgv(rest, tool.inputSchema as InputSchema, readGiven);
  } catch (err) {
    printError(err instanceof Error ? err.message : String(err), flags.quiet);
    return 2;
  }

  // Warn about unknown flags but don't fail — schema may evolve faster than callers
  // Every tool takes it: the same key, tool and parameters answer the first result again.
  const unknown = parsed.unknownFlags.filter((flag) => flag !== '--idempotency-key' && flag !== '--idempotencyKey');
  if (unknown.length > 0 && !flags.quiet) {
    process.stderr.write(`${PROGRAM}: warning: unknown flags for ${action}: ${unknown.join(' ')}\n`);
  }

  if (parsed.positionals.length > 0) {
    printError(`${action} takes nothing for: ${parsed.positionals.join(' ')}. Name it with a flag; see '${PROGRAM} help ${action}'.`, flags.quiet);
    return 2;
  }

  const result = await client.execute(action, parsed.params);
  print(result, flags);

  // Exit non-zero if the OperationResult itself reports failure, so `set -e`
  // works in shell scripts.
  if (result && typeof result === 'object' && 'success' in result && (result as { success: unknown }).success === false) {
    return 1;
  }
  // The question was answered, and the answer is no: a script must not go on with this plan.
  if (action === 'sas_validate_plan' && saysInvalid(result)) return 1;
  return 0;
}

function saysInvalid(result: unknown): boolean {
  return (result as { changes?: { validation?: { valid?: unknown } } } | null)?.changes?.validation?.valid === false;
}

/** Studio's version: this is part of it. */
function version(): string {
  let folder = __dirname;
  while (!fs.existsSync(path.join(folder, 'package.json')) && path.dirname(folder) !== folder) folder = path.dirname(folder);
  return (JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8')) as { version: string }).version;
}

export async function main(argv: readonly string[]): Promise<number> {
  if (argv.length === 1 && argv[0] === '--version') { process.stdout.write(`${version()}\n`); return 0; }
  const { flags, rest } = extractTopFlags([...argv]);
  const connect = (): ApiClient => new ApiClient(flags.baseUrl ?? process.env.SAS_API_URL ?? readDoorUrl(), readDoorToken());
  const client = connect();

  if (rest.length === 0 || flags.help) {
    if (rest.length === 0 || (flags.help && rest.length === 0)) {
      process.stdout.write(topLevelHelp());
      return 0;
    }
  }

  const cmd = rest[0];
  const tail = rest.slice(1);

  try {
    if (cmd === 'help') return await cmdHelp(client, tail, flags);
    if (cmd === 'start') { print(await startApp(tail, connect), flags); return 0; }
    if (cmd === 'quit' && tail.every((flag) => flag === '--discard-unsaved')) { print(await quitApp(client, undefined, tail.length > 0), flags); return 0; }
    if (cmd === 'command') { print(await windowsCommand(tail), flags); return 0; }
    if (cmd === 'health') return await cmdHealth(client, flags);
    if (cmd === 'status' && tail.length === 0) return await cmdStatus(client, flags);
    if (cmd === 'list-actions') return await cmdListActions(client, flags);
    if (cmd === 'events') return await cmdEvents(client, tail);
    if (cmd === 'jobs') return await cmdJobs(client, tail, flags);
    return await cmdAction(client, rest, flags);
  } catch (err) {
    printError(err instanceof Error ? err.message : String(err), flags.quiet);
    return 1;
  }
}

// Run when invoked as a script (not when imported by tests)
if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exit(code);
  });
}
