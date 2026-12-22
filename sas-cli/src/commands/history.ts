/**
 * sas history list — the project's undo and redo steps. `sas undo` and `sas redo` step them.
 */

import { Command } from 'commander';
import { SASClient } from '../client';
import { printToolResult, exitCodeFromToolResult, type OperationResultLike } from '../output';

interface HistoryRow {
  name: string;
  created_at: string | null;
  created_by: string | null;
}

type HistoryOp = OperationResultLike & { changes?: { history?: HistoryRow[]; redo?: HistoryRow[] } };

const line = (row: HistoryRow): string => `  ${row.created_at ?? '-'}  ${row.name}  [${row.created_by ?? '-'}]`;

export function registerHistoryCommand(program: Command): void {
  const history = program.command('history').description("The project's undo history. To undo or redo a step: sas undo, sas redo.");

  history
    .command('list')
    .description('List the undo steps, newest first, then the redo steps')
    .option('--limit <n>', 'Max entries', (v: string) => parseInt(v, 10), 10)
    .action(async (opts: { limit: number }) => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<HistoryOp>('sas_history_list', { limit: opts.limit });
      printToolResult<HistoryOp>(envelope, (op) => {
        const undo = op.changes?.history ?? [];
        const redo = op.changes?.redo ?? [];
        console.log(undo.length > 0 ? undo.map(line).join('\n') : '(nothing to undo)');
        if (redo.length > 0) console.log(['Redo:', ...redo.map(line)].join('\n'));
      });
      process.exit(exitCodeFromToolResult(envelope));
    });
}
