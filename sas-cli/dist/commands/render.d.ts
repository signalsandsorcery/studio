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
import { Command } from 'commander';
export declare function registerRenderCommand(program: Command): void;
//# sourceMappingURL=render.d.ts.map