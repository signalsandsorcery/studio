"use strict";
/**
 * sas validate / sas apply — typed-plan execution surface.
 *
 *   sas validate <plan-file|->     # check, print PlanValidationResult
 *   sas apply <plan-file|-> [opts] # execute with auto-checkpoint
 *
 * `-` reads from stdin so agents can pipe `sas plan ... | sas validate -`.
 */
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerApplyCommands = registerApplyCommands;
const fs = __importStar(require("fs"));
const client_1 = require("../client");
const output_1 = require("../output");
function readPlan(planFile) {
    if (planFile === '-') {
        return JSON.parse(fs.readFileSync(0, 'utf-8'));
    }
    return JSON.parse(fs.readFileSync(planFile, 'utf-8'));
}
function registerApplyCommands(program) {
    // ── validate ─────────────────────────────────────────────────────────
    program
        .command('validate <plan-file>')
        .description('Validate a plan against current state. Use - to read from stdin.')
        .action(async (planFile) => {
        let plan;
        try {
            plan = readPlan(planFile);
        }
        catch (err) {
            console.error(`Error reading plan: ${err instanceof Error ? err.message : String(err)}`);
            process.exit(2);
        }
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('sas_validate_plan', { plan });
        (0, output_1.printToolResult)(envelope, (op) => {
            const v = op.changes?.validation;
            if (!v)
                return;
            console.log(`Valid: ${v.valid}`);
            console.log(`Risk: ${v.preview.riskLevel}${v.preview.requiresConfirmation ? ' (confirmation required)' : ''}`);
            if (v.errors.length > 0) {
                console.log(`Errors:`);
                for (const e of v.errors)
                    console.log(`  • [${e.code}] ${e.message} (${e.path})`);
            }
            if (v.warnings.length > 0) {
                console.log(`Warnings:`);
                for (const w of v.warnings)
                    console.log(`  • [${w.code}] ${w.message}`);
            }
        });
        // Exit non-zero when validation fails so scripts can branch on it.
        const code = envelope.success && envelope.data?.changes?.validation?.valid === false ? 1 : (0, output_1.exitCodeFromToolResult)(envelope);
        process.exit(code);
    });
    // ── apply ────────────────────────────────────────────────────────────
    program
        .command('apply <plan-file>')
        .description('Execute a plan. Auto-creates a checkpoint pre-apply.')
        .option('--checkpoint <name>', 'Override the auto-checkpoint name')
        .option('--auto-checkpoint', 'Use plan id for the checkpoint name (default behavior)')
        .option('--skip-checkpoint', 'Apply without creating a checkpoint (caller handles undo)')
        .option('--dry-run', 'Validate only; report what would change')
        .action(async (planFile, opts) => {
        let plan;
        try {
            plan = readPlan(planFile);
        }
        catch (err) {
            console.error(`Error reading plan: ${err instanceof Error ? err.message : String(err)}`);
            process.exit(2);
        }
        const client = new client_1.SASClient(program.opts());
        const params = { plan };
        if (opts.checkpoint)
            params.checkpointName = opts.checkpoint;
        if (opts.skipCheckpoint)
            params.skipCheckpoint = true;
        if (opts.dryRun)
            params.dryRun = true;
        const envelope = await client.execute('sas_apply_plan', params);
        (0, output_1.printToolResult)(envelope, (op) => {
            const c = op.changes;
            if (!c)
                return;
            if (op.changes && 'dryRun' in op.changes && op.changes.dryRun) {
                const v = op.changes.validation;
                if (v)
                    console.log(`[dry-run] valid=${v.valid} risk=${v.preview.riskLevel}`);
                return;
            }
            if (c.apply) {
                console.log(`Applied ${c.apply.applied_steps}/${c.apply.total_steps} steps`);
                if (c.apply.checkpoint)
                    console.log(`Checkpoint: ${c.apply.checkpoint}`);
            }
            if (c.failed_step_id)
                console.log(`Failed at: ${c.failed_step_id}`);
            if (c.rolled_back_to)
                console.log(`Rolled back to: ${c.rolled_back_to}`);
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
}
//# sourceMappingURL=apply.js.map