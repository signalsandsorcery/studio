/**
 * sas track — track management
 *
 * Dispatches via /api/v1/execute → ToolRegistry. The CLI accepts either an
 * engine track id or a track display name; the underlying tools resolve
 * the selector via findTrackBySelector.
 */
import { Command } from 'commander';
export declare function registerTrackCommand(program: Command): void;
//# sourceMappingURL=track.d.ts.map