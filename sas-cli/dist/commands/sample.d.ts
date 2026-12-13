/**
 * sas sample — sample-library commands
 *
 * Wraps the sample-library tools registered in
 * src/main/tools/sample-tools.ts. Today exposes:
 *   - sas sample search    → search_samples
 *   - sas sample fit       → fit_sample_to_scene
 *
 * For one-off operations not covered here (import_samples, add_sample_track),
 * use `sas run <action>` with -p flags.
 */
import { Command } from 'commander';
export declare function registerSampleCommand(program: Command): void;
//# sourceMappingURL=sample.d.ts.map