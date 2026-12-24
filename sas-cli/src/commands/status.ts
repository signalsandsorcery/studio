/**
 * sas status — system health check
 */

import { Command } from 'commander';
import { SASClient } from '../client';
import { printResult, isJsonMode } from '../output';

export function registerStatusCommand(program: Command): void {
  program
    .command('status')
    .description('Check system health (API, engine, database, auth)')
    .action(async () => {
      const client = new SASClient(program.opts());
      const result = await client.get<Record<string, { ok: boolean; [key: string]: unknown }>>(
        '/status'
      );

      printResult(result, (data) => {
        if (isJsonMode()) return JSON.stringify(data);
        const lines: string[] = [];
        for (const [service, info] of Object.entries(data)) {
          const icon = info.ok ? '✓' : '✗';
          const details = Object.entries(info)
            .filter(([k]) => k !== 'ok')
            .map(([k, v]) => `${k}=${v}`)
            .join(', ');
          lines.push(`  ${icon} ${service.padEnd(12)} ${details}`);
        }
        return lines.join('\n');
      });

      if (!result.success) {
        process.exit(result.error?.includes('Connection refused') ? 3 : 2);
      }
    });
}
