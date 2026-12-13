/**
 * sas scene — scene management
 *
 * All commands dispatch through POST /api/v1/execute → ToolRegistry, the
 * single canonical entry point for state mutations (see sas-app
 * docs-ai-planning/ai-orchestration-design.md §23.2). Avoid direct REST
 * routes — the API server doesn't define them.
 */
import { Command } from 'commander';
export declare function registerSceneCommand(program: Command): void;
//# sourceMappingURL=scene.d.ts.map