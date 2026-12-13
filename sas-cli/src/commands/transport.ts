/**
 * sas transport — playback transport controls
 *
 * Maps to the dsl_play / dsl_stop / dsl_set_tempo / dsl_get_tempo_info
 * tools registered in src/main/tools/transport-controls.ts.
 */

import { Command } from 'commander';
import { SASClient } from '../client';
import {
  printToolResult,
  exitCodeFromToolResult,
  type OperationResultLike,
} from '../output';

interface TempoChanges {
  bpm?: number;
  tempo?: number;
  old_tempo?: number;
  new_tempo?: number;
}
type TempoOp = OperationResultLike & { changes?: TempoChanges };

export function registerTransportCommand(program: Command): void {
  const transport = program
    .command('transport')
    .description('Playback transport controls');

  // ── play ────────────────────────────────────────────────────────────
  transport
    .command('play')
    .description('Start transport playback')
    .action(async () => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<OperationResultLike>('dsl_play');
      printToolResult(envelope);
      process.exit(exitCodeFromToolResult(envelope));
    });

  // ── stop ────────────────────────────────────────────────────────────
  transport
    .command('stop')
    .description('Stop transport playback')
    .action(async () => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<OperationResultLike>('dsl_stop');
      printToolResult(envelope);
      process.exit(exitCodeFromToolResult(envelope));
    });

  // ── bpm [value] ─────────────────────────────────────────────────────
  transport
    .command('bpm [value]')
    .description('Get or set the project BPM')
    .action(async (value?: string) => {
      const client = new SASClient(program.opts());
      if (value !== undefined) {
        const bpm = parseFloat(value);
        if (!Number.isFinite(bpm) || bpm <= 0) {
          console.error(`BPM must be a positive number (got ${value})`);
          process.exit(2);
        }
        const envelope = await client.execute<TempoOp>('dsl_set_tempo', { bpm });
        printToolResult<TempoOp>(envelope);
        process.exit(exitCodeFromToolResult(envelope));
      } else {
        const envelope = await client.execute<TempoOp>('dsl_get_tempo_info');
        printToolResult<TempoOp>(envelope, (op) => {
          const tempo = op.changes?.bpm ?? op.changes?.tempo ?? op.changes?.new_tempo;
          if (tempo !== undefined) {
            console.log(`BPM: ${tempo}`);
          } else {
            console.log(op.message ?? 'OK');
          }
        });
        process.exit(exitCodeFromToolResult(envelope));
      }
    });
}
