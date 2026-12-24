"use strict";
/**
 * sas job — job management
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerJobCommand = registerJobCommand;
const client_1 = require("../client");
const output_1 = require("../output");
function registerJobCommand(program) {
    const job = program
        .command('job')
        .description('Manage long-running jobs');
    job
        .command('list')
        .description('List all jobs')
        .option('--status <status>', 'Filter by status')
        .action(async (opts) => {
        const client = new client_1.SASClient(program.opts());
        const query = opts.status ? `?status=${opts.status}` : '';
        const result = await client.get(`/jobs${query}`);
        (0, output_1.printResult)(result, (data) => {
            if ((0, output_1.isJsonMode)())
                return JSON.stringify(data);
            const rows = data.map((j) => ({
                id: j.id.slice(0, 8),
                operation: j.operation,
                status: j.status,
                progress: j.progress !== undefined ? `${j.progress}%` : '—',
            }));
            (0, output_1.printTable)(rows, ['id', 'operation', 'status', 'progress']);
            return '';
        });
    });
    job
        .command('status <jobId>')
        .description('Get job status')
        .action(async (jobId) => {
        const client = new client_1.SASClient(program.opts());
        const result = await client.get(`/jobs/${jobId}`);
        (0, output_1.printResult)(result);
        process.exit((0, output_1.exitCodeFromEnvelope)(result));
    });
    job
        .command('wait <jobId>')
        .description('Wait for job to complete')
        .option('--timeout <seconds>', 'Timeout in seconds', '300')
        .action(async (jobId, opts) => {
        const client = new client_1.SASClient(program.opts());
        const timeoutMs = parseInt(opts.timeout, 10) * 1000;
        const result = await client.wait(`/jobs/${jobId}/wait?timeout=${timeoutMs}`, timeoutMs);
        (0, output_1.printResult)(result);
        if (!result.success)
            process.exit(4);
        const job = result.data;
        if (job?.status === 'failed')
            process.exit(5);
    });
    job
        .command('cancel <jobId>')
        .description('Cancel a running job')
        .action(async (jobId) => {
        const client = new client_1.SASClient(program.opts());
        const result = await client.post(`/jobs/${jobId}/cancel`);
        (0, output_1.printResult)(result);
    });
}
//# sourceMappingURL=job.js.map