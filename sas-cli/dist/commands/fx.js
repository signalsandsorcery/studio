"use strict";
/**
 * sas fx — per-track FX rack management
 *
 * Wraps the deferred fx_* actions (fx_list_plugins, fx_add_plugin,
 * fx_set_bypass, fx_remove_plugin) with intent-mapped Commander
 * subcommands. The action ids are deferred (loaded via tool_search) but
 * agents prefer the `sas fx <verb>` shape, so these wrappers expose the
 * shorter path.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerFxCommand = registerFxCommand;
const client_1 = require("../client");
const output_1 = require("../output");
function registerFxCommand(program) {
    // Hand-written subcommands win over the runtime generator's fx group.
    // The generator may also attach generated fx subcommands (fx load,
    // fx random, etc.) — those continue to work because they don't
    // collide with these verb names.
    const fx = program
        .command('fx')
        .description("Per-track FX rack edit. Use when the user says \"add reverb to X\", \"remove the delay\", \"bypass the compressor\", or asks to inspect what plugins a track has.");
    fx.addHelpText('after', `\nExamples\n` +
        `  sas fx list-plugins --track Bass                          # what's loaded on this track?\n` +
        `  sas fx add-plugin --track Bass --plugin-id surge-xt-reverb\n` +
        `  sas fx set-bypass --track Bass --plugin-index 0 --bypass true\n` +
        `  sas fx remove-plugin --track Bass --plugin-index 0\n` +
        `\nNotes\n` +
        `  --track accepts a track name or engine id. Plugin index is 0-based.\n` +
        `  Use \`sas fx list-plugins --track <id>\` to find the right --plugin-index.\n`);
    // ── list-plugins ────────────────────────────────────────────────────
    fx
        .command('list-plugins')
        .description('List FX plugins on a track')
        .requiredOption('--track <selector>', 'Track name or engine id')
        .action(async (opts) => {
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('fx_list_plugins', {
            track: opts.track,
        });
        (0, output_1.printToolResult)(envelope, (op) => {
            if ((0, output_1.isJsonMode)()) {
                console.log(JSON.stringify(op, null, 2));
                return;
            }
            const plugins = op.changes?.plugins ?? [];
            if (plugins.length === 0) {
                console.log('(no plugins)');
                return;
            }
            const rows = plugins.map((p) => ({
                index: String(p.index),
                name: p.name,
                bypassed: p.bypassed ? 'yes' : 'no',
            }));
            (0, output_1.printTable)(rows, ['index', 'name', 'bypassed']);
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    // ── add-plugin ──────────────────────────────────────────────────────
    fx
        .command('add-plugin')
        .description('Add a plugin to a track\'s FX rack')
        .requiredOption('--track <selector>', 'Track name or engine id')
        .requiredOption('--plugin-id <id>', 'Plugin id (run `sas list-actions | grep plugin` to discover)')
        .option('--built-in', 'Treat plugin-id as a built-in (vs. a Surge XT preset)', false)
        .option('--index <n>', 'Insert position (default: end of rack)', (v) => parseInt(v, 10))
        .action(async (opts) => {
        const client = new client_1.SASClient(program.opts());
        const params = {
            track: opts.track,
            pluginId: opts.pluginId,
        };
        if (opts.builtIn)
            params.builtIn = true;
        if (opts.index !== undefined)
            params.index = opts.index;
        const envelope = await client.execute('fx_add_plugin', params);
        (0, output_1.printToolResult)(envelope);
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    // ── set-bypass ──────────────────────────────────────────────────────
    fx
        .command('set-bypass')
        .description('Bypass or unbypass a plugin without removing it')
        .requiredOption('--track <selector>', 'Track name or engine id')
        .requiredOption('--plugin-index <n>', '0-based plugin slot (see `sas fx list-plugins`)', (v) => parseInt(v, 10))
        .requiredOption('--bypass <bool>', 'true to bypass, false to enable')
        .action(async (opts) => {
        const client = new client_1.SASClient(program.opts());
        const bypass = opts.bypass === 'true' || opts.bypass === '1';
        const envelope = await client.execute('fx_set_bypass', {
            track: opts.track,
            pluginIndex: opts.pluginIndex,
            bypass,
        });
        (0, output_1.printToolResult)(envelope);
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    // ── remove-plugin ───────────────────────────────────────────────────
    fx
        .command('remove-plugin')
        .description("Remove a plugin from a track's FX rack")
        .requiredOption('--track <selector>', 'Track name or engine id')
        .requiredOption('--plugin-index <n>', '0-based plugin slot (see `sas fx list-plugins`)', (v) => parseInt(v, 10))
        .action(async (opts) => {
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('fx_remove_plugin', {
            track: opts.track,
            pluginIndex: opts.pluginIndex,
        });
        (0, output_1.printToolResult)(envelope);
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
}
//# sourceMappingURL=fx.js.map