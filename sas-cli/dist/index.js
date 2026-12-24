#!/usr/bin/env node
"use strict";
/**
 * sas — CLI for Signals & Sorcery
 *
 * Thin HTTP client that talks to the SAS API server running inside Electron.
 */
Object.defineProperty(exports, "__esModule", { value: true });
const commander_1 = require("commander");
const output_1 = require("./output");
const status_1 = require("./commands/status");
const logs_1 = require("./commands/logs");
const deck_1 = require("./commands/deck");
const fx_1 = require("./commands/fx");
const audio_1 = require("./commands/audio");
const engine_1 = require("./commands/engine");
const job_1 = require("./commands/job");
const project_1 = require("./commands/project");
const scene_1 = require("./commands/scene");
const track_1 = require("./commands/track");
const sample_1 = require("./commands/sample");
const generate_1 = require("./commands/generate");
const render_1 = require("./commands/render");
const transport_1 = require("./commands/transport");
const recording_1 = require("./commands/recording");
const actions_1 = require("./commands/actions");
const events_1 = require("./commands/events");
const health_1 = require("./commands/health");
const plan_1 = require("./commands/plan");
// Phase 5: plan-as-artifact + reversibility surface
const inspect_1 = require("./commands/inspect");
const apply_1 = require("./commands/apply");
const preview_1 = require("./commands/preview");
const history_1 = require("./commands/history");
// Phase 5C: creative composite shortcuts
const creative_1 = require("./commands/creative");
const generated_commands_1 = require("./generated-commands");
const program = new commander_1.Command();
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
        (0, output_1.setJsonMode)(true);
    }
    // Commander sets opts.color = false when `--no-color` is passed.
    // Honour the NO_COLOR env-var convention too (https://no-color.org).
    if (opts.color === false || process.env.NO_COLOR) {
        (0, output_1.setColorMode)(false);
    }
});
// Register command groups
(0, status_1.registerStatusCommand)(program);
(0, logs_1.registerLogsCommand)(program);
(0, deck_1.registerDeckCommand)(program);
(0, fx_1.registerFxCommand)(program);
(0, audio_1.registerAudioCommand)(program);
(0, engine_1.registerEngineCommand)(program);
(0, job_1.registerJobCommand)(program);
(0, project_1.registerProjectCommand)(program);
(0, scene_1.registerSceneCommand)(program);
(0, track_1.registerTrackCommand)(program);
(0, sample_1.registerSampleCommand)(program);
(0, generate_1.registerGenerateCommand)(program);
(0, render_1.registerRenderCommand)(program);
(0, transport_1.registerTransportCommand)(program);
// hand-written so it reaches the app's typed refusal even when the manifest leaves the tool out
(0, recording_1.registerRecordingCommand)(program);
(0, actions_1.registerActionCommands)(program);
(0, events_1.registerEventsCommand)(program);
(0, health_1.registerHealthCommand)(program);
(0, plan_1.registerPlanCommand)(program);
// Phase 5: inspect/validate/apply/preview/history
(0, inspect_1.registerInspectCommand)(program);
(0, apply_1.registerApplyCommands)(program);
(0, preview_1.registerPreviewCommand)(program);
(0, history_1.registerHistoryCommand)(program);
// Phase 5C: creative composite shortcuts
(0, creative_1.registerMakeCommand)(program);
(0, creative_1.registerReviseCommand)(program);
(0, creative_1.registerSummarizeCommand)(program);
(0, generated_commands_1.registerRefreshCommand)(program);
// Auto-generated commands from the cached actions manifest. Hand-written
// commands (registered above) always win — the generator skips any
// (group, verb) that's already claimed. Run `sas refresh` once after
// install (or after the assistant adds a new tool) to populate the cache.
(0, generated_commands_1.registerGeneratedCommands)(program, () => program.opts());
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
function rewriteUnknownFlagsToKv(rest) {
    const out = [];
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
        }
        else {
            // Boolean-ish flag with no value: pass as flag=true.
            out.push(`${stripped}=true`);
        }
    }
    return out;
}
function maybeAutoRouteToRun(argv) {
    // The program's own flags may stand in front: `sas --json --port 7656 dsl_track_create --name Bass`.
    let at = 2;
    while (at < argv.length && argv[at].startsWith('-'))
        at += GLOBAL_WITH_VALUE.has(argv[at]) ? 2 : 1;
    const candidate = argv[at];
    if (!candidate)
        return argv;
    const knownCommands = new Set();
    for (const cmd of program.commands) {
        knownCommands.add(cmd.name());
        for (const alias of cmd.aliases())
            knownCommands.add(alias);
    }
    // Built-in helpers + 'run' itself + 'help' must NOT auto-route.
    if (knownCommands.has(candidate) || candidate === 'help')
        return argv;
    const manifest = (0, generated_commands_1.loadCachedManifest)();
    if (!manifest)
        return argv;
    const isAction = manifest.some((a) => a.name === candidate);
    if (!isAction)
        return argv;
    // sas dsl_track_create -p k=v             ->  sas run dsl_track_create -p k=v
    // sas add_instrument --name Bass --role bass  ->  sas run add_instrument name=Bass role=bass
    const rest = rewriteUnknownFlagsToKv(argv.slice(at + 1));
    return [...argv.slice(0, at), 'run', candidate, ...rest];
}
program.parseAsync(maybeAutoRouteToRun(process.argv)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
});
//# sourceMappingURL=index.js.map