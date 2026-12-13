"use strict";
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
/**
 * S-135: what a generated `sas <group> <verb>` actually SENDS. The generated
 * commands could not pass objects / arrays (`sas arrangement copy --region …`,
 * `layer --gain-envelope …`) or boolean false, and ignored --idempotency-key.
 * Real Commander parsing of real argv; only the HTTP client, the printer and
 * process.exit are faked.
 */
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const os = __importStar(require("os"));
const commander_1 = require("commander");
jest.mock('os', () => {
    const actual = jest.requireActual('os');
    return { ...actual, homedir: () => process.env.SAS_TEST_HOME || actual.homedir() };
});
const mockSent = [];
jest.mock('../client', () => ({
    SASClient: class {
        async execute(name, params) {
            mockSent.push({ name, params });
            return { success: true, data: { success: true } };
        }
    },
}));
jest.mock('../output', () => ({ printToolResult: () => undefined, exitCodeFromToolResult: () => 0 }));
const generated_commands_1 = require("../generated-commands");
let tmpHome;
let exitSpy;
let errSpy;
beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-cli-params-'));
    process.env.SAS_TEST_HOME = tmpHome;
    mockSent.length = 0;
    exitSpy = jest.spyOn(process, 'exit').mockImplementation(((code) => {
        throw new Error(`exit ${code ?? 0}`);
    }));
    errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    (0, generated_commands_1.saveManifest)([
        {
            name: 'arrangement_set_layer',
            description: 'Change one layer',
            inputSchema: {
                type: 'object',
                properties: {
                    index: { type: 'number' },
                    gainEnvelope: { type: 'array', items: { type: 'object' } },
                    tracks: { type: 'array', items: { type: 'string' } },
                    region: { type: 'object' },
                    linked: { type: 'boolean' },
                },
                required: [],
            },
            cli: { command: 'arrangement layer' },
        },
    ]);
});
afterEach(() => {
    exitSpy.mockRestore();
    errSpy.mockRestore();
    delete process.env.SAS_TEST_HOME;
    fs.rmSync(tmpHome, { recursive: true, force: true });
});
async function run(...args) {
    const program = new commander_1.Command();
    program.name('sas').exitOverride();
    (0, generated_commands_1.registerGeneratedCommands)(program, () => ({}));
    try {
        await program.parseAsync(['node', 'sas', 'arrangement', 'layer', ...args]);
    }
    catch (err) {
        if (!(err instanceof Error) || !/^exit 0$/.test(err.message))
            throw err;
    }
    return mockSent[0]?.params ?? {};
}
describe('generated commands send objects, arrays and false (S-135)', () => {
    it('an array of objects as JSON; an object as JSON', async () => {
        const params = await run('--gain-envelope', '[{"beat":0,"db":0},{"beat":16,"db":-12}]', '--region', '{"instance":"Verse (1)","fromBar":1}');
        expect(params.gainEnvelope).toEqual([{ beat: 0, db: 0 }, { beat: 16, db: -12 }]);
        expect(params.region).toEqual({ instance: 'Verse (1)', fromBar: 1 });
    });
    it('an array of strings as a comma list too', async () => {
        expect((await run('--tracks', 'kick,bass')).tracks).toEqual(['kick', 'bass']);
    });
    it('booleans: --flag → true, --flag false → false, --no-flag → false, absent → not sent', async () => {
        expect((await run('--linked')).linked).toBe(true);
        mockSent.length = 0;
        expect((await run('--linked', 'false')).linked).toBe(false);
        mockSent.length = 0;
        expect((await run('--no-linked')).linked).toBe(false);
        mockSent.length = 0;
        expect('linked' in (await run('--index', '1'))).toBe(false);
    });
    it('--idempotency-key is sent as idempotencyKey', async () => {
        expect((await run('--index', '1', '--idempotency-key', 'retry-1')).idempotencyKey).toBe('retry-1');
    });
    it('bad JSON is refused (exit 2, a message), never sent as a string', async () => {
        await expect(run('--region', '{"instance":')).rejects.toThrow('exit 2');
        expect(mockSent).toEqual([]);
        expect(errSpy.mock.calls.flat().join(' ')).toContain('--region is not valid JSON');
    });
});
describe('parseStructuredFlag', () => {
    it('an object flag given a list (or the reverse) is refused with the shape to use', () => {
        expect((0, generated_commands_1.parseStructuredFlag)('[1]', { type: 'object' }, 'region')).toEqual({ ok: false, message: '--region takes a JSON object ({…})' });
        expect((0, generated_commands_1.parseStructuredFlag)('{"a":1}', { type: 'array' }, 'tracks')).toEqual({ ok: false, message: '--tracks takes a JSON list ([…])' });
    });
});
describe('renamed commands keep their old verb as a hidden alias (S-135)', () => {
    beforeEach(() => {
        (0, generated_commands_1.saveManifest)([
            {
                name: 'arrangement_duplicate_instance',
                description: 'Copy an instance',
                inputSchema: { type: 'object', properties: { index: { type: 'number' } }, required: [] },
                cli: { command: 'arrangement duplicate-section', deprecatedCommands: ['arrangement duplicate'] },
            },
            {
                name: 'arrangement_delete_region',
                description: 'Silence bars',
                inputSchema: { type: 'object', properties: { track: { type: 'string' } }, required: [] },
                // An old name that a LIVE command now owns stays the live command.
                cli: { command: 'arrangement silence', deprecatedCommands: ['arrangement duplicate-section'] },
            },
        ]);
    });
    async function runVerb(...args) {
        const program = new commander_1.Command();
        program.name('sas').exitOverride();
        (0, generated_commands_1.registerGeneratedCommands)(program, () => ({}));
        try {
            await program.parseAsync(['node', 'sas', 'arrangement', ...args]);
        }
        catch (err) {
            if (!(err instanceof Error) || !/^exit 0$/.test(err.message))
                throw err;
        }
    }
    it('the old verb still runs the same tool, after a one-line "now …" note', async () => {
        await runVerb('duplicate', '--index', '1');
        expect(mockSent).toEqual([{ name: 'arrangement_duplicate_instance', params: { index: 1 } }]);
        expect(errSpy.mock.calls.flat().join(' ')).toContain('is now `sas arrangement duplicate-section`');
    });
    it('the new verb runs it with no note', async () => {
        await runVerb('duplicate-section', '--index', '2');
        expect(mockSent).toEqual([{ name: 'arrangement_duplicate_instance', params: { index: 2 } }]);
        expect(errSpy).not.toHaveBeenCalled();
    });
    it('the old verb is hidden from help; a live verb is never shadowed by someone\'s old name', () => {
        const program = new commander_1.Command();
        program.name('sas');
        (0, generated_commands_1.registerGeneratedCommands)(program, () => ({}));
        const group = program.commands.find((c) => c.name() === 'arrangement');
        const help = group?.helpInformation() ?? '';
        expect(help).toContain('duplicate-section');
        expect(help).not.toMatch(/\bduplicate\b(?!-)/);
        const owners = group?.commands.filter((c) => c.name() === 'duplicate-section') ?? [];
        expect(owners).toHaveLength(1);
    });
});
//# sourceMappingURL=generated-commands-params.test.js.map