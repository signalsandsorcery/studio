/**
 * sas job — job management
 */

import { Command } from 'commander';
import { SASClient } from '../client';
import { printResult, printTable, isJsonMode, exitCodeFromEnvelope } from '../output';

interface JobState {
  id: string;
  operation: string;
  status: string;
  progress?: number;
  progressMessage?: string;
  error?: string;
  startedAt: string;
  completedAt?: string;
}

export function registerJobCommand(program: Command): void {
  const job = program
    .command('job')
    .description('Manage long-running jobs');

  job
    .command('list')
    .description('List all jobs')
    .option('--status <status>', 'Filter by status')
    .action(async (opts: { status?: string }) => {
      const client = new SASClient(program.opts());
      const query = opts.status ? `?status=${opts.status}` : '';
      const result = await client.get<JobState[]>(`/jobs${query}`);
      printResult(result, (data) => {
        if (isJsonMode()) return JSON.stringify(data);
        const rows = data.map((j: JobState) => ({
          id: j.id.slice(0, 8),
          operation: j.operation,
          status: j.status,
          progress: j.progress !== undefined ? `${j.progress}%` : '—',
        }));
        printTable(rows, ['id', 'operation', 'status', 'progress']);
        return '';
      });
    });

  job
    .command('status <jobId>')
    .description('Get job status')
    .action(async (jobId: string) => {
      const client = new SASClient(program.opts());
      const result = await client.get<JobState>(`/jobs/${jobId}`);
      printResult(result);
      process.exit(exitCodeFromEnvelope(result));
    });

  job
    .command('wait <jobId>')
    .description('Wait for job to complete')
    .option('--timeout <seconds>', 'Timeout in seconds', '300')
    .action(async (jobId: string, opts: { timeout: string }) => {
      const client = new SASClient(program.opts());
      const timeoutMs = parseInt(opts.timeout, 10) * 1000;
      const result = await client.wait<JobState>(`/jobs/${jobId}/wait?timeout=${timeoutMs}`, timeoutMs);
      printResult(result);
      if (!result.success) process.exit(4);
      const job = result.data;
      if (job?.status === 'failed') process.exit(5);
    });

  job
    .command('cancel <jobId>')
    .description('Cancel a running job')
    .action(async (jobId: string) => {
      const client = new SASClient(program.opts());
      const result = await client.post(`/jobs/${jobId}/cancel`);
      printResult(result);
    });
}
