"use strict";
/**
 * Output formatting — human-readable vs JSON.
 *
 * Renders the rich response envelope (`nextSteps`, `remediation`) defined in
 * sas-app's `src/shared/types/tool-result.ts`. The types are mirrored
 * here because the CLI is a sibling repo, not a workspace package — keep
 * `NextStep` and `Remediation` shapes equivalent on both sides (a CI shape-
 * equivalence test enforces drift-protection).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.__testing = void 0;
exports.setJsonMode = setJsonMode;
exports.isJsonMode = isJsonMode;
exports.setColorMode = setColorMode;
exports.printResult = printResult;
exports.printTable = printTable;
exports.exitCodeFromEnvelope = exitCodeFromEnvelope;
exports.printToolResult = printToolResult;
exports.exitCodeFromToolResult = exitCodeFromToolResult;
exports.printPrerequisiteChain = printPrerequisiteChain;
let jsonMode = false;
let colorMode = process.stdout.isTTY === true && !process.env.NO_COLOR;
function setJsonMode(enabled) {
    jsonMode = enabled;
}
function isJsonMode() {
    return jsonMode;
}
function setColorMode(enabled) {
    colorMode = enabled;
}
// Minimal ANSI helpers — kept inline rather than pulling in chalk.
const ANSI = {
    reset: '\x1b[0m',
    bold: '\x1b[1m',
    dim: '\x1b[2m',
    red: '\x1b[31m',
    green: '\x1b[32m',
    yellow: '\x1b[33m',
    cyan: '\x1b[36m',
};
function paint(text, code) {
    return colorMode ? `${code}${text}${ANSI.reset}` : text;
}
const dim = (s) => paint(s, ANSI.dim);
const bold = (s) => paint(s, ANSI.bold);
const red = (s) => paint(s, ANSI.red);
const yellow = (s) => paint(s, ANSI.yellow);
const cyan = (s) => paint(s, ANSI.cyan);
/**
 * Print API response. In JSON mode, outputs raw JSON.
 * In human mode, outputs formatted text.
 */
function printResult(envelope, humanFormatter) {
    if (jsonMode) {
        console.log(JSON.stringify(envelope, null, 2));
        return;
    }
    if (!envelope.success) {
        console.error(`${red('Error:')} ${envelope.error || 'Unknown error'}`);
        return;
    }
    if (humanFormatter && envelope.data !== undefined) {
        console.log(humanFormatter(envelope.data));
    }
    else if (envelope.data !== undefined) {
        console.log(JSON.stringify(envelope.data, null, 2));
    }
    else {
        console.log('OK');
    }
}
/**
 * Print a simple table from array of objects
 */
function printTable(rows, columns) {
    if (rows.length === 0) {
        console.log('(none)');
        return;
    }
    const cols = columns || Object.keys(rows[0]);
    const widths = cols.map((col) => {
        const maxDataWidth = rows.reduce((max, row) => {
            return Math.max(max, String(row[col] ?? '').length);
        }, 0);
        return Math.max(col.length, maxDataWidth);
    });
    // Header
    const header = cols.map((col, i) => col.toUpperCase().padEnd(widths[i])).join('  ');
    console.log(header);
    // Rows
    for (const row of rows) {
        const line = cols.map((col, i) => String(row[col] ?? '—').padEnd(widths[i])).join('  ');
        console.log(line);
    }
}
/**
 * Get exit code from envelope
 */
function exitCodeFromEnvelope(envelope) {
    if (envelope.success)
        return 0;
    if (envelope.error?.includes('Connection refused'))
        return 3;
    if (envelope.error?.includes('timed out'))
        return 4;
    return 2;
}
/**
 * Status badge for a `PrerequisiteStep`. Mirrors `statusBadge` in
 * sas-app's prerequisite-graph.ts.
 */
function badgeFor(status) {
    switch (status) {
        case 'satisfied':
            return paint('✓', ANSI.green);
        case 'missing':
            return paint('✗', ANSI.red);
        case 'optional':
            return paint('○', ANSI.yellow);
    }
}
/**
 * Render the prerequisite chain block to stderr/stdout. The chain is the
 * ordered head→leaf list of every precondition the failed tool needs;
 * already-satisfied steps are shown too so the agent sees the whole road.
 *
 * Renders to stderr by default (matches `printRemediation`) — pass
 * `{ stream: 'stdout' }` from `sas plan` so the structured output flows
 * through stdout.
 */
