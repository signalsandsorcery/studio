/**
 * sas-cli — Phase 5C creative composite shortcuts.
 *
 *   sas make beat            → make_beat composite (typed scene_create plan)
 *   sas revise track <id>    → revise_track composite (track_revise plan)
 *   sas revise scene         → revise_scene composite (eager-expand plan)
 *   sas summarize project    → summarize_project (read-only prose)
 *
 * Every shortcut dispatches through POST /api/v1/execute → ToolRegistry,
 * just like the auto-generated `sas run <action>` fallback. Hand-written
 * here so users get friendly flag names instead of `-p key=value` plumbing.
 */
import { Command } from 'commander';
export declare function registerMakeCommand(program: Command): void;
export declare function registerReviseCommand(program: Command): void;
export declare function registerSummarizeCommand(program: Command): void;
//# sourceMappingURL=creative.d.ts.map