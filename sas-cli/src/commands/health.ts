/**
 * `sas health` — quick liveness check against /api/v1/health.
 *
 * Returns exit code 0 if the server responds, non-zero otherwise.
 * Useful in shell pipelines to guard against calling `sas run ...`
 * when the app isn't running.
 */

import type { Command } from 'commander';
import { SASClient } from '../client';
import { isJsonMode } from '../output';

export function registerHealthCommand(program: Command): void {
  program
    .command('health')
    .description('Check that the SAS API server is reachable')
    .action(async () => {
      const client = new SASClient(program.opts());
      const res = await client.get<Record<string, unknown>>('/health');
      if (isJsonMode()) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.success) {
        console.log('ok');
        if (res.data) {
          for (const [k, v] of Object.entries(res.data)) {
            console.log(`  ${k}: ${String(v)}`);
          }
        }
      } else {
        console.error(`health check failed: ${res.error ?? 'unknown'}`);
      }
      process.exit(res.success ? 0 : 3);
    });
}
