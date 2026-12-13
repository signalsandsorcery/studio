/**
 * sas plan — produce a typed JSON Plan from intent.
 *
 *   sas plan "make me a chill lo-fi beat"        # free-text intent → typed plan
 *   sas plan "..." --plan-out plan.json          # write plan to disk
 *   sas plan "..." --chain-only                  # legacy: prereq-chain preview only
 *
 * Phase 5 replaces Phase 4's pure-chain output with a typed Plan that
 * the agent can hand to `sas validate` and `sas apply`. The legacy
 * `--chain-only` mode is preserved for back-compat — agents that just
 * want the prereq preview still get it.
 */
import { Command } from 'commander';
export declare function registerPlanCommand(program: Command): void;
//# sourceMappingURL=plan.d.ts.map