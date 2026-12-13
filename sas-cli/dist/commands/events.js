"use strict";
/**
 * `sas events stream` — subscribe to the SAS SSE event stream.
 *
 * Section 22/23.2 of ai-orchestration-design.md: shell-capable agents
 * should be able to tail typed domain events to coordinate with the
 * audio engine without polling.
 *
 * Output format: NDJSON. One event per line — `{event, data}`.
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerEventsCommand = registerEventsCommand;
const eventsource_1 = __importDefault(require("eventsource"));
const config_1 = require("../config");
function registerEventsCommand(program) {
    const events = program
        .command('events')
        .description('Event stream commands');
    events
        .command('stream')
        .description('Long-poll /api/v1/events/stream and print NDJSON')
        .option('--filter <type>', 'Only print events whose event-name contains the given substring')
        .action(async (opts) => {
        const cfg = (0, config_1.getConfig)();
        const host = program.opts().host ?? cfg.host ?? 'localhost';
        const port = program.opts().port ?? cfg.port ?? 7655;
        const url = `http://${host}:${port}/api/v1/events/stream`;
        const filter = opts.filter;
        const headers = cfg.token ? { Authorization: `Bearer ${cfg.token}` } : undefined;
        const es = new eventsource_1.default(url, headers ? { headers } : undefined);
        es.onerror = (err) => {
            const message = err.message ?? 'SSE connection error (is the app running?)';
            console.error(`events stream error: ${message}`);
        };
        // Catch named events — the ToolRegistry relay publishes `domainEvent`,
        // `jobProgress`, `jobComplete`, `jobFailed`. We subscribe to all of
        // them so the CLI shows a unified stream.
        const interestingTypes = ['domainEvent', 'jobProgress', 'jobComplete', 'jobFailed'];
        for (const t of interestingTypes) {
            es.addEventListener(t, (ev) => {
                if (filter && !t.includes(filter))
                    return;
                let data = ev.data;
                try {
                    data = JSON.parse(ev.data);
                }
                catch {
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
//# sourceMappingURL=events.js.map