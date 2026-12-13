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
export declare function registerFxCommand(program: Command): void;
//# sourceMappingURL=fx.d.ts.map