/**
 * sas fx — per-track FX rack management
 *
 * Wraps the deferred fx_* actions (fx_list_plugins, fx_add_plugin,
 * fx_set_bypass, fx_remove_plugin) with intent-mapped Commander
 * subcommands. The action ids are deferred (loaded via tool_search) but
 * agents prefer the `sas fx <verb>` shape, so these wrappers expose the
 * shorter path.
 */

import { Command } from 'commander';
import { SASClient } from '../client';
import {
  printToolResult,
  printTable,
  isJsonMode,
  exitCodeFromToolResult,
  type OperationResultLike,
} from '../output';

interface FxPluginEntry {
  index: number;
  name: string;
  bypassed?: boolean;
  pluginId?: string;
}

interface FxListChanges {
  plugins?: FxPluginEntry[];
}
type FxListOp = OperationResultLike & { changes?: FxListChanges };

export function registerFxCommand(program: Command): void {
  // Hand-written subcommands win over the runtime generator's fx group.
  // The generator may also attach generated fx subcommands (fx load,
  // fx random, etc.) — those continue to work because they don't
  // collide with these verb names.
  const fx = program
    .command('fx')
    .description(
      "Per-track FX rack edit. Use when the user says \"add reverb to X\", \"remove the delay\", \"bypass the compressor\", or asks to inspect what plugins a track has.",
    );
  fx.addHelpText(
    'after',
    `\nExamples\n` +
      `  sas fx list-plugins --track Bass                          # what's loaded on this track?\n` +
      `  sas fx add-plugin --track Bass --plugin-id surge-xt-reverb\n` +
      `  sas fx set-bypass --track Bass --plugin-index 0 --bypass true\n` +
      `  sas fx remove-plugin --track Bass --plugin-index 0\n` +
      `\nNotes\n` +
      `  --track accepts a track name or engine id. Plugin index is 0-based.\n` +
      `  Use \`sas fx list-plugins --track <id>\` to find the right --plugin-index.\n`,
  );

  // ── list-plugins ────────────────────────────────────────────────────
  fx
    .command('list-plugins')
    .description('List FX plugins on a track')
    .requiredOption('--track <selector>', 'Track name or engine id')
    .action(async (opts: { track: string }) => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<FxListOp>('fx_list_plugins', {
        track: opts.track,
      });
      printToolResult<FxListOp>(envelope, (op) => {
        if (isJsonMode()) {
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
        printTable(rows, ['index', 'name', 'bypassed']);
      });
      process.exit(exitCodeFromToolResult(envelope));
    });

  // ── add-plugin ──────────────────────────────────────────────────────
  fx
    .command('add-plugin')
    .description('Add a plugin to a track\'s FX rack')
    .requiredOption('--track <selector>', 'Track name or engine id')
    .requiredOption('--plugin-id <id>', 'Plugin id (run `sas list-actions | grep plugin` to discover)')
    .option('--built-in', 'Treat plugin-id as a built-in (vs. a Surge XT preset)', false)
    .option('--index <n>', 'Insert position (default: end of rack)', (v) => parseInt(v, 10))
    .action(async (opts: { track: string; pluginId: string; builtIn?: boolean; index?: number }) => {
      const client = new SASClient(program.opts());
      const params: Record<string, unknown> = {
        track: opts.track,
        pluginId: opts.pluginId,
      };
      if (opts.builtIn) params.builtIn = true;
      if (opts.index !== undefined) params.index = opts.index;
      const envelope = await client.execute<OperationResultLike>('fx_add_plugin', params);
      printToolResult(envelope);
      process.exit(exitCodeFromToolResult(envelope));
    });

  // ── set-bypass ──────────────────────────────────────────────────────
  fx
    .command('set-bypass')
    .description('Bypass or unbypass a plugin without removing it')
    .requiredOption('--track <selector>', 'Track name or engine id')
    .requiredOption('--plugin-index <n>', '0-based plugin slot (see `sas fx list-plugins`)', (v) => parseInt(v, 10))
    .requiredOption('--bypass <bool>', 'true to bypass, false to enable')
    .action(async (opts: { track: string; pluginIndex: number; bypass: string }) => {
      const client = new SASClient(program.opts());
      const bypass = opts.bypass === 'true' || opts.bypass === '1';
      const envelope = await client.execute<OperationResultLike>('fx_set_bypass', {
        track: opts.track,
        pluginIndex: opts.pluginIndex,
        bypass,
      });
      printToolResult(envelope);
      process.exit(exitCodeFromToolResult(envelope));
    });

  // ── remove-plugin ───────────────────────────────────────────────────
  fx
    .command('remove-plugin')
    .description("Remove a plugin from a track's FX rack")
    .requiredOption('--track <selector>', 'Track name or engine id')
    .requiredOption('--plugin-index <n>', '0-based plugin slot (see `sas fx list-plugins`)', (v) => parseInt(v, 10))
    .action(async (opts: { track: string; pluginIndex: number }) => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<OperationResultLike>('fx_remove_plugin', {
        track: opts.track,
        pluginIndex: opts.pluginIndex,
      });
      printToolResult(envelope);
      process.exit(exitCodeFromToolResult(envelope));
    });
}
