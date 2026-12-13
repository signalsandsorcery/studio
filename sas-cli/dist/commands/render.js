"use strict";
/**
 * sas render — scene rendering
 *
 * The group hosts the generated `sas render export` (export_audio: a scene to a WAV). The old
 * `sas render create` / `render performance` (render_to_performance, a render played on loop-b) were
 * retired with Deck B and the performance stack (D-674).
 *
 * `sas render status` is intentionally not implemented — render status is
 * reported via the job system. Use `sas job status <id>` after a render
 * kicks off, or `sas job wait <id>` to block until it completes.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerRenderCommand = registerRenderCommand;
function registerRenderCommand(program) {
    const render = program
        .command('render')
        .description('Render scenes to audio files. Use `render export` (export_audio) to write a scene to a WAV.');
    render.on('command:*', (operands) => {
        console.error(`error: unknown 'sas render' subcommand '${operands.join(' ')}'`);
        console.error("Run 'sas render --help' to see available subcommands (export, status).");
        process.exit(2);
    });
    // ── status ──────────────────────────────────────────────────────────
    // Render lifecycle is reported via the job system, not a per-scene status
    // endpoint. Direct users to `sas job status` rather than failing with 404.
    render
        .command('status <sceneId>')
        .description('Per-scene render status (use `sas job status <id>` instead)')
        .action(async (sceneId) => {
        console.error('render status is not exposed as a tool — render lifecycle is reported via the job system.');
        console.error(`After kicking off a render, run 'sas job list' to find the job, then 'sas job status <id>' or 'sas job wait <id>'. (sceneId=${sceneId})`);
        process.exit(2);
    });
}
//# sourceMappingURL=render.js.map