/**
 * sas history — explicit user-driven reversibility surface.
 *
 *   sas history list
 *   sas history checkpoint <name>
 *   sas history undo <name>
 *   sas history prune
 *   sas history delete <name>
 */

import { Command } from 'commander';
import { SASClient } from '../client';
import {
  printToolResult,
  exitCodeFromToolResult,
  type OperationResultLike,
} from '../output';

interface CheckpointRow {
  id: string;
  name: string;
  created_at: string;
  created_by: string;
  notes?: string;
}

interface HistoryChanges {
  history?: CheckpointRow[];
  checkpoint?: CheckpointRow;
  restored?: { id: string; name: string; created_at: string };
  removed?: number | boolean;
}
type HistoryOp = OperationResultLike & { changes?: HistoryChanges };

export function registerHistoryCommand(program: Command): void {
  const history = program
    .command('history')
    .description(
      'Project checkpoints — the reversibility surface. Use when the user says "undo", "revert", "go back", or "save this state".',
    );
  history.addHelpText(
    'after',
    `\nExamples\n` +
      `  sas history list                             # see all checkpoints (newest first)\n` +
      `  sas history checkpoint "before-revise"       # save current state\n` +
      `  sas history undo "before-revise"             # restore to that checkpoint\n` +
      `\nWhen the user says...                        run...\n` +
      `  "undo that" / "go back"                      sas history list   (find the most recent\n` +
      `                                                                  auto-checkpoint, then\n` +
      `                                                                  sas history undo <name>)\n` +
      `  "save this state" / "checkpoint this"        sas history checkpoint <descriptive-name>\n` +
      `  "revert to before X"                         sas history list, then sas history undo <name>\n` +
      `\nNote: composite mutations (sas make / sas revise / sas apply) auto-create a\n` +
      `checkpoint named after the operation. List them with "sas history list" and\n` +
      `restore with "sas history undo <name>".\n`,
  );

  history
    .command('list')
    .description('List checkpoints (newest first)')
    .option('--limit <n>', 'Max entries', (v: string) => parseInt(v, 10), 10)
    .action(async (opts: { limit: number }) => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<HistoryOp>('sas_history_list', { limit: opts.limit });
      printToolResult<HistoryOp>(envelope, (op) => {
        const list = op.changes?.history ?? [];
        if (list.length === 0) {
          console.log('(no checkpoints)');
          return;
        }
        for (const c of list) {
          const note = c.notes ? `  // ${c.notes}` : '';
          console.log(`  ${c.created_at}  ${c.name}  [${c.created_by}]${note}`);
        }
      });
      process.exit(exitCodeFromToolResult(envelope));
    });

  history
    .command('checkpoint <name>')
    .description('Manually create a named checkpoint')
    .option('--notes <text>', 'Optional annotation')
    .action(async (name: string, opts: { notes?: string }) => {
      const client = new SASClient(program.opts());
      const params: Record<string, unknown> = { name };
      if (opts.notes) params.notes = opts.notes;
      const envelope = await client.execute<HistoryOp>('sas_history_checkpoint', params);
      printToolResult<HistoryOp>(envelope, (op) => {
        const c = op.changes?.checkpoint;
        if (!c) return;
        console.log(`Saved '${c.name}' (id ${c.id})`);
      });
      process.exit(exitCodeFromToolResult(envelope));
    });

  history
    .command('undo <name>')
    .description('Restore the project to a named checkpoint')
    .action(async (name: string) => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<HistoryOp>('sas_history_undo', { name });
      printToolResult<HistoryOp>(envelope, (op) => {
        const r = op.changes?.restored;
        if (!r) return;
        console.log(`Restored '${r.name}' (created ${r.created_at})`);
      });
      process.exit(exitCodeFromToolResult(envelope));
    });

  history
    .command('prune')
    .description('Drop expired checkpoints')
    .action(async () => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<HistoryOp>('sas_history_prune', {});
      printToolResult<HistoryOp>(envelope, (op) => {
        console.log(`Removed ${op.changes?.removed ?? 0} expired checkpoint(s)`);
      });
      process.exit(exitCodeFromToolResult(envelope));
    });

  history
    .command('delete <name>')
    .description('Delete a single named checkpoint')
    .action(async (name: string) => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<HistoryOp>('sas_history_delete', { name });
      printToolResult<HistoryOp>(envelope, (op) => {
        console.log(op.message ?? '');
      });
      process.exit(exitCodeFromToolResult(envelope));
    });
}
