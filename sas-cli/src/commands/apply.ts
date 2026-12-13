/**
 * sas validate / sas apply — typed-plan execution surface.
 *
 *   sas validate <plan-file|->     # check, print PlanValidationResult
 *   sas apply <plan-file|-> [opts] # execute with auto-checkpoint
 *
 * `-` reads from stdin so agents can pipe `sas plan ... | sas validate -`.
 */

import { Command } from 'commander';
import * as fs from 'fs';
import { SASClient } from '../client';
import {
  printToolResult,
  exitCodeFromToolResult,
  type OperationResultLike,
} from '../output';

interface ValidateOpChanges {
  validation?: {
    valid: boolean;
    errors: Array<{ code: string; message: string; path: string }>;
    warnings: Array<{ code: string; message: string; path: string }>;
    preview: { riskLevel: string; requiresConfirmation: boolean };
  };
  dryRun?: boolean;
}
type ValidateOp = OperationResultLike & { changes?: ValidateOpChanges };

interface ApplyChanges {
  apply?: { plan_id: string; checkpoint?: string; applied_steps: number; total_steps: number };
  failed_step_id?: string;
  rolled_back_to?: string;
  validation?: ValidateOpChanges['validation'];
}
type ApplyOp = OperationResultLike & { changes?: ApplyChanges };

function readPlan(planFile: string): unknown {
  if (planFile === '-') {
    return JSON.parse(fs.readFileSync(0, 'utf-8'));
  }
  return JSON.parse(fs.readFileSync(planFile, 'utf-8'));
}

export function registerApplyCommands(program: Command): void {
  // ── validate ─────────────────────────────────────────────────────────
  program
    .command('validate <plan-file>')
    .description('Validate a plan against current state. Use - to read from stdin.')
    .action(async (planFile: string) => {
      let plan: unknown;
      try {
        plan = readPlan(planFile);
      } catch (err) {
        console.error(`Error reading plan: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(2);
      }
      const client = new SASClient(program.opts());
      const envelope = await client.execute<ValidateOp>('sas_validate_plan', { plan });
      printToolResult<ValidateOp>(envelope, (op) => {
        const v = op.changes?.validation;
        if (!v) return;
        console.log(`Valid: ${v.valid}`);
        console.log(`Risk: ${v.preview.riskLevel}${v.preview.requiresConfirmation ? ' (confirmation required)' : ''}`);
        if (v.errors.length > 0) {
          console.log(`Errors:`);
          for (const e of v.errors) console.log(`  • [${e.code}] ${e.message} (${e.path})`);
        }
        if (v.warnings.length > 0) {
          console.log(`Warnings:`);
          for (const w of v.warnings) console.log(`  • [${w.code}] ${w.message}`);
        }
      });
      // Exit non-zero when validation fails so scripts can branch on it.
      const code =
        envelope.success && envelope.data?.changes?.validation?.valid === false ? 1 : exitCodeFromToolResult(envelope);
      process.exit(code);
    });

  // ── apply ────────────────────────────────────────────────────────────
  program
    .command('apply <plan-file>')
    .description('Execute a plan. Auto-creates a checkpoint pre-apply.')
    .option('--checkpoint <name>', 'Override the auto-checkpoint name')
    .option('--auto-checkpoint', 'Use plan id for the checkpoint name (default behavior)')
    .option('--skip-checkpoint', 'Apply without creating a checkpoint (caller handles undo)')
    .option('--dry-run', 'Validate only; report what would change')
    .action(
      async (
        planFile: string,
        opts: {
          checkpoint?: string;
          autoCheckpoint?: boolean;
          skipCheckpoint?: boolean;
          dryRun?: boolean;
        }
      ) => {
        let plan: unknown;
        try {
          plan = readPlan(planFile);
        } catch (err) {
          console.error(`Error reading plan: ${err instanceof Error ? err.message : String(err)}`);
          process.exit(2);
        }
        const client = new SASClient(program.opts());
        const params: Record<string, unknown> = { plan };
        if (opts.checkpoint) params.checkpointName = opts.checkpoint;
        if (opts.skipCheckpoint) params.skipCheckpoint = true;
        if (opts.dryRun) params.dryRun = true;

        const envelope = await client.execute<ApplyOp>('sas_apply_plan', params);
        printToolResult<ApplyOp>(envelope, (op) => {
          const c = op.changes;
          if (!c) return;
          if (op.changes && 'dryRun' in (op.changes as Record<string, unknown>) && (op.changes as Record<string, unknown>).dryRun) {
            const v = (op.changes as { validation?: { valid: boolean; preview: { riskLevel: string } } }).validation;
            if (v) console.log(`[dry-run] valid=${v.valid} risk=${v.preview.riskLevel}`);
            return;
          }
          if (c.apply) {
            console.log(`Applied ${c.apply.applied_steps}/${c.apply.total_steps} steps`);
            if (c.apply.checkpoint) console.log(`Checkpoint: ${c.apply.checkpoint}`);
          }
          if (c.failed_step_id) console.log(`Failed at: ${c.failed_step_id}`);
          if (c.rolled_back_to) console.log(`Rolled back to: ${c.rolled_back_to}`);
        });
        process.exit(exitCodeFromToolResult(envelope));
      }
    );
}
