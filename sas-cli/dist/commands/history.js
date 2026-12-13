"use strict";
/**
 * sas history — explicit user-driven reversibility surface.
 *
 *   sas history list
 *   sas history checkpoint <name>
 *   sas history undo <name>
 *   sas history prune
 *   sas history delete <name>
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerHistoryCommand = registerHistoryCommand;
const client_1 = require("../client");
const output_1 = require("../output");
function registerHistoryCommand(program) {
    const history = program
        .command('history')
        .description('Project checkpoints — the reversibility surface. Use when the user says "undo", "revert", "go back", or "save this state".');
    history.addHelpText('after', `\nExamples\n` +
        `  sas history list                             # see all checkpoints (newest first)\n` +
        `  sas history checkpoint "before-revise"       # save current state\n` +
        `  sas history undo "before-revise"             # restore to that checkpoint\n` +
        `\nWhen the user says...                        run...\n` +
        `  "undo that" / "go back"                      sas history list   (find the most recent\n` +
        `                                                                  auto-checkpoint, then\n` +
        `                                                                  sas history undo <name>)\n` +
        `  "save this state" / "checkpoint this"        sas history checkpoint <descriptive-name>\n` +
        `  "revert to before X"                         sas history list, then sas history undo <name>\n` +
        `\nNote: composite mutations (sas make / sas revise / sas apply) auto-create a\n` +
        `checkpoint named after the operation. List them with "sas history list" and\n` +
        `restore with "sas history undo <name>".\n`);
    history
        .command('list')
        .description('List checkpoints (newest first)')
        .option('--limit <n>', 'Max entries', (v) => parseInt(v, 10), 10)
        .action(async (opts) => {
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('sas_history_list', { limit: opts.limit });
        (0, output_1.printToolResult)(envelope, (op) => {
            const list = op.changes?.history ?? [];
            if (list.length === 0) {
                console.log('(no checkpoints)');
                return;
            }
            for (const c of list) {
                const note = c.notes ? `  // ${c.notes}` : '';
                console.log(`  ${c.created_at}  ${c.name}  [${c.created_by}]${note}`);
            }
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    history
        .command('checkpoint <name>')
        .description('Manually create a named checkpoint')
        .option('--notes <text>', 'Optional annotation')
        .action(async (name, opts) => {
        const client = new client_1.SASClient(program.opts());
        const params = { name };
        if (opts.notes)
            params.notes = opts.notes;
        const envelope = await client.execute('sas_history_checkpoint', params);
        (0, output_1.printToolResult)(envelope, (op) => {
            const c = op.changes?.checkpoint;
            if (!c)
                return;
            console.log(`Saved '${c.name}' (id ${c.id})`);
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    history
        .command('undo <name>')
        .description('Restore the project to a named checkpoint')
        .action(async (name) => {
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('sas_history_undo', { name });
        (0, output_1.printToolResult)(envelope, (op) => {
            const r = op.changes?.restored;
            if (!r)
                return;
            console.log(`Restored '${r.name}' (created ${r.created_at})`);
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    history
        .command('prune')
        .description('Drop expired checkpoints')
        .action(async () => {
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('sas_history_prune', {});
        (0, output_1.printToolResult)(envelope, (op) => {
            console.log(`Removed ${op.changes?.removed ?? 0} expired checkpoint(s)`);
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    history
        .command('delete <name>')
        .description('Delete a single named checkpoint')
        .action(async (name) => {
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('sas_history_delete', { name });
        (0, output_1.printToolResult)(envelope, (op) => {
            console.log(op.message ?? '');
        });
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
}
//# sourceMappingURL=history.js.map