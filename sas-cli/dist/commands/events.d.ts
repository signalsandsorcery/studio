/**
 * `sas events stream` — subscribe to the SAS SSE event stream.
 *
 * Section 22/23.2 of ai-orchestration-design.md: shell-capable agents
 * should be able to tail typed domain events to coordinate with the
 * audio engine without polling.
 *
 * Output format: NDJSON. One event per line — `{event, data}`.
 */
import type { Command } from 'commander';
export declare function registerEventsCommand(program: Command): void;
//# sourceMappingURL=events.d.ts.map