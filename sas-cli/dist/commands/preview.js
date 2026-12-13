"use strict";
/**
 * sas preview — render an audio preview of a scene or single track.
 *
 *   sas preview <scene name or id>
 *   sas preview --track-id t-abc
 *   sas preview <scene name or id> --refresh
 *
 * S-346: the app resolves the scene like every scene tool (name or id, this
 * project's scenes only); an unknown one is a plain not-found.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerPreviewCommand = registerPreviewCommand;
const client_1 = require("../client");
const output_1 = require("../output");
function registerPreviewCommand(program) {
    program
        .command('preview [sceneId]')
        .description('Render an audio preview of a scene (by name or id) or a single track')
        .option('--track-id <trackId>', 'Bounce just this track (uses C++ trackIds filter)')
        .option('--refresh', 'Force a re-render even when the cache is fresh')
        .option('--bpm <bpm>', 'Override scene BPM', (v) => Number(v))
        .option('--bars <bars>', 'Override scene bar length', (v) => Number(v))
        .action(async (sceneId, opts) => {
        const params = {};
        if (sceneId)
            params.sceneId = sceneId;
        if (opts.trackId)
            params.trackId = opts.trackId;
        if (opts.refresh)
            params.refresh = true;
        if (opts.bpm !== undefined)
            params.bpm = opts.bpm;
        if (opts.bars !== undefined)
            params.bars = opts.bars;
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('sas_render_preview', params);
        (0, output_1.printToolResult)(envelope, (op) => {
            const a = op.changes?.audio;
            if (!a)
                return;
            console.log(`URL: ${a.url}`);
            console.log(`Duration: ${a.durationSeconds.toFixed(2)}s · ${a.sampleRate} Hz`);
            console.log(`Cache: ${a.cacheHit ? 'hit' : 'miss'} (${a.staleness})`);
            console.log(`Summary: ${a.summary}`);
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
}
//# sourceMappingURL=preview.js.map