function printPrerequisiteChain(steps, goal, opts = {}) {
    if (steps.length === 0)
        return;
    const out = opts.stream === 'stdout' ? console.log : console.error;
    const header = goal ? `To "${goal}" you need (in order):` : 'Prerequisite chain (in order):';
    out('');
    out(`  ${dim(header)}`);
    // Compute padding so the trailing CLI commands line up.
    const labelWidth = Math.max(...steps.map((s) => s.description.length));
    steps.forEach((s, i) => {
        const num = `${i + 1}.`;
        const desc = s.description.padEnd(labelWidth + 1, ' ');
        const cmd = s.status === 'satisfied' ? dim(s.cli) : cyan(s.cli);
        out(`    ${badgeFor(s.status)} ${dim(num)} ${desc}— ${cmd}`);
        if (s.observed) {
            out(`        ${dim(`(${s.observed})`)}`);
        }
    });
    // Highlight the next step (first non-satisfied entry).
    const next = steps.find((s) => s.status !== 'satisfied');
    if (next) {
        out('');
        out(`  ${bold('Next step:')} ${cyan(next.cli)}`);
    }
    // Self-bootstrapping discovery hint — agents learn `sas plan` exists.
    if (goal) {
        out('');
        out(`  ${dim('(To preview a plan without trying the action: ')}${cyan(`sas plan "${goal}"`)}${dim(')')}`);
    }
}
/**
 * Render a `remediation` block to stderr (success=false case).
 *
 *   Reason: ...
 *   Fix:    ...
 *   Try:    sas ...
 *   <prerequisite chain block, when present>
 */
function printRemediation(r) {
    console.error(`  ${dim('Reason:')} ${r.reason}`);
    console.error(`  ${dim('Fix:')}    ${r.fix}`);
    if (r.cli)
        console.error(`  ${dim('Try:')}    ${cyan(r.cli)}`);
    if (r.prerequisiteChain && r.prerequisiteChain.length > 0) {
        printPrerequisiteChain(r.prerequisiteChain, r.goal);
    }
}
/**
 * Render a `clarification` block's choices to stderr (success=false case).
 * The question is the failure's message; without the numbered choices an
 * agent reading the human output could not act on it.
 *
 *   Options:
 *     1. <label>  (<detail>)
 *          <cli>
 */
function printClarification(c) {
    if (c.options.length === 0)
        return;
    console.error('');
    console.error(`  ${bold('Options:')}`);
    c.options.forEach((o, i) => {
        const detail = o.detail ? `  ${dim(`(${o.detail})`)}` : '';
        console.error(`    ${i + 1}. ${o.label}${detail}`);
        console.error(`         ${cyan(o.cli)}`);
    });
}
/**
 * Render the `nextSteps` block to stdout (success=true case).
 *
 *   Next steps:
 *     • <primary description>
 *         <cli>
 *     • <secondary description>          (dim)
 *         <cli>                          (dim)
 */
