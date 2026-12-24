"use strict";
/**
 * sas status — system health check
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerStatusCommand = registerStatusCommand;
const client_1 = require("../client");
const output_1 = require("../output");
function registerStatusCommand(program) {
    program
        .command('status')
        .description('Check system health (API, engine, database, auth)')
        .action(async () => {
        const client = new client_1.SASClient(program.opts());
        const result = await client.get('/status');
        (0, output_1.printResult)(result, (data) => {
            if ((0, output_1.isJsonMode)())
                return JSON.stringify(data);
            const lines = [];
            for (const [service, info] of Object.entries(data)) {
                const icon = info.ok ? '✓' : '✗';
                const details = Object.entries(info)
                    .filter(([k]) => k !== 'ok')
                    .map(([k, v]) => `${k}=${v}`)
                    .join(', ');
                lines.push(`  ${icon} ${service.padEnd(12)} ${details}`);
            }
            return lines.join('\n');
        });
        if (!result.success) {
            process.exit(result.error?.includes('Connection refused') ? 3 : 2);
        }
    });
}
//# sourceMappingURL=status.js.map