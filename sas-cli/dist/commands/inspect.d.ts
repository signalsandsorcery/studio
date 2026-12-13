/**
 * sas inspect — read-only project / scene / track / history snapshots.
 *
 * Per Anthropic's "separate inspection from mutation" principle, this
 * family is the broad-read half of the agent surface. Output is stable
 * JSON in --json mode (public contract); human mode shows compact
 * summaries.
 */
import { Command } from 'commander';
export declare function registerInspectCommand(program: Command): void;
//# sourceMappingURL=inspect.d.ts.map