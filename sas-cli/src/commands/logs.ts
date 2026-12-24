/**
 * sas logs — view log file paths and tail logs
 */

import { Command } from 'commander';
import { SASClient } from '../client';
import { printResult } from '../output';

export function registerLogsCommand(program: Command): void {
  const logs = program
    .command('logs')
    .description('View log file locations and tail logs');

  logs
    .command('path')
    .description('Show log file locations')
    .action(async () => {
      const client = new SASClient(program.opts());
      const result = await client.get<{ main: string; renderer: string; userDataPath: string }>(
        '/logs/paths'
      );
      printResult(result, (data) => {
        return [
          `Main process:  ${data.main}`,
          `Renderer:      ${data.renderer}`,
          `User data:     ${data.userDataPath}`,
        ].join('\n');
      });
    });
}
