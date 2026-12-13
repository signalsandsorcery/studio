"use strict";
/**
 * sas generate — AI generation commands
 *
 * The original `bulk-add` REST endpoint was never implemented in the API
 * server. The replacement is the `compose_scene` workflow tool (creates a
 * new scene populated with AI-generated tracks) or `add_instrument` (adds
 * one track to an existing scene). Both are dispatched via /api/v1/execute.
 *
 * This command keeps a thin shim that forwards to compose_scene and prints
 * a discoverability hint. Use `sas help compose_scene` for the full schema.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerGenerateCommand = registerGenerateCommand;
const client_1 = require("../client");
const output_1 = require("../output");
function registerGenerateCommand(program) {
    const generate = program
        .command('generate')
        .description('AI-powered generation (MIDI, tracks)');
    generate
        .command('bulk-add')
        .description('Use compose_scene to create a populated scene (legacy alias)')
        .requiredOption('--scene-name <name>', 'Name for the new scene to be created')
        .option('--description <prompt>', 'Free-text composition prompt', 'lo-fi hip hop loop')
        .action(async (opts) => {
        console.error("[deprecated] 'sas generate bulk-add' has shifted from add-to-existing to compose-new.");
        console.error("  This shim calls compose_scene. For per-track control or to add to an existing scene,");
        console.error("  use 'sas run compose_scene --json-body \\'{...}\\'' or 'sas run add_instrument -p sceneId=... -p ...'.");
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('compose_scene', {
            description: opts.description,
            sceneName: opts.sceneName,
        });
        (0, output_1.printToolResult)(envelope);
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    // ── track ───────────────────────────────────────────────────────────
    // Hand-written shortcut for the `generate_track` composite. Mirrors
    // the `cli.command: 'generate track'` metadata advertised by the tool.
    // First-turn primitive for "generate a bassline" / "give me drums" —
    // bundles project check, scene auto-creation, track creation, optional
    // musical context, and MIDI generation atomically.
    generate
        .command('track')
        .description('Atomically create + generate MIDI for a track (auto-creates a scene if none active)')
        .requiredOption('--role <role>', 'Track role (bass, drums, keys, lead, pads, ...)')
        .requiredOption('--prompt <prompt>', 'Natural-language description of what to generate')
        .option('--name <name>', 'Display name for the track (defaults to capitalized role)')
        .option('--scene-name <name>', 'Name for the scene to create when none is active')
        .option('--bpm <bpm>', 'Tempo in BPM', (v) => Number(v))
        .option('--key <key>', 'Musical key (e.g. "A")')
        .option('--mode <mode>', 'Mode ("minor", "major", ...)')
        .option('--bars <bars>', 'Length in bars (1-32)', (v) => Number(v))
        .action(async (opts) => {
        const client = new client_1.SASClient(program.opts());
        const params = {
            role: opts.role,
            prompt: opts.prompt,
        };
        if (opts.name !== undefined)
            params.name = opts.name;
        if (opts.sceneName !== undefined)
            params.sceneName = opts.sceneName;
        if (opts.bpm !== undefined)
            params.bpm = opts.bpm;
        if (opts.key !== undefined)
            params.key = opts.key;
        if (opts.mode !== undefined)
            params.mode = opts.mode;
        if (opts.bars !== undefined)
            params.bars = opts.bars;
        const envelope = await client.execute('generate_track', params);
        (0, output_1.printToolResult)(envelope, (op) => {
            const c = op.changes;
            console.log(op.message ?? `Generated ${opts.role} track`);
            if (c?.sceneId)
                console.log(`  sceneId: ${c.sceneId}`);
            if (c?.sceneCreated)
                console.log(`  sceneCreated: yes`);
            if (c?.trackId)
                console.log(`  trackId: ${c.trackId}`);
            if (c?.trackName)
                console.log(`  trackName: ${c.trackName}`);
            if (c?.notesGenerated != null)
                console.log(`  notesGenerated: ${c.notesGenerated}`);
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
}
//# sourceMappingURL=generate.js.map