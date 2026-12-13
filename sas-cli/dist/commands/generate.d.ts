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
import { Command } from 'commander';
export declare function registerGenerateCommand(program: Command): void;
//# sourceMappingURL=generate.d.ts.map