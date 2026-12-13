/**
 * sas sample — sample-library commands
 *
 * Wraps the sample-library tools registered in
 * src/main/tools/sample-tools.ts. Today exposes:
 *   - sas sample search    → search_samples
 *   - sas sample fit       → fit_sample_to_scene
 *
 * For one-off operations not covered here (import_samples, add_sample_track),
 * use `sas run <action>` with -p flags.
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

interface SearchSamplesChanges {
  samples: Array<{
    id: string;
    name: string;
    bpm: number | null;
    key: string | null;
    category: string | null;
    durationSeconds: number | null;
  }>;
  count: number;
}
type SearchSamplesOp = OperationResultLike & { changes?: SearchSamplesChanges };

interface FitSampleChanges {
  fittedSampleId: string;
  fittedSampleName: string;
  originalSampleId: string;
  sceneId: string;
  sceneName?: string;
  sceneBars: number;
  projectBpm: number;
  operation: string;
}
type FitSampleOp = OperationResultLike & { changes?: FitSampleChanges };

export function registerSampleCommand(program: Command): void {
  const sample = program
    .command('sample')
    .description('Sample library — search, import, fit');

  // ── search ──────────────────────────────────────────────────────────
  sample
    .command('search')
    .description('Search the sample library')
    .option('--query <text>', 'Filename keyword')
    .option('--bpm <bpm>', 'Match this BPM (±2 tolerance)', (v: string) => Number(v))
    .option('--key <key>', 'Match a key, e.g. "A minor"')
    .option('--category <category>', 'drums | bass | synth | vocal | fx | perc | keys | guitar | other')
    .option('--limit <n>', 'Max results (default 20)', (v: string) => Number(v))
    .action(async (opts: { query?: string; bpm?: number; key?: string; category?: string; limit?: number }) => {
      const client = new SASClient(program.opts());
      const params: Record<string, unknown> = {};
      if (opts.query !== undefined) params.query = opts.query;
      if (opts.bpm !== undefined) params.bpm = opts.bpm;
      if (opts.key !== undefined) params.key = opts.key;
      if (opts.category !== undefined) params.category = opts.category;
      if (opts.limit !== undefined) params.limit = opts.limit;

      const envelope = await client.execute<SearchSamplesOp>('search_samples', params);
      printToolResult<SearchSamplesOp>(envelope, (op) => {
        if (isJsonMode()) {
          console.log(JSON.stringify(op, null, 2));
          return;
        }
        const samples = op.changes?.samples ?? [];
        if (samples.length === 0) {
          console.log('(no samples match)');
          return;
        }
        const rows = samples.map((s) => ({
          id: s.id.slice(0, 8),
          name: s.name,
          bpm: s.bpm ?? '—',
          key: s.key ?? '—',
          category: s.category ?? '—',
          dur: s.durationSeconds !== null ? `${s.durationSeconds.toFixed(1)}s` : '—',
        }));
        printTable(rows, ['id', 'name', 'bpm', 'key', 'category', 'dur']);
      });
      process.exit(exitCodeFromToolResult(envelope));
    });

  // ── fit ─────────────────────────────────────────────────────────────
  sample
    .command('fit <sceneId>')
    .description('Fit a sample to a scene\'s loop length and project tempo')
    .option('--id <sampleId>', 'Library sample id (preferred when known)')
    .option('--name <sampleName>', 'Filename keyword to resolve via search')
    .action(async (sceneId: string, opts: { id?: string; name?: string }) => {
      if (!opts.id && !opts.name) {
        console.error('Provide either --id <sampleId> or --name <filename>.');
        process.exit(2);
      }
      const client = new SASClient(program.opts());
      const params: Record<string, unknown> = { sceneId };
      if (opts.id) params.sampleId = opts.id;
      if (opts.name) params.sampleName = opts.name;

      const envelope = await client.execute<FitSampleOp>('fit_sample_to_scene', params);
      printToolResult<FitSampleOp>(envelope, (op) => {
        const c = op.changes;
        console.log(op.message ?? 'OK');
        if (c) {
          console.log(`  fittedSampleId: ${c.fittedSampleId}`);
          console.log(`  fittedSampleName: ${c.fittedSampleName}`);
          console.log(`  scene: ${c.sceneName ?? c.sceneId} (${c.sceneBars} bars @ ${c.projectBpm} BPM)`);
          console.log(`  operation: ${c.operation}`);
        }
      });
      process.exit(exitCodeFromToolResult(envelope));
    });
}
