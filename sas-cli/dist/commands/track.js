"use strict";
/**
 * sas track — track management
 *
 * Dispatches via /api/v1/execute → ToolRegistry. The CLI accepts either an
 * engine track id or a track display name; the underlying tools resolve
 * the selector via findTrackBySelector.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerTrackCommand = registerTrackCommand;
const client_1 = require("../client");
const output_1 = require("../output");
function registerTrackCommand(program) {
    const track = program
        .command('track')
        .description('Per-track mixer: list, volume, pan, mute, solo, rename, create, delete');
    // ── list ────────────────────────────────────────────────────────────
    track
        .command('list')
        .description('List tracks (optionally filtered to a scene)')
        .option('--scene <id>', 'Restrict to a single scene (selector: name or engine id)')
        .action(async (opts) => {
        const client = new client_1.SASClient(program.opts());
        const params = {};
        if (opts.scene)
            params.sceneId = opts.scene;
        const envelope = await client.execute('dsl_list_tracks', params);
        (0, output_1.printToolResult)(envelope, (op) => {
            if ((0, output_1.isJsonMode)()) {
                console.log(JSON.stringify(op, null, 2));
                return;
            }
            const tracks = op.changes?.tracks ?? [];
            if (tracks.length === 0) {
                console.log('(no tracks)');
                return;
            }
            const rows = tracks.map((t) => ({
                id: String(t.id ?? '').slice(0, 8),
                name: t.name ?? '—',
                role: t.role ?? '—',
                scene: t.sceneId ? String(t.sceneId).slice(0, 8) : '—',
            }));
            (0, output_1.printTable)(rows, ['id', 'name', 'role', 'scene']);
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    // ── mute ────────────────────────────────────────────────────────────
    track
        .command('mute <trackId>')
        .description('Mute or unmute a track')
        .option('--unmute', 'Unmute instead of mute')
        .action(async (trackId, opts) => {
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('dsl_track_mute', {
            trackId,
            mute: !opts.unmute,
        });
        (0, output_1.printToolResult)(envelope);
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    // ── solo ────────────────────────────────────────────────────────────
    track
        .command('solo <trackId>')
        .description('Solo or unsolo a track')
        .option('--off', 'Unsolo')
        .action(async (trackId, opts) => {
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('dsl_track_solo', {
            trackId,
            solo: !opts.off,
        });
        (0, output_1.printToolResult)(envelope);
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    // ── volume ──────────────────────────────────────────────────────────
    track
        .command('volume <trackId> <level>')
        .description('Set track volume (linear fader 0.0 - 1.0)')
        .action(async (trackId, level) => {
        const volume = parseFloat(level);
        if (isNaN(volume) || volume < 0 || volume > 1) {
            console.error('Volume must be 0.0 - 1.0');
            process.exit(2);
        }
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('dsl_track_volume', {
            trackId,
            volume,
        });
        (0, output_1.printToolResult)(envelope);
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
}
//# sourceMappingURL=track.js.map