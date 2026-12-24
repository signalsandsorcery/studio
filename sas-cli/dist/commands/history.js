"use strict";
/**
 * sas history list — the project's undo and redo steps. `sas undo` and `sas redo` step them.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerHistoryCommand = registerHistoryCommand;
const client_1 = require("../client");
const output_1 = require("../output");
const line = (row) => `  ${row.created_at ?? '-'}  ${row.name}  [${row.created_by ?? '-'}]`;
function registerHistoryCommand(program) {
    const history = program.command('history').description("The project's undo history. To undo or redo a step: sas undo, sas redo.");
    history
        .command('list')
        .description('List the undo steps, newest first, then the redo steps')
        .option('--limit <n>', 'Max entries', (v) => parseInt(v, 10), 10)
        .action(async (opts) => {
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('sas_history_list', { limit: opts.limit });
        (0, output_1.printToolResult)(envelope, (op) => {
            const undo = op.changes?.history ?? [];
            const redo = op.changes?.redo ?? [];
            console.log(undo.length > 0 ? undo.map(line).join('\n') : '(nothing to undo)');
            if (redo.length > 0)
                console.log(['Redo:', ...redo.map(line)].join('\n'));
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
}
//# sourceMappingURL=history.js.map