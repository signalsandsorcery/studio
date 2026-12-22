/**
 * sas project — project binding state
 *
 * `state` maps to project_get_status. There is no bind or unbind here: the binding follows the project open in the app.
 */

import { Command } from 'commander';
import { SASClient } from '../client';
import {
  printToolResult,
  exitCodeFromToolResult,
  type OperationResultLike,
} from '../output';

interface ProjectStatusChanges {
  bound: boolean;
  projectId?: string;
  projectName?: string;
  activeSceneId?: string;
  scenes?: Array<{ id: string; name: string }>;
}
type ProjectStatusOp = OperationResultLike & { changes?: ProjectStatusChanges };

export function registerProjectCommand(program: Command): void {
  const project = program
    .command('project')
    .description('Project binding and management');

  // ── state ───────────────────────────────────────────────────────────
  project
    .command('state')
    .description('Show current project binding state')
    .action(async () => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<ProjectStatusOp>('project_get_status');
      printToolResult<ProjectStatusOp>(envelope, (op) => {
        const c = op.changes;
        if (!c?.bound) {
          console.log('No project bound');
          return;
        }
        console.log(`Bound: ${c.projectName ?? '(unnamed)'}`);
        if (c.projectId) console.log(`  projectId:     ${c.projectId}`);
        if (c.activeSceneId) console.log(`  activeSceneId: ${c.activeSceneId}`);
        const sceneCount = c.scenes?.length ?? 0;
        console.log(`  scenes:        ${sceneCount}`);
      });
      process.exit(exitCodeFromToolResult(envelope));
    });
}
