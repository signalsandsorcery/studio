"use strict";
/**
 * sas project — project binding state
 *
 * `state` maps to project_get_status. There is no bind or unbind here: the binding follows the project open in the app.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerProjectCommand = registerProjectCommand;
const client_1 = require("../client");
const output_1 = require("../output");
function registerProjectCommand(program) {
    const project = program
        .command('project')
        .description('Project binding and management');
    // ── state ───────────────────────────────────────────────────────────
    project
        .command('state')
        .description('Show current project binding state')
        .action(async () => {
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('project_get_status');
        (0, output_1.printToolResult)(envelope, (op) => {
            const c = op.changes;
            if (!c?.bound) {
                console.log('No project bound');
                return;
            }
            console.log(`Bound: ${c.projectName ?? '(unnamed)'}`);
            if (c.projectId)
                console.log(`  projectId:     ${c.projectId}`);
            if (c.activeSceneId)
                console.log(`  activeSceneId: ${c.activeSceneId}`);
            const sceneCount = c.scenes?.length ?? 0;
            console.log(`  scenes:        ${sceneCount}`);
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
}
//# sourceMappingURL=project.js.map