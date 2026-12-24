#!/usr/bin/env node

/**
 * sas — CLI for Signals & Sorcery
 *
 * Thin HTTP client that talks to the SAS API server running inside Electron.
 */

import { Command } from 'commander';
import { setJsonMode, setColorMode } from './output';
import { registerStatusCommand } from './commands/status';
import { registerLogsCommand } from './commands/logs';
import { registerDeckCommand } from './commands/deck';
import { registerFxCommand } from './commands/fx';
import { registerAudioCommand } from './commands/audio';
import { registerEngineCommand } from './commands/engine';
import { registerJobCommand } from './commands/job';
import { registerProjectCommand } from './commands/project';
import { registerSceneCommand } from './commands/scene';
import { registerTrackCommand } from './commands/track';
import { registerSampleCommand } from './commands/sample';
import { registerGenerateCommand } from './commands/generate';
import { registerRenderCommand } from './commands/render';
import { registerTransportCommand } from './commands/transport';
import { registerRecordingCommand } from './commands/recording';
import { registerActionCommands } from './commands/actions';
import { registerEventsCommand } from './commands/events';
import { registerHealthCommand } from './commands/health';
import { registerPlanCommand } from './commands/plan';
// Phase 5: plan-as-artifact + reversibility surface
import { registerInspectCommand } from './commands/inspect';
import { registerApplyCommands } from './commands/apply';
import { registerPreviewCommand } from './commands/preview';
import { registerHistoryCommand } from './commands/history';
// Phase 5C: creative composite shortcuts
import {
  registerMakeCommand,
  registerReviseCommand,
  registerSummarizeCommand,
} from './commands/creative';
import { registerGeneratedCommands, registerRefreshCommand, loadCachedManifest } from './generated-commands';

const program = new Command();

program
  .name('sas')
  .description('Signals & Sorcery Studio CLI — control the audio engine from the terminal')
  .version('0.1.0')
  .option('--json', 'Output raw JSON')
  .option('--host <host>', 'API server host')
  .option('--port <port>', 'API server port', parseInt)
  .option('--token <token>', 'Auth token')
  .option('--verbose', 'Say each request to the app, on stderr')
  .option('--no-color', 'Disable colors')
  .hook('preAction', () => {
    const opts = program.opts();
    if (opts.json) {
      setJsonMode(true);
    }
    // Commander sets opts.color = false when `--no-color` is passed.
    // Honour the NO_COLOR env-var convention too (https://no-color.org).
    if (opts.color === false || process.env.NO_COLOR) {
      setColorMode(false);
    }
  });

// Register command groups
registerStatusCommand(program);
registerLogsCommand(program);
registerDeckCommand(program);
registerFxCommand(program);
registerAudioCommand(program);
registerEngineCommand(program);
registerJobCommand(program);
registerProjectCommand(program);
registerSceneCommand(program);
registerTrackCommand(program);
registerSampleCommand(program);
registerGenerateCommand(program);
registerRenderCommand(program);
registerTransportCommand(program);
// hand-written so it reaches the app's typed refusal even when the manifest leaves the tool out
registerRecordingCommand(program);
registerActionCommands(program);
registerEventsCommand(program);
registerHealthCommand(program);
registerPlanCommand(program);
// Phase 5: inspect/validate/apply/preview/history
registerInspectCommand(program);
registerApplyCommands(program);
registerPreviewCommand(program);
registerHistoryCommand(program);
// Phase 5C: creative composite shortcuts
registerMakeCommand(program);
registerReviseCommand(program);
registerSummarizeCommand(program);
registerRefreshCommand(program);

// Auto-generated commands from the cached actions manifest. Hand-written
// commands (registered above) always win — the generator skips any
// (group, verb) that's already claimed. Run `sas refresh` once after
// install (or after the assistant adds a new tool) to populate the cache.
registerGeneratedCommands(program, () => program.opts());

// Auto-route registry-name commands to `sas run`.
// Agents discover actions via `sas list-actions`, which returns canonical
// action names like `make_beat`, `dsl_track_create`, `project_get_status`.
// Without this hook, invoking `sas dsl_track_create` would fail with
// "unknown command" — agents must instead know to wrap as `sas run X`.
// Auto-routing means the natural-feeling form just works.
// Options that `sas run` and the program itself recognize. Any other `--foo`
// in an auto-routed invocation is treated as agent-supplied param data and
// rewritten to bare `foo=value`. This unblocks vague-prompt agents that try
// Commander-style flags (`--name Bass --role bass`) before discovering the
// `key=value` form `sas run` expects.
const KNOWN_FLAGS = new Set([
  '-p', '--param', '--json-body',
  '--json', '--host', '--port', '--token', '--verbose', '--no-color',
  '-V', '--version', '-h', '--help',
]);

/** The program's flags that take the next word. */
const GLOBAL_WITH_VALUE = new Set(['--host', '--port', '--token']);

function rewriteUnknownFlagsToKv(rest: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith('--') || KNOWN_FLAGS.has(arg)) {
      out.push(arg);
      continue;
    }
    // Strip leading `--` and split on `=` if present.
    const stripped = arg.slice(2);
    const eq = stripped.indexOf('=');
    if (eq >= 0) {
      out.push(`${stripped.slice(0, eq)}=${stripped.slice(eq + 1)}`);
      continue;
    }
    // Look ahead for a value argument that isn't another flag.
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith('-')) {
      out.push(`${stripped}=${next}`);
      i++;
    } else {
      // Boolean-ish flag with no value: pass as flag=true.
      out.push(`${stripped}=true`);
    }
  }
  return out;
}

function maybeAutoRouteToRun(argv: string[]): string[] {
  // The program's own flags may stand in front: `sas --json --port 7656 dsl_track_create --name Bass`.
  let at = 2;
  while (at < argv.length && argv[at].startsWith('-')) at += GLOBAL_WITH_VALUE.has(argv[at]) ? 2 : 1;
  const candidate = argv[at];
  if (!candidate) return argv;
  const knownCommands = new Set<string>();
  for (const cmd of program.commands) {
    knownCommands.add(cmd.name());
    for (const alias of cmd.aliases()) knownCommands.add(alias);
  }
  // Built-in helpers + 'run' itself + 'help' must NOT auto-route.
  if (knownCommands.has(candidate) || candidate === 'help') return argv;
  const manifest = loadCachedManifest();
  if (!manifest) return argv;
  const isAction = manifest.some((a) => a.name === candidate);
  if (!isAction) return argv;
  // sas dsl_track_create -p k=v             ->  sas run dsl_track_create -p k=v
  // sas add_instrument --name Bass --role bass  ->  sas run add_instrument name=Bass role=bass
  const rest = rewriteUnknownFlagsToKv(argv.slice(at + 1));
  return [...argv.slice(0, at), 'run', candidate, ...rest];
}

program.parseAsync(maybeAutoRouteToRun(process.argv)).catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
