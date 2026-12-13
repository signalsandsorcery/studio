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
 * S-291 — a union-typed parameter (`type: ['number', 'null']` …) from the generated commands. It used to
 * fall through `coerceValue` as a string, so `sas arrangement scene-gain --gain-db -2` sent "-2" and the
 * tool refused it. Each member is now tried in its declared order: "null" → null, a numeric string →
 * number, digits → integer, true/false/1/0 → boolean, anything → string; no match → the raw string.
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
beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-cli-union-'));
    process.env.SAS_TEST_HOME = tmpHome;
    mockSent.length = 0;
    exitSpy = jest.spyOn(process, 'exit').mockImplementation(((code) => {
        throw new Error(`exit ${code ?? 0}`);
    }));
    (0, generated_commands_1.saveManifest)([
        {
            // The real tool's schema (sas-app arrangement-kick-tools.ts).
            name: 'arrangement_set_scene_gain',
            description: "Set one scene's level offset",
            inputSchema: {
                type: 'object',
                properties: {
                    scene: { type: 'string', description: 'Scene name or id' },
                    gainDb: { type: ['number', 'null'], description: 'Level offset in dB (−24 … +24); null clears it' },
                },
                required: ['scene', 'gainDb'],
            },
            cli: { command: 'arrangement scene-gain' },
        },
    ]);
});
afterEach(() => {
    exitSpy.mockRestore();
    delete process.env.SAS_TEST_HOME;
    fs.rmSync(tmpHome, { recursive: true, force: true });
});
async function sceneGain(...args) {
    const program = new commander_1.Command();
    program.name('sas').exitOverride();
    (0, generated_commands_1.registerGeneratedCommands)(program, () => ({}));
    try {
        await program.parseAsync(['node', 'sas', 'arrangement', 'scene-gain', ...args]);
    }
    catch (err) {
        if (!(err instanceof Error) || !/^exit 0$/.test(err.message))
            throw err;
    }
    return mockSent[0]?.params ?? {};
}
describe('sas arrangement scene-gain (gainDb: number | null)', () => {
    it('--gain-db -2 sends the number -2', async () => {
        expect(await sceneGain('--scene', 'Chorus', '--gain-db', '-2')).toEqual({ scene: 'Chorus', gainDb: -2 });
    });
    it('--gain-db -1.5 sends -1.5; --gain-db null sends null (clears it)', async () => {
        expect((await sceneGain('--scene', 'Chorus', '--gain-db', '-1.5')).gainDb).toBe(-1.5);
        mockSent.length = 0;
        expect((await sceneGain('--scene', 'Chorus', '--gain-db', 'null')).gainDb).toBeNull();
    });
});
describe('coerceValue: unions in their declared order', () => {
    it('number | null', () => {
        const s = { type: ['number', 'null'] };
        expect((0, generated_commands_1.coerceValue)('-2', s)).toBe(-2);
        expect((0, generated_commands_1.coerceValue)('0.1', s)).toBe(0.1);
        expect((0, generated_commands_1.coerceValue)('null', s)).toBeNull();
        expect((0, generated_commands_1.coerceValue)('loud', s)).toBe('loud'); // no member matches: left for the tool to refuse
        expect((0, generated_commands_1.coerceValue)('', s)).toBe('');
    });
    it('boolean | null and integer | null', () => {
        expect((0, generated_commands_1.coerceValue)('true', { type: ['boolean', 'null'] })).toBe(true);
        expect((0, generated_commands_1.coerceValue)('0', { type: ['boolean', 'null'] })).toBe(false);
        expect((0, generated_commands_1.coerceValue)('null', { type: ['boolean', 'null'] })).toBeNull();
        expect((0, generated_commands_1.coerceValue)('maybe', { type: ['boolean', 'null'] })).toBe('maybe');
        expect((0, generated_commands_1.coerceValue)('3', { type: ['integer', 'null'] })).toBe(3);
        expect((0, generated_commands_1.coerceValue)('3.5', { type: ['integer', 'null'] })).toBe('3.5'); // not an integer, not null
    });
    it('the declared order decides: string first keeps "null" a string; null first makes it null', () => {
        expect((0, generated_commands_1.coerceValue)('null', { type: ['string', 'null'] })).toBe('null');
        expect((0, generated_commands_1.coerceValue)('null', { type: ['null', 'string'] })).toBeNull();
    });
    it('single types are unchanged', () => {
        expect((0, generated_commands_1.coerceValue)('-2', { type: 'number' })).toBe(-2);
        expect((0, generated_commands_1.coerceValue)('yes', { type: 'boolean' })).toBe(false);
        expect((0, generated_commands_1.coerceValue)('7', { type: 'string' })).toBe('7');
    });
});
//# sourceMappingURL=generated-commands-union-s291.test.js.map