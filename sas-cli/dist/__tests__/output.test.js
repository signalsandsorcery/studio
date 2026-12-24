"use strict";
/**
 * Tier 1: CLI output rendering tests.
 *
 * Locks in the rendering contract for the rich response envelope. These
 * tests do NOT touch the network — they feed fixture envelopes through
 * `printToolResult` and capture stdout/stderr.
 */
Object.defineProperty(exports, "__esModule", { value: true });
const output_1 = require("../output");
// Capture console.log + console.error during a callback.
function captureIO(fn) {
    const out = [];
    const err = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...args) => out.push(args.map(String).join(' '));
    console.error = (...args) => err.push(args.map(String).join(' '));
    try {
        fn();
    }
    finally {
        console.log = origLog;
        console.error = origErr;
    }
    return { stdout: out.join('\n'), stderr: err.join('\n') };
}
beforeEach(() => {
    (0, output_1.setJsonMode)(false);
    (0, output_1.setColorMode)(false); // deterministic output for snapshot-style assertions
});
describe('printToolResult — success path', () => {
    it('prints the message and OK when no nextSteps', () => {
        const env = {
            success: true,
            data: { success: true, message: 'Created scene: Verse (4 bars)' },
        };
        const { stdout, stderr } = captureIO(() => (0, output_1.printToolResult)(env));
        expect(stdout).toContain('Created scene: Verse (4 bars)');
        expect(stdout).not.toContain('Next steps');
        expect(stderr).toBe('');
    });
    it('renders Next steps block with primary + secondary entries', () => {
        const steps = [
            {
                description: 'Compose tracks for this scene',
                cli: `sas run compose_scene --json '{"sceneId":"abc","description":"<style>"}'`,
                mcp: { tool: 'compose_scene', args: { sceneId: 'abc' } },
                priority: 'primary',
            },
            {
                description: 'Activate scene',
                cli: 'sas run scene_activate -p sceneId=abc',
                mcp: { tool: 'scene_activate', args: { sceneId: 'abc' } },
                priority: 'secondary',
            },
        ];
        const env = {
            success: true,
            data: { success: true, message: 'Created scene: Verse', nextSteps: steps },
        };
        const { stdout, stderr } = captureIO(() => (0, output_1.printToolResult)(env));
        expect(stdout).toContain('Created scene: Verse');
        expect(stdout).toContain('Next steps:');
        expect(stdout).toContain('• Compose tracks for this scene');
        expect(stdout).toContain('sas run compose_scene');
        expect(stdout).toContain('• Activate scene');
        expect(stdout).toContain('sas run scene_activate -p sceneId=abc');
        expect(stderr).toBe('');
    });
    it('runs the human formatter and still appends Next steps', () => {
        const env = {
            success: true,
            data: {
                success: true,
                message: 'OK',
                changes: { sceneId: 'abc' },
                nextSteps: [
                    { description: 'Step 1', cli: 'sas run x' },
                ],
            },
        };
        const { stdout } = captureIO(() => (0, output_1.printToolResult)(env, (op) => console.log('CUSTOM:', op.changes?.sceneId)));
        expect(stdout).toContain('CUSTOM: abc');
        expect(stdout).toContain('Next steps:');
        expect(stdout).toContain('Step 1');
        expect(stdout).toContain('sas run x');
    });
    it('omits Next steps block when nextSteps is empty []', () => {
        const env = {
            success: true,
            data: { success: true, message: 'OK', nextSteps: [] },
        };
        const { stdout } = captureIO(() => (0, output_1.printToolResult)(env));
        expect(stdout).not.toContain('Next steps');
    });
});
describe('printToolResult — error path', () => {
    it('renders the structured remediation block when present', () => {
        const remediation = {
            reason: 'No project is bound to the assistant.',
            fix: 'Create or open a project first.',
            cli: 'sas run create_project -p name="My Set"',
            mcp: { tool: 'create_project', args: { name: 'My Set' } },
            category: 'no_project_bound',
        };
        const env = {
            success: true,
            data: {
                success: false,
                message: 'Cannot scene create: no project is currently bound',
                error: 'No project bound',
                remediation,
            },
        };
        const { stdout, stderr } = captureIO(() => (0, output_1.printToolResult)(env));
        expect(stdout).toBe('');
        expect(stderr).toContain('Error: No project bound');
        expect(stderr).toContain('Reason:');
        expect(stderr).toContain('No project is bound to the assistant.');
        expect(stderr).toContain('Fix:');
        expect(stderr).toContain('Create or open a project first.');
        expect(stderr).toContain('Try:');
        expect(stderr).toContain('sas run create_project');
    });
    it('appends the prerequisite chain block when present', () => {
        const remediation = {
            reason: 'No project is bound to the assistant.',
            fix: 'Create or open a project first.',
            cli: 'sas run create_project -p name="My Set"',
            category: 'no_project_bound',
            goal: 'generate a bassline',
            prerequisiteChain: [
                {
                    id: 'project_bound',
                    status: 'missing',
                    description: 'A bound project',
                    observed: 'no project bound',
                    cli: 'sas run create_project -p name="My Set"',
                    mcp: { tool: 'create_project', args: { name: 'My Set' } },
                },
                {
                    id: 'scene_active',
                    status: 'missing',
                    description: 'An active scene',
                    cli: 'sas scene create "Verse"',
                    mcp: { tool: 'scene_create', args: { name: 'Verse' } },
                },
                {
                    id: 'track_exists',
                    status: 'missing',
                    description: 'A track in the active scene',
                    cli: 'sas run dsl_track_create -p name=Bass -p role=bass',
                    mcp: { tool: 'dsl_track_create', args: { name: 'Bass', role: 'bass' } },
                },
            ],
        };
        const env = {
            success: true,
            data: {
                success: false,
                message: 'cannot generate midi',
                error: 'No project bound',
                remediation,
            },
        };
        const { stderr } = captureIO(() => (0, output_1.printToolResult)(env));
        expect(stderr).toContain('To "generate a bassline" you need (in order):');
        // All three steps appear, in head→leaf order.
        const projIdx = stderr.indexOf('A bound project');
        const sceneIdx = stderr.indexOf('An active scene');
        const trackIdx = stderr.indexOf('A track in the active scene');
        expect(projIdx).toBeGreaterThan(0);
        expect(sceneIdx).toBeGreaterThan(projIdx);
        expect(trackIdx).toBeGreaterThan(sceneIdx);
        // Next-step pointer surfaces the first non-satisfied entry.
        expect(stderr).toContain('Next step:');
        expect(stderr).toMatch(/Next step:.*sas run create_project/);
        // Self-bootstrapping `sas plan` discovery footer.
        expect(stderr).toContain('sas plan "generate a bassline"');
    });
    it('marks already-satisfied steps with the satisfied badge', () => {
        const remediation = {
            reason: 'Track resolution failed.',
            fix: 'Pick a known track.',
            category: 'track_not_found',
            goal: 'generate a bassline',
            prerequisiteChain: [
                {
                    id: 'project_bound',
                    status: 'satisfied',
                    description: 'A bound project',
                    observed: 'My Set',
                    cli: '# already done — bound to "My Set"',
                    mcp: { tool: 'project_get_status', args: {} },
                },
                {
                    id: 'track_exists',
                    status: 'missing',
                    description: 'A track named Bass',
                    cli: 'sas run dsl_track_create -p name=Bass -p role=bass',
                    mcp: { tool: 'dsl_track_create', args: { name: 'Bass', role: 'bass' } },
                },
            ],
        };
        const env = {
            success: true,
            data: { success: false, error: 'Track not found', remediation },
        };
        const { stderr } = captureIO(() => (0, output_1.printToolResult)(env));
        expect(stderr).toMatch(/✓\s*1\.\s*A bound project/);
        expect(stderr).toMatch(/✗\s*2\.\s*A track named Bass/);
        // Next step skips the satisfied step.
        expect(stderr).toMatch(/Next step:.*sas run dsl_track_create/);
    });
    it('falls back to legacy Hint line when only suggestion is set', () => {
        const env = {
            success: true,
            data: {
                success: false,
                message: 'Boom',
                error: 'something went wrong',
                suggestion: 'turn it off and on again',
            },
        };
        const { stderr } = captureIO(() => (0, output_1.printToolResult)(env));
        expect(stderr).toContain('Error: something went wrong');
        expect(stderr).toContain('Hint: turn it off and on again');
        expect(stderr).not.toContain('Reason:');
        expect(stderr).not.toContain('Fix:');
    });
    it('emits no Hint or Remediation block when neither is set', () => {
        const env = {
            success: true,
            data: { success: false, message: 'Plain failure', error: 'no detail' },
        };
        const { stderr } = captureIO(() => (0, output_1.printToolResult)(env));
        expect(stderr).toContain('Error: no detail');
        expect(stderr).not.toContain('Hint:');
        expect(stderr).not.toContain('Reason:');
    });
    it('renders an outer-envelope HTTP error', () => {
        const env = {
            success: false,
            error: 'Connection refused — is the Signals & Sorcery Studio app running?',
        };
        const { stderr } = captureIO(() => (0, output_1.printToolResult)(env));
        expect(stderr).toContain('Error: Connection refused');
    });
});
describe('printToolResult — JSON mode', () => {
    it('prints the full envelope verbatim, not the rendered blocks', () => {
        (0, output_1.setJsonMode)(true);
        const env = {
            success: true,
            data: {
                success: true,
                message: 'OK',
                nextSteps: [
                    { description: 'Do X', cli: 'sas run x', mcp: { tool: 'x', args: { a: 1 } } },
                ],
            },
        };
        const { stdout, stderr } = captureIO(() => (0, output_1.printToolResult)(env));
        expect(stderr).toBe('');
        const parsed = JSON.parse(stdout);
        expect(parsed.data.nextSteps[0].mcp.tool).toBe('x');
        expect(parsed.data.nextSteps[0].mcp.args.a).toBe(1);
        // No human-only wrappers leaked into JSON mode.
        expect(stdout).not.toContain('Next steps:');
        expect(stdout).not.toContain('• ');
    });
    it('preserves remediation in JSON mode', () => {
        (0, output_1.setJsonMode)(true);
        const env = {
            success: true,
            data: {
                success: false,
                error: 'No project bound',
                remediation: {
                    reason: 'r', fix: 'f', category: 'no_project_bound',
                    cli: 'sas run create_project',
                },
            },
        };
        const { stdout } = captureIO(() => (0, output_1.printToolResult)(env));
        const parsed = JSON.parse(stdout);
        expect(parsed.data.remediation.category).toBe('no_project_bound');
    });
});
describe('color mode', () => {
    it('emits ANSI escapes when color is enabled', () => {
        (0, output_1.setColorMode)(true);
        const env = {
            success: true,
            data: {
                success: true,
                message: 'OK',
                nextSteps: [{ description: 'Do X', cli: 'sas run x' }],
            },
        };
        const { stdout } = captureIO(() => (0, output_1.printToolResult)(env));
        // ANSI escapes should be present somewhere in the rendered next-steps block.
        expect(stdout).toMatch(/\x1b\[/);
    });
    it('emits NO ANSI escapes when color is disabled', () => {
        (0, output_1.setColorMode)(false);
        const env = {
            success: true,
            data: {
                success: true,
                message: 'OK',
                nextSteps: [{ description: 'Do X', cli: 'sas run x' }],
            },
        };
        const { stdout } = captureIO(() => (0, output_1.printToolResult)(env));
        expect(stdout).not.toMatch(/\x1b\[/);
    });
});
describe('exitCodeFromToolResult', () => {
    it.each([[false, 1], [true, 0]])('a plan that was looked at and is valid: %s ends with %i', (valid, code) => {
        const data = { success: true, action: 'sas_validate_plan', changes: { validation: { valid } } };
        expect((0, output_1.exitCodeFromToolResult)({ success: true, data })).toBe(code);
    });
    it('returns 0 on a successful tool call', () => {
        const env = {
            success: true,
            data: { success: true, message: 'OK' },
        };
        expect((0, output_1.exitCodeFromToolResult)(env)).toBe(0);
    });
    it('returns 2 when the tool itself failed', () => {
        const env = {
            success: true,
            data: { success: false, error: 'oops' },
        };
        expect((0, output_1.exitCodeFromToolResult)(env)).toBe(2);
    });
    it('returns 3 on connection-refused HTTP error', () => {
        const env = {
            success: false,
            error: 'Connection refused — is the Signals & Sorcery Studio app running?',
        };
        expect((0, output_1.exitCodeFromToolResult)(env)).toBe(3);
    });
    it('returns 4 on timeout HTTP error', () => {
        const env = {
            success: false,
            error: 'Request timed out',
        };
        expect((0, output_1.exitCodeFromToolResult)(env)).toBe(4);
    });
});
describe('printToolResult — clarification', () => {
    // An ambiguous selector ("Ver" → Verse / Verse 2) fails with a question and
    // choices. Without the numbered choices the human output says only "Pick one
    // of the offered options", which an agent cannot act on.
    const env = (options) => ({
        success: true,
        data: {
            success: false,
            message: 'Which scene did you mean by "Ver"?',
            error: 'Clarification required',
            remediation: {
                reason: "'Ver' matches 2 scenes.",
                fix: 'Pick one of the offered options.',
                category: 'clarification_needed',
            },
            clarification: {
                question: 'Which scene did you mean by "Ver"?',
                options: options.map((o) => ({ ...o, mcp: { tool: 'export_audio', args: {} } })),
            },
        },
    });
    it('lists the choices, numbered, each with the command that picks it', () => {
        const { stdout, stderr } = captureIO(() => (0, output_1.printToolResult)(env([
            { label: 'Verse', detail: 'A minor, 8 bars', cli: 'sas run export_audio -p sceneName=db-verse' },
            { label: 'Verse 2', cli: 'sas run export_audio -p sceneName=db-verse-2' },
        ])));
        expect(stdout).toBe('');
        expect(stderr).toContain('Which scene did you mean by "Ver"?');
        expect(stderr).toContain('Options:');
        expect(stderr).toContain('1. Verse  (A minor, 8 bars)');
        expect(stderr).toContain('sas run export_audio -p sceneName=db-verse');
        expect(stderr).toContain('2. Verse 2');
        expect(stderr).toContain('sas run export_audio -p sceneName=db-verse-2');
    });
    it('prints no Options block when there are no choices', () => {
        const { stderr } = captureIO(() => (0, output_1.printToolResult)(env([])));
        expect(stderr).not.toContain('Options:');
    });
});
describe('export evidence in human output', () => {
    const partial = { success: false, error: 'render cancelled', changes: {
            partial: true, files: [{ path: '/scratch/mix.wav' }], warnings: ['Plugin plays without routed input.'],
        } };
    const wrap = (result) => ({ success: true, data: {
            success: true, message: 'Job failed', changes: { status: 'failed', result },
        } });
    it.each(['failed', 'cancelled'])('shows nested %s export evidence without changing observation success', status => {
        const env = wrap({ ...partial, error: `render ${status}` });
        const text = captureIO(() => (0, output_1.printToolResult)(env)).stdout;
        expect(text).toContain(`Operation failed: render ${status}`);
        expect(text).toContain('/scratch/mix.wav');
        expect(text).toContain('Plugin plays without routed input.');
        expect((0, output_1.exitCodeFromToolResult)(env)).toBe(0);
    });
    it('shows direct failed-operation evidence and retains failure exit code', () => {
        const env = { success: true, data: partial };
        expect(captureIO(() => (0, output_1.printToolResult)(env)).stdout).toContain('/scratch/mix.wav');
        expect((0, output_1.exitCodeFromToolResult)(env)).toBe(2);
    });
    it.each([true, false])('uncertain receipts override contradictory files (folder ownership %s)', folderOwnershipVerified => {
        const env = wrap({ ...partial, changes: { ...partial.changes, recoveryFolder: '/scratch/recovery', receiptsVerified: false, folderOwnershipVerified } });
        const text = captureIO(() => (0, output_1.printToolResult)(env)).stdout;
        expect(text).toContain('Recovery folder: /scratch/recovery');
        expect(text).toContain('no outputs reported as completed');
        expect(text).not.toContain('/scratch/mix.wav');
        expect(text).not.toContain('Plugin plays');
        expect(text.includes('ownership is unverified')).toBe(!folderOwnershipVerified);
    });
    it('folder identity uncertainty alone also suppresses file claims', () => {
        const env = wrap({ ...partial, changes: { ...partial.changes, folderOwnershipVerified: false } });
        expect(captureIO(() => (0, output_1.printToolResult)(env)).stdout).not.toContain('/scratch/mix.wav');
    });
    it.each(['inputsRefused', 'prepareNoticesUnknown', 'futureCode'])('renders successful %s advisory without invented load failure', code => {
        const env = { success: true, data: { success: true, changes: { pluginNotices: [{ code, slotId: 'slot1', reason: 'host reason' }] } } };
        const text = captureIO(() => (0, output_1.printToolResult)(env)).stdout;
        expect(text).toContain(code);
        expect(text).toContain('slot1');
        expect(text).toContain('host reason');
        expect(text).not.toMatch(/failed.load|silent|bypass/i);
        if (code === 'inputsRefused')
            expect(text).toContain('plays without accepting routed input');
        if (code === 'prepareNoticesUnknown')
            expect(text).toContain('input acceptance unverified');
    });
    it('ignores malformed evidence and does not recurse into arbitrary nested objects', () => {
        const env = { success: true, data: { success: true, changes: { files: [null, 42], warnings: [null], pluginNotices: [null], result: partial } } };
        expect(captureIO(() => (0, output_1.printToolResult)(env)).stdout).toBe('OK');
    });
    it('keeps JSON payload byte-for-byte equivalent to the existing serialization', () => {
        const env = wrap({ ...partial, changes: { recoveryFolder: '/scratch/recovery', receiptsVerified: false } });
        (0, output_1.setJsonMode)(true);
        const output = captureIO(() => (0, output_1.printToolResult)(env));
        expect(output.stdout).toBe(JSON.stringify(env, null, 2));
        expect(output.stderr).toBe('');
    });
});
test('general warnings never suppress distinct authoritative plugin notices', () => {
    const env = { success: true, data: { success: true,
            changes: { status: 'failed', result: { success: false, error: 'render failed', changes: {
                        partial: true, files: [{ path: '/scratch/mix.wav' }], warnings: ['render truncated'],
                        pluginNotices: [{ code: 'inputsRefused', slotId: 'slot1', reason: 'routed input refused' }],
                    } } },
        } };
    const text = captureIO(() => (0, output_1.printToolResult)(env)).stdout;
    expect(text).toContain('Warning: render truncated');
    expect(text).toContain('inputsRefused');
    expect(text).toContain('plays without accepting routed input');
    expect(text).toContain('routed input refused');
    expect(text).toContain('/scratch/mix.wav');
    expect((0, output_1.exitCodeFromToolResult)(env)).toBe(0);
    (0, output_1.setJsonMode)(true);
    expect(captureIO(() => (0, output_1.printToolResult)(env)).stdout).toBe(JSON.stringify(env, null, 2));
});
describe('latency failure evidence', () => {
    it.each([
        [false, false], [false, 'unknown'], [true, true], ['unknown', 'unknown'],
    ])('preserves applied=%s persisted=%s without implying success', (applied, persisted) => {
        const env = { success: true, data: {
                success: false, error: 'LATENCY_FAILURE', message: 'Reconcile the original request.',
                errorDetails: { applied, persisted, reason: 'directory sync refused', phase: 'DirectorySync' },
            } };
        const output = captureIO(() => (0, output_1.printToolResult)(env));
        expect(output.stderr).toContain(`applied: ${String(applied)}`);
        expect(output.stderr).toContain(`persisted: ${String(persisted)}`);
        expect(output.stderr).toContain('reason: directory sync refused');
        expect(output.stderr).toContain('phase: DirectorySync');
        expect(output.stdout).toBe('');
        expect((0, output_1.exitCodeFromToolResult)(env)).toBe(2);
        expect(env.data?.changes).toBeUndefined();
        (0, output_1.setJsonMode)(true);
        const json = captureIO(() => (0, output_1.printToolResult)(env));
        expect(json.stdout).toBe(JSON.stringify(env, null, 2));
        expect(json.stderr).toBe('');
    });
    it('does not render failure details on a successful operation', () => {
        const env = { success: true, data: { success: true, message: 'Done', errorDetails: { applied: false, persisted: 'unknown', reason: 'stale', phase: 'stale' } } };
        expect(captureIO(() => (0, output_1.printToolResult)(env))).toEqual({ stdout: 'Done', stderr: '' });
        expect((0, output_1.exitCodeFromToolResult)(env)).toBe(0);
    });
    it.each([null, [], 'unknown', { applied: 0, persisted: 'false', reason: {}, phase: 42 }])('ignores malformed evidence without coercing outcomes: %p', details => {
        const env = { success: true, data: { success: false, error: 'failed', errorDetails: details } };
        expect(captureIO(() => (0, output_1.printToolResult)(env))).toEqual({ stdout: '', stderr: 'Error: failed' });
    });
    it('keeps older failures with no evidence unchanged', () => {
        expect(captureIO(() => (0, output_1.printToolResult)({ success: true, data: { success: false, error: 'old failure' } })))
            .toEqual({ stdout: '', stderr: 'Error: old failure' });
    });
});
//# sourceMappingURL=output.test.js.map