"use strict";
/**
 * sas logs — view log file paths and tail logs
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerLogsCommand = registerLogsCommand;
const client_1 = require("../client");
const output_1 = require("../output");
function registerLogsCommand(program) {
    const logs = program
        .command('logs')
        .description('View log file locations and tail logs');
    logs
        .command('path')
        .description('Show log file locations')
        .action(async () => {
        const client = new client_1.SASClient(program.opts());
        const result = await client.get('/logs/paths');
        (0, output_1.printResult)(result, (data) => {
            return [
                `Main process:  ${data.main}`,
                `Renderer:      ${data.renderer}`,
                `User data:     ${data.userDataPath}`,
            ].join('\n');
        });
    });
}
//# sourceMappingURL=logs.js.map