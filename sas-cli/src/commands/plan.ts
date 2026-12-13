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
import * as fs from 'fs';
import { SASClient } from '../client';
import {
  isJsonMode,
  printToolResult,
  printPrerequisiteChain,
  exitCodeFromToolResult,
  type OperationResultLike,
  type PrerequisiteStep,
} from '../output';

interface PlanForGoalResponse {
  goal: string;
  tool: string;
  matched: { keyword: string } | null;
  role: string | null;
  prerequisiteChain: PrerequisiteStep[];
}

interface CreatePlanChanges {
  plan?: {
    id: string;
    intent: string;
    type: string;
    steps: Array<{ id: string; type: string; label?: string }>;
    rollback: { strategy: string };
  };
  routing?: { type: string; matched_keyword?: string; role_hint?: string };
}
type CreatePlanOp = OperationResultLike & { changes?: CreatePlanChanges };

export function registerPlanCommand(program: Command): void {
  program
    .command('plan <intent...>')
    .description('Plan a multi-step goal from natural-language intent — returns ordered steps + prereq chain (does NOT mutate; pair with `sas validate` and `sas apply`)')
    .option('--plan-out <file>', 'Write the plan JSON to this file')
    .option('--chain-only', 'Skip plan creation; return Phase 4 prereq-chain preview only')
    .option('--type <planType>', 'Force a specific PlanType (scene_create, track_revise, ...)')
    .action(
      async (
        intentParts: string[],
        opts: { planOut?: string; chainOnly?: boolean; type?: string }
      ) => {
        const intent = intentParts.join(' ').trim();
        if (!intent) {
          console.error('Error: intent is required, e.g. sas plan "make me a chill lo-fi beat"');
          process.exit(2);
        }

        // Legacy chain-only mode (Phase 4 surface).
        if (opts.chainOnly) {
          await runChainOnly(program, intent);
          return;
        }

        // Phase 5: typed plan output via sas_create_plan.
        const client = new SASClient(program.opts());
        const params: Record<string, unknown> = { intent };
        if (opts.type) params.type = opts.type;
        const envelope = await client.execute<CreatePlanOp>('sas_create_plan', params);

        // Write the plan to disk if requested (regardless of mode).
        if (opts.planOut && envelope.success && envelope.data?.changes?.plan) {
          fs.writeFileSync(
            opts.planOut,
            JSON.stringify(envelope.data.changes.plan, null, 2)
          );
        }

        printToolResult<CreatePlanOp>(envelope, (op) => {
          const c = op.changes;
          if (!c?.plan) return;
          console.log(`Plan: ${c.plan.id}`);
          console.log(`Intent: ${c.plan.intent}`);
          console.log(`Type: ${c.plan.type}  ·  Rollback: ${c.plan.rollback.strategy}`);
          console.log(`Steps:`);
          for (const s of c.plan.steps) {
            console.log(`  • ${s.label ?? s.type}`);
          }
          if (opts.planOut) console.log(`Wrote plan to: ${opts.planOut}`);
          console.log('');
          console.log(`Next: sas validate ${opts.planOut ?? '<plan-file>'}  →  sas apply ${opts.planOut ?? '<plan-file>'}`);
        });

        process.exit(exitCodeFromToolResult(envelope));
      }
    );
}

async function runChainOnly(program: Command, goal: string): Promise<void> {
  const client = new SASClient(program.opts());
  const envelope = await client.post<PlanForGoalResponse>('/plan-for-goal', { goal });

  if (isJsonMode()) {
    console.log(JSON.stringify(envelope, null, 2));
    process.exit(envelope.success ? 0 : 2);
  }

  if (!envelope.success) {
    console.error(`Error: ${envelope.error ?? 'plan request failed'}`);
    process.exit(2);
  }

  const data = envelope.data;
  if (!data) {
    console.log('OK');
    process.exit(0);
  }

  console.log(`Plan for "${data.goal}" (target tool: ${data.tool}):`);
  if (data.role) console.log(`  role hint: ${data.role}`);
  printPrerequisiteChain(data.prerequisiteChain, data.goal, { stream: 'stdout' });

  const anyMissing = data.prerequisiteChain.some((s) => s.status === 'missing');
  process.exit(anyMissing ? 1 : 0);
}
