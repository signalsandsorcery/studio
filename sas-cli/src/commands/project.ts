/**
 * sas project — project binding commands
 *
 * `state` maps to project_get_status. `bind`/`unbind` are intentionally not
 * exposed as tools — project lifecycle is handled by the app's startup
 * binding service, not the AI/CLI surface. Those commands are kept as
 * stubs that print a clear "not implemented" message.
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

  // ── bind ────────────────────────────────────────────────────────────
  // No tool exposes project bind — the app's startup-time ProjectBindingService
  // follows the project open in the app. Print a clear message instead of 404.
  project
    .command('bind <filePath>')
    .description('Bind to a project file (not exposed via the tool surface)')
    .option('--name <name>', 'Project name')
    .action(async (filePath: string) => {
      console.error('project bind is not available via the tool surface.');
      console.error(
        `Open the project from the Signals & Sorcery Studio app — the binding service detects it automatically. (requested filePath=${filePath})`,
      );
      process.exit(2);
    });

  // ── unbind ──────────────────────────────────────────────────────────
  project
    .command('unbind')
    .description('Unbind from current project (not exposed via the tool surface)')
    .action(async () => {
      console.error('project unbind is not available via the tool surface.');
      console.error(
        'Project binding follows the project open in the app; closing or switching it there unbinds automatically.',
      );
      process.exit(2);
    });
}