function printNextSteps(steps) {
    if (steps.length === 0)
        return;
    console.log('');
    console.log(bold('Next steps:'));
    for (const step of steps) {
        const isPrimary = (step.priority ?? 'primary') === 'primary';
        const desc = isPrimary ? step.description : dim(step.description);
        const cmd = isPrimary ? cyan(step.cli) : dim(step.cli);
        console.log(`  • ${desc}`);
        console.log(`      ${cmd}`);
    }
}
function resultRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value : undefined;
}
/** Only explicitly reported failure evidence; never infer an applied or durable outcome. */
function printErrorDetails(op) {
    if (op.success !== false)
        return;
    const details = resultRecord(op.errorDetails);
    if (!details)
        return;
    for (const key of ['applied', 'persisted']) {
        const value = details[key];
        if (typeof value === 'boolean' || value === 'unknown')
            console.error(`  ${key}: ${String(value)}`);
    }
    for (const key of ['reason', 'phase']) {
        if (typeof details[key] === 'string')
            console.error(`  ${key}: ${details[key]}`);
    }
}
/** Human-only view of server receipts. Never opens files or treats recovery evidence as completion. */
function printOutputEvidence(op) {
    const changes = resultRecord(op.changes);
    if (!changes)
        return;
    const nested = ['completed', 'failed', 'cancelled'].includes(String(changes.status))
        ? resultRecord(changes.result) : undefined;
    const result = nested ?? op;
    const evidence = nested ? resultRecord(nested.changes) : changes;
    if (nested && nested.success === false) {
        console.log(`Operation failed: ${typeof nested.error === 'string' ? nested.error : String(changes.status)}`);
    }
    if (!evidence)
        return;
    const uncertain = evidence.receiptsVerified === false || evidence.folderOwnershipVerified === false ||
        typeof evidence.recoveryFolder === 'string';
    if (uncertain) {
        if (typeof evidence.recoveryFolder === 'string')
            console.log(`Recovery folder: ${evidence.recoveryFolder}`);
        console.log('Completion receipts unverified; no outputs reported as completed.');
        if (evidence.folderOwnershipVerified === false)
            console.log('Recovery folder ownership is unverified.');
        return;
    }
    if ((result.success === true || evidence.partial === true) && Array.isArray(evidence.files)) {
        for (const value of evidence.files) {
            const file = resultRecord(value);
            if (typeof file?.path === 'string')
                console.log(`Reported completed output: ${file.path}`);
        }
    }
    const warnings = Array.isArray(evidence.warnings)
        ? evidence.warnings.filter((value) => typeof value === 'string') : [];
    for (const warning of warnings)
        console.log(`Warning: ${warning}`);
    // General warnings need not represent plugin notices. Preserve both, even if wording overlaps.
    if (Array.isArray(evidence.pluginNotices)) {
        for (const value of evidence.pluginNotices) {
            const notice = resultRecord(value);
            if (!notice)
                continue;
            const code = typeof notice.code === 'string' ? notice.code : 'unknown';
            const reason = typeof notice.reason === 'string' ? `: ${notice.reason}` : '';
            const wording = code === 'inputsRefused' ? 'plays without accepting routed input'
                : code === 'prepareNoticesUnknown' ? 'prepared-pass notices unavailable; input acceptance unverified'
                    : 'plugin advisory';
            console.log(`Notice (${code}${typeof notice.slotId === 'string' ? `, slot ${notice.slotId}` : ''}): ${wording}${reason}`);
        }
    }
}
function printToolResult(envelope, humanFormatter) {
    if (jsonMode) {
        console.log(JSON.stringify(envelope, null, 2));
        return;
    }
    if (!envelope.success) {
        console.error(`${red('Error:')} ${envelope.error || 'Unknown error'}`);
        return;
    }
    const op = envelope.data;
    if (!op) {
        console.log('OK');
        return;
    }
    if (!op.success) {
        // op.error is a short failure code (e.g., "apply_failed"); op.message is the
        // human-readable explanation (e.g., "Step '...' outputs has no key 'trackId'").
        // Print BOTH — agents (and humans) can't act on a code alone, and silently
        // dropping the message is the highest-friction failure mode this CLI has.
        const code = op.error;
        const detail = op.message;
        if (code && detail && code !== detail) {
            console.error(`${red('Error:')} ${code}`);
            console.error(`       ${detail}`);
        }
        else {
            console.error(`${red('Error:')} ${detail || code || 'Unknown error'}`);
        }
        printErrorDetails(op);
        printOutputEvidence(op);
        if (op.remediation) {
            printRemediation(op.remediation);
        }
        else if (op.suggestion) {
            // Legacy back-compat path — no `remediation` set.
            console.error(`${dim('Hint:')} ${op.suggestion}`);
        }
        if (op.clarification) {
            printClarification(op.clarification);
        }
        return;
    }
    if (humanFormatter) {
        humanFormatter(op);
    }
    else if (op.message) {
        console.log(op.message);
    }
    else {
        console.log('OK');
    }
    printOutputEvidence(op);
    // Hint on success — covers async-job suggestions ("call wait_for_job before
    // any tool that reads the generated tracks") and other follow-up advice.
    // Previously swallowed: agents couldn't see the wait-for-job instruction
    // returned by make_beat / compose_scene, then raced into render failures.
    if (op.suggestion) {
        console.log(`${dim('Hint:')} ${op.suggestion}`);
    }
    if (op.nextSteps && op.nextSteps.length > 0) {
        printNextSteps(op.nextSteps);
    }
}
function exitCodeFromToolResult(envelope) {
    if (!envelope.success)
        return exitCodeFromEnvelope(envelope);
    if (!envelope.data?.success)
        return 2;
    // The question was answered, and the answer is no: a script must not go on with this plan.
    const said = envelope.data;
    if (said.action === 'sas_validate_plan' && said.changes?.validation?.valid === false)
        return 1;
    return 0;
}
// Test seam — exposed for snapshot tests in __tests__/output.test.ts.
exports.__testing = {
    printRemediation,
    printClarification,
    printNextSteps,
    printPrerequisiteChain,
    setColorMode,
    ANSI,
};
//# sourceMappingURL=output.js.map