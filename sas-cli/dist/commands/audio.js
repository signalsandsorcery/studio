"use strict";
/**
 * sas audio — audio device + output routing discovery
 *
 * Wraps the deferred audio_* read-only actions (audio_list_devices,
 * audio_get_routing_config) with intent-mapped Commander subcommands. The
 * actions are deferred (loaded via tool_search by default) but agents prefer
 * the `sas audio <verb>` shape.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerAudioCommand = registerAudioCommand;
const client_1 = require("../client");
const output_1 = require("../output");
function registerAudioCommand(program) {
    const audio = program
        .command('audio')
        .description('Audio device + routing inspection. Use when the user asks "what audio devices are available", "which output am I using", or "which channels is it playing on".');
    audio.addHelpText('after', `\nExamples\n` +
        `  sas audio devices                  # list output + input devices\n` +
        `  sas audio routing-config           # output device + the one output channel pair\n`);
    // ── devices ─────────────────────────────────────────────────────────
    audio
        .command('devices')
        .description('List audio output + input devices known to the engine')
        .action(async () => {
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('audio_list_devices', {});
        (0, output_1.printToolResult)(envelope, (op) => {
            if ((0, output_1.isJsonMode)()) {
                console.log(JSON.stringify(op, null, 2));
                return;
            }
            const devices = op.changes?.devices ?? [];
            if (devices.length === 0) {
                console.log('(no devices)');
                return;
            }
            const rows = devices.map((d) => ({
                id: String(d.id ?? '').slice(0, 32),
                name: d.name,
                channels: d.channelCount != null ? String(d.channelCount) : '—',
                default: d.isDefault ? 'yes' : '',
            }));
            (0, output_1.printTable)(rows, ['id', 'name', 'channels', 'default']);
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    // ── routing-config ──────────────────────────────────────────────────
    audio
        .command('routing-config')
        .description('Print the audio routing config (output device + the one output channel pair everything plays on)')
        .action(async () => {
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('audio_get_routing_config', {});
        (0, output_1.printToolResult)(envelope, (op) => {
            if ((0, output_1.isJsonMode)()) {
                console.log(JSON.stringify(op, null, 2));
                return;
            }
            const config = op.changes?.config;
            const pair = config?.outputPair;
            console.log(`output device: ${config?.outputDeviceId || '(current device)'}`);
            console.log(`output channels: ${pair ? `${pair.left}-${pair.right}` : 'unknown'}`);
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
}
//# sourceMappingURL=audio.js.map