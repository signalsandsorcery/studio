/**
 * sas deck — deck status and monitoring
 *
 * `deck status` is intentionally not implemented as a tool — deck state is
 * pushed via the SSE event stream rather than queried per-call. Use
 * `sas deck watch` (live SSE) or read the underlying engine state from the
 * app UI. The command is kept here as a clear stub.
 */
import { Command } from 'commander';
export declare function registerDeckCommand(program: Command): void;
//# sourceMappingURL=deck.d.ts.map