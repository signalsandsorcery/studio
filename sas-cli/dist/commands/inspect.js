"use strict";
/**
 * sas inspect — read-only project / scene / track / history snapshots.
 *
 * Per Anthropic's "separate inspection from mutation" principle, this
 * family is the broad-read half of the agent surface. Output is stable
 * JSON in --json mode (public contract); human mode shows compact
 * summaries.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerInspectCommand = registerInspectCommand;
const client_1 = require("../client");
const output_1 = require("../output");
function registerInspectCommand(program) {
    const inspect = program
        .command('inspect')
        .description('Read-only views of project / scene / track / history state');
    inspect
        .command('project')
        .description('Snapshot of the current project: scenes, tracks, musical context, history')
        .option('--include <subsections>', 'Comma-separated list: scenes,tracks,musical_context,renders,history', 'scenes,tracks,musical_context,renders,history')
        .action(async (opts) => {
        const include = opts.include.split(',').map((s) => s.trim()).filter(Boolean);
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('sas_inspect_project', { include });
        (0, output_1.printToolResult)(envelope, (op) => {
            const c = op.changes;
            if (!c)
                return;
            if (c.project)
                console.log(`Project: ${c.project.name} (${c.project.id})`);
            if (c.scenes)
                console.log(`Scenes: ${c.scenes.length}`);
            if (c.tracks)
                console.log(`Tracks: ${c.tracks.length}`);
            if (c.musical_context) {
                const m = c.musical_context;
                console.log(`Key: ${m.key ?? '—'} · BPM: ${m.bpm ?? '—'}`);
                if (m.chord_progression)
                    console.log(`Chords: ${m.chord_progression}`);
            }
            if (c.history)
                console.log(`Recent checkpoints: ${c.history.length}`);
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    inspect
        .command('scene [sceneId]')
        .description('Snapshot of one scene (defaults to active scene)')
        .action(async (sceneId) => {
        const client = new client_1.SASClient(program.opts());
        const params = sceneId ? { sceneId } : {};
        const envelope = await client.execute('sas_inspect_scene', params);
        (0, output_1.printToolResult)(envelope, (op) => {
            const c = op.changes;
            if (!c)
                return;
            if (c.scene)
                console.log(`Scene: ${c.scene.name} (${c.scene.id})`);
            if (c.tracks) {
                for (const t of c.tracks) {
                    const flags = [t.muted && 'M', t.solo && 'S'].filter(Boolean).join('');
                    console.log(`  • ${t.name}${flags ? ` [${flags}]` : ''}`);
                }
            }
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    inspect
        .command('track <trackId>')
        .description('Snapshot of one track')
        .action(async (trackId) => {
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('sas_inspect_track', { trackId });
        (0, output_1.printToolResult)(envelope, (op) => {
            const t = op.changes?.track;
            if (!t)
                return;
            console.log(`Track: ${t.name} (${t.id})`);
            console.log(`  mute=${t.muted} solo=${t.solo} vol=${t.volume.toFixed(2)} pan=${t.pan.toFixed(2)}`);
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    inspect
        .command('history')
        .description('List recent checkpoints')
        .option('--limit <n>', 'Max entries to show', (v) => parseInt(v, 10), 10)
        .action(async (opts) => {
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('sas_inspect_history', { limit: opts.limit });
        (0, output_1.printToolResult)(envelope, (op) => {
            const h = op.changes?.history ?? [];
            if (h.length === 0) {
                console.log('(no checkpoints)');
                return;
            }
            for (const c of h) {
                console.log(`  ${c.created_at}  ${c.name}  [${c.created_by}]`);
            }
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
}
//# sourceMappingURL=inspect.js.map