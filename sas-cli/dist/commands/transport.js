"use strict";
/**
 * sas transport — playback transport controls
 *
 * Maps to the dsl_play / dsl_stop / dsl_set_tempo / dsl_get_tempo_info
 * tools registered in src/main/tools/transport-controls.ts.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerTransportCommand = registerTransportCommand;
const client_1 = require("../client");
const output_1 = require("../output");
function registerTransportCommand(program) {
    const transport = program
        .command('transport')
        .description('Playback transport controls');
    // ── play ────────────────────────────────────────────────────────────
    transport
        .command('play')
        .description('Start transport playback')
        .action(async () => {
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('dsl_play');
        (0, output_1.printToolResult)(envelope);
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    // ── stop ────────────────────────────────────────────────────────────
    transport
        .command('stop')
        .description('Stop transport playback')
        .action(async () => {
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('dsl_stop');
        (0, output_1.printToolResult)(envelope);
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    // ── bpm [value] ─────────────────────────────────────────────────────
    transport
        .command('bpm [value]')
        .description('Get or set the project BPM')
        .action(async (value) => {
        const client = new client_1.SASClient(program.opts());
        if (value !== undefined) {
            const bpm = parseFloat(value);
            if (!Number.isFinite(bpm) || bpm <= 0) {
                console.error(`BPM must be a positive number (got ${value})`);
                process.exit(2);
            }
            const envelope = await client.execute('dsl_set_tempo', { bpm });
            (0, output_1.printToolResult)(envelope);
            process.exit((0, output_1.exitCodeFromToolResult)(envelope));
        }
        else {
            const envelope = await client.execute('dsl_get_tempo_info');
            (0, output_1.printToolResult)(envelope, (op) => {
                const tempo = op.changes?.bpm ?? op.changes?.tempo ?? op.changes?.new_tempo;
                if (tempo !== undefined) {
                    console.log(`BPM: ${tempo}`);
                }
                else {
                    console.log(op.message ?? 'OK');
                }
            });
            process.exit((0, output_1.exitCodeFromToolResult)(envelope));
        }
    });
}
//# sourceMappingURL=transport.js.map