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
import { Command } from 'commander';
export declare function registerPreviewCommand(program: Command): void;
//# sourceMappingURL=preview.d.ts.map