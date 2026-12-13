"use strict";
/**
 * Unit tests for `renderHelp` — the agent-facing rendering for
 * `sas help <action>`. Verifies the OUTPUTS section appears between
 * INPUTS and PREREQUISITES and that the header is the agreed wording
 * (downstream as ${steps.<this-step-id>.outputs.<key>}).
 *
 * No server needed; renderHelp is a pure pretty-printer over an
 * ActionInfo fixture.
 */
Object.defineProperty(exports, "__esModule", { value: true });
const actions_1 = require("../commands/actions");
function captureStdout(fn) {
    const orig = console.log;
    const lines = [];
    console.log = (...args) => {
        lines.push(args.map((a) => String(a)).join(' '));
    };
    try {
        fn();
    }
    finally {
        console.log = orig;
    }
    return lines.join('\n');
}
describe('renderHelp — OUTPUTS section', () => {
    const baseAction = {
        name: 'scene_create',
        description: 'Create a new, empty scene.',
        inputSchema: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'Scene name' },
                barLength: { type: 'number' },
            },
            required: ['name'],
        },
        prerequisites: ['project_bound'],
        outputs: {
            type: 'object',
            properties: {
                sceneId: { type: 'string', description: 'Engine scene id' },
                dbSceneId: { type: 'string', description: 'DB UUID' },
                name: { type: 'string', description: 'Display name' },
                barLength: { type: 'number', description: 'Loop length in bars' },
                created: { type: 'boolean', description: 'true on creation' },
            },
            required: ['sceneId', 'dbSceneId', 'name', 'barLength', 'created'],
        },
    };
    it('renders an OUTPUTS section between INPUTS and PREREQUISITES', () => {
        const out = captureStdout(() => (0, actions_1.renderHelp)(baseAction));
        const inputsIdx = out.indexOf('\nINPUTS\n');
        const outputsIdx = out.indexOf('OUTPUTS');
        const prereqIdx = out.indexOf('PREREQUISITES');
        expect(inputsIdx).toBeGreaterThanOrEqual(0);
        expect(outputsIdx).toBeGreaterThan(inputsIdx);
        expect(prereqIdx).toBeGreaterThan(outputsIdx);
    });
    it('uses the agreed downstream-reference header so agents know where to use these', () => {
        const out = captureStdout(() => (0, actions_1.renderHelp)(baseAction));
        expect(out).toContain('OUTPUTS (downstream as ${steps.<this-step-id>.outputs.<key>})');
    });
    it('lists every output key with its type and required-ness annotation', () => {
        const out = captureStdout(() => (0, actions_1.renderHelp)(baseAction));
        expect(out).toMatch(/sceneId\s*:\s*string\s*\(always\)/);
        expect(out).toMatch(/dbSceneId\s*:\s*string\s*\(always\)/);
        expect(out).toMatch(/barLength\s*:\s*number\s*\(always\)/);
        // Description on the next line
        expect(out).toContain('Engine scene id');
        expect(out).toContain('DB UUID');
    });
    it("marks non-required outputs as '(sometimes)'", () => {
        const partial = {
            ...baseAction,
            outputs: {
                type: 'object',
                properties: {
                    alwaysHere: { type: 'string' },
                    maybeHere: { type: 'string' },
                },
                required: ['alwaysHere'],
            },
        };
        const out = captureStdout(() => (0, actions_1.renderHelp)(partial));
        expect(out).toMatch(/alwaysHere\s*:\s*string\s*\(always\)/);
        expect(out).toMatch(/maybeHere\s*:\s*string\s*\(sometimes\)/);
    });
    it('omits the OUTPUTS section entirely when no outputs are declared', () => {
        const noOutputs = {
            ...baseAction,
            outputs: undefined,
        };
        const out = captureStdout(() => (0, actions_1.renderHelp)(noOutputs));
        expect(out).not.toContain('OUTPUTS');
    });
});
//# sourceMappingURL=render-help.test.js.map