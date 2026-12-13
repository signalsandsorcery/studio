"use strict";
/**
 * sas scene — scene management
 *
 * All commands dispatch through POST /api/v1/execute → ToolRegistry, the
 * single canonical entry point for state mutations (see sas-app
 * docs-ai-planning/ai-orchestration-design.md §23.2). Avoid direct REST
 * routes — the API server doesn't define them.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerSceneCommand = registerSceneCommand;
const client_1 = require("../client");
const output_1 = require("../output");
function registerSceneCommand(program) {
    const scene = program
        .command('scene')
        .description('Scene management');
    // ── list ────────────────────────────────────────────────────────────
    scene
        .command('list')
        .description('List all scenes in the current project')
        .action(async () => {
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('scene_get_all');
        (0, output_1.printToolResult)(envelope, (op) => {
            if ((0, output_1.isJsonMode)()) {
                console.log(JSON.stringify(op, null, 2));
                return;
            }
            const scenes = op.changes?.scenes ?? [];
            if (scenes.length === 0) {
                console.log('(no scenes)');
                return;
            }
            const rows = scenes.map((s) => ({
                id: s.id.slice(0, 8),
                name: s.name,
            }));
            (0, output_1.printTable)(rows, ['id', 'name']);
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    // ── create ──────────────────────────────────────────────────────────
    scene
        .command('create <name>')
        .description('Create a new scene')
        .option('--bars <bars>', 'Loop length in bars (2, 4, 8, or 16)', (v) => Number(v))
        .action(async (name, opts) => {
        const client = new client_1.SASClient(program.opts());
        const params = { name };
        if (opts.bars !== undefined)
            params.barLength = opts.bars;
        const envelope = await client.execute('scene_create', params);
        (0, output_1.printToolResult)(envelope, (op) => {
            const c = op.changes;
            console.log(op.message ?? `Created scene '${name}'`);
            if (c?.sceneId)
                console.log(`  sceneId: ${c.sceneId}`);
            if (c?.dbSceneId)
                console.log(`  dbSceneId: ${c.dbSceneId}`);
            if (c?.barLength)
                console.log(`  bars: ${c.barLength}`);
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    // ── delete ──────────────────────────────────────────────────────────
    scene
        .command('delete <id>')
        .description('Delete a scene')
        .action(async (id) => {
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('scene_delete', {
            sceneId: id,
        });
        (0, output_1.printToolResult)(envelope);
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    // ── tracks ──────────────────────────────────────────────────────────
    scene
        .command('tracks <id>')
        .description('List tracks in a scene')
        .action(async (id) => {
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('scene_get_tracks', {
            sceneId: id,
        });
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
                name: String(t.name ?? '—'),
                role: String(t.role ?? '—'),
            }));
            (0, output_1.printTable)(rows, ['id', 'name', 'role']);
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    // ── get-bars ────────────────────────────────────────────────────────
    scene
        .command('get-bars <id>')
        .description('Read the loop length (in bars) of a scene')
        .action(async (id) => {
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('scene_get_bars', {
            sceneId: id,
        });
        (0, output_1.printToolResult)(envelope, (op) => {
            const bars = op.changes?.barLength;
            const sceneName = op.changes?.sceneName ?? id;
            console.log(`${sceneName}: ${bars} bars`);
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    // ── set-bars ────────────────────────────────────────────────────────
    scene
        .command('set-bars <id> <bars>')
        .description('Change the loop length of a scene (2, 4, 8, or 16). Refuses if the scene already has tracks.')
        .action(async (id, barsRaw) => {
        const client = new client_1.SASClient(program.opts());
        const barLength = Number(barsRaw);
        const envelope = await client.execute('scene_set_bars', {
            sceneId: id,
            barLength,
        });
        (0, output_1.printToolResult)(envelope, (op) => {
            console.log(op.message ?? 'OK');
            if (op.changes?.chordProgressionCleared) {
                console.log('  (chord progression was cleared — regenerate with set_musical_context if needed)');
            }
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
}
//# sourceMappingURL=scene.js.map