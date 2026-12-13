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
import EventSource from 'eventsource';
import { getConfig } from '../config';

export function registerEventsCommand(program: Command): void {
  const events = program
    .command('events')
    .description('Event stream commands');

  events
    .command('stream')
    .description('Long-poll /api/v1/events/stream and print NDJSON')
    .option('--filter <type>', 'Only print events whose event-name contains the given substring')
    .action(async (opts: { filter?: string }) => {
      const cfg = getConfig();
      const host = program.opts().host ?? cfg.host ?? 'localhost';
      const port = program.opts().port ?? cfg.port ?? 7655;
      const url = `http://${host}:${port}/api/v1/events/stream`;

      const filter = opts.filter;
      const headers = cfg.token ? { Authorization: `Bearer ${cfg.token}` } : undefined;
      const es = new EventSource(url, headers ? { headers } : undefined);

      es.onerror = (err: MessageEvent) => {
        const message =
          (err as unknown as { message?: string }).message ?? 'SSE connection error (is the app running?)';
        console.error(`events stream error: ${message}`);
      };

      // Catch named events — the ToolRegistry relay publishes `domainEvent`,
      // `jobProgress`, `jobComplete`, `jobFailed`. We subscribe to all of
      // them so the CLI shows a unified stream.
      const interestingTypes = ['domainEvent', 'jobProgress', 'jobComplete', 'jobFailed'];
      for (const t of interestingTypes) {
        es.addEventListener(t, (ev: MessageEvent) => {
          if (filter && !t.includes(filter)) return;
          let data: unknown = ev.data;
          try {
            data = JSON.parse(ev.data);
          } catch {
            /* not JSON — print raw */
          }
          console.log(JSON.stringify({ event: t, data }));
        });
      }

      // Keep the CLI alive. Ctrl-C exits cleanly.
      process.on('SIGINT', () => {
        es.close();
        process.exit(0);
      });
    });
}
