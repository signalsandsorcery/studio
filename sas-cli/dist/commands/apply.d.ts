/**
 * sas validate / sas apply — typed-plan execution surface.
 *
 *   sas validate <plan-file|->     # check, print PlanValidationResult
 *   sas apply <plan-file|-> [opts] # execute with auto-checkpoint
 *
 * `-` reads from stdin so agents can pipe `sas plan ... | sas validate -`.
 */
import { Command } from 'commander';
export declare function registerApplyCommands(program: Command): void;
//# sourceMappingURL=apply.d.ts.map