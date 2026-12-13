"use strict";
/**
 * sas plan — produce a typed JSON Plan from intent.
 *
 *   sas plan "make me a chill lo-fi beat"        # free-text intent → typed plan
 *   sas plan "..." --plan-out plan.json          # write plan to disk
 *   sas plan "..." --chain-only                  # legacy: prereq-chain preview only
 *
 * Phase 5 replaces Phase 4's pure-chain output with a typed Plan that
 * the agent can hand to `sas validate` and `sas apply`. The legacy
 * `--chain-only` mode is preserved for back-compat — agents that just
 * want the prereq preview still get it.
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
exports.registerPlanCommand = registerPlanCommand;
const fs = __importStar(require("fs"));
const client_1 = require("../client");
const output_1 = require("../output");
function registerPlanCommand(program) {
    program
        .command('plan <intent...>')
        .description('Plan a multi-step goal from natural-language intent — returns ordered steps + prereq chain (does NOT mutate; pair with `sas validate` and `sas apply`)')
        .option('--plan-out <file>', 'Write the plan JSON to this file')
        .option('--chain-only', 'Skip plan creation; return Phase 4 prereq-chain preview only')
        .option('--type <planType>', 'Force a specific PlanType (scene_create, track_revise, ...)')
        .action(async (intentParts, opts) => {
        const intent = intentParts.join(' ').trim();
        if (!intent) {
            console.error('Error: intent is required, e.g. sas plan "make me a chill lo-fi beat"');
            process.exit(2);
        }
        // Legacy chain-only mode (Phase 4 surface).
        if (opts.chainOnly) {
            await runChainOnly(program, intent);
            return;
        }
        // Phase 5: typed plan output via sas_create_plan.
        const client = new client_1.SASClient(program.opts());
        const params = { intent };
        if (opts.type)
            params.type = opts.type;
        const envelope = await client.execute('sas_create_plan', params);
        // Write the plan to disk if requested (regardless of mode).
        if (opts.planOut && envelope.success && envelope.data?.changes?.plan) {
            fs.writeFileSync(opts.planOut, JSON.stringify(envelope.data.changes.plan, null, 2));
        }
        (0, output_1.printToolResult)(envelope, (op) => {
            const c = op.changes;
            if (!c?.plan)
                return;
            console.log(`Plan: ${c.plan.id}`);
            console.log(`Intent: ${c.plan.intent}`);
            console.log(`Type: ${c.plan.type}  ·  Rollback: ${c.plan.rollback.strategy}`);
            console.log(`Steps:`);
            for (const s of c.plan.steps) {
                console.log(`  • ${s.label ?? s.type}`);
            }
            if (opts.planOut)
                console.log(`Wrote plan to: ${opts.planOut}`);
            console.log('');
            console.log(`Next: sas validate ${opts.planOut ?? '<plan-file>'}  →  sas apply ${opts.planOut ?? '<plan-file>'}`);
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
}
async function runChainOnly(program, goal) {
    const client = new client_1.SASClient(program.opts());
    const envelope = await client.post('/plan-for-goal', { goal });
    if ((0, output_1.isJsonMode)()) {
        console.log(JSON.stringify(envelope, null, 2));
        process.exit(envelope.success ? 0 : 2);
    }
    if (!envelope.success) {
        console.error(`Error: ${envelope.error ?? 'plan request failed'}`);
        process.exit(2);
    }
    const data = envelope.data;
    if (!data) {
        console.log('OK');
        process.exit(0);
    }
    console.log(`Plan for "${data.goal}" (target tool: ${data.tool}):`);
    if (data.role)
        console.log(`  role hint: ${data.role}`);
    (0, output_1.printPrerequisiteChain)(data.prerequisiteChain, data.goal, { stream: 'stdout' });
    const anyMissing = data.prerequisiteChain.some((s) => s.status === 'missing');
    process.exit(anyMissing ? 1 : 0);
}
//# sourceMappingURL=plan.js.map