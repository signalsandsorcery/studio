/**
 * sas project — project binding commands
 *
 * `state` maps to project_get_status. `bind`/`unbind` are intentionally not
 * exposed as tools — project lifecycle is handled by the app's startup
 * binding service, not the AI/CLI surface. Those commands are kept as
 * stubs that print a clear "not implemented" message.
 */
import { Command } from 'commander';
export declare function registerProjectCommand(program: Command): void;
//# sourceMappingURL=project.d.ts.map