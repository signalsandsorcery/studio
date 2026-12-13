/**
 * `sas health` — quick liveness check against /api/v1/health.
 *
 * Returns exit code 0 if the server responds, non-zero otherwise.
 * Useful in shell pipelines to guard against calling `sas run ...`
 * when the app isn't running.
 */
import type { Command } from 'commander';
export declare function registerHealthCommand(program: Command): void;
//# sourceMappingURL=health.d.ts.map