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
 * S-390: the visible command layer's tools carry three- and four-word `cli.command`s (`ui scene select`,
 * `ui track fader set`); the generator nests them under their group, so `sas ui scene select --scene-id S
 * --performance narrated` reaches `/execute` as `ui_scene_select { sceneId, performance }`. Two-word commands are
 * unchanged, and a word a two-word verb already owns is never shadowed.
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
const PERFORMANCE = { type: 'string', enum: ['instant', 'narrated'] };
let tmpHome;
let exitSpy;
beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-cli-nested-'));
    process.env.SAS_TEST_HOME = tmpHome;
    mockSent.length = 0;
    exitSpy = jest.spyOn(process, 'exit').mockImplementation(((code) => {
        throw new Error(`exit ${code ?? 0}`);
    }));
    (0, generated_commands_1.saveManifest)([
        {
            name: 'ui_scene_select',
            description: 'Select scene',
            inputSchema: { type: 'object', properties: { sceneId: { type: 'string' }, performance: PERFORMANCE }, required: ['sceneId'] },
            cli: { command: 'ui scene select' },
        },
        {
            name: 'ui_track_fader_set',
            description: 'Set fader',
            inputSchema: { type: 'object', properties: { trackId: { type: 'string' }, value: { type: 'number' }, performance: PERFORMANCE }, required: ['trackId', 'value'] },
            cli: { command: 'ui track fader set' },
        },
        {
            name: 'ui_track_mute',
            description: 'Mute',
            inputSchema: { type: 'object', properties: { trackId: { type: 'string' }, muted: { type: 'boolean' } }, required: ['trackId'] },
            cli: { command: 'ui track mute' },
        },
        {
            name: 'ui_view_state',
            description: 'View state',
            inputSchema: { type: 'object', properties: {} },
            cli: { command: 'ui view-state' },
        },
        {
            name: 'ui_find_deep',
            description: 'Would nest under the two-word verb "find"',
            inputSchema: { type: 'object', properties: {} },
            cli: { command: 'ui find deep' },
        },
        {
            name: 'ui_find',
            description: 'Find',
            inputSchema: { type: 'object', properties: { testId: { type: 'string' } } },
            cli: { command: 'ui find' },
        },
    ]);
});
afterEach(() => {
    exitSpy.mockRestore();
    delete process.env.SAS_TEST_HOME;
    fs.rmSync(tmpHome, { recursive: true, force: true });
});
async function run(argv) {
    const program = new commander_1.Command();
    program.name('sas').exitOverride();
    (0, generated_commands_1.registerGeneratedCommands)(program, () => ({}));
    try {
        await program.parseAsync(['node', 'sas', ...argv]);
    }
    catch (err) {
        if (!(err instanceof Error) || !/^exit 0$/.test(err.message))
            throw err;
    }
    return mockSent[0];
}
describe('nested generated commands (S-390)', () => {
    it('inferGrouping splits group / path / verb', () => {
        expect((0, generated_commands_1.inferGrouping)({ name: 'ui_scene_select', description: '', cli: { command: 'ui scene select' } })).toEqual({ group: 'ui', path: ['scene'], verb: 'select' });
        expect((0, generated_commands_1.inferGrouping)({ name: 'x', description: '', cli: { command: 'ui track fader set' } })).toEqual({ group: 'ui', path: ['track', 'fader'], verb: 'set' });
        expect((0, generated_commands_1.inferGrouping)({ name: 'x', description: '', cli: { command: 'scene create' } })).toEqual({ group: 'scene', verb: 'create' });
    });
    it('sas ui scene select --scene-id S --performance narrated → ui_scene_select', async () => {
        expect(await run(['ui', 'scene', 'select', '--scene-id', 'scene-1', '--performance', 'narrated'])).toEqual({
            name: 'ui_scene_select',
            params: { sceneId: 'scene-1', performance: 'narrated' },
        });
    });
    it('four words, and a sibling under the same subgroup', async () => {
        expect(await run(['ui', 'track', 'fader', 'set', '--track-id', 't1', '--value', '0.4'])).toEqual({
            name: 'ui_track_fader_set',
            params: { trackId: 't1', value: 0.4 },
        });
        mockSent.length = 0;
        expect((await run(['ui', 'track', 'mute', '--track-id', 't1']))?.name).toBe('ui_track_mute');
    });
    it('two-word verbs in the same group still work, and are never shadowed by a nested path', async () => {
        expect((await run(['ui', 'view-state']))?.name).toBe('ui_view_state');
        const program = new commander_1.Command();
        (0, generated_commands_1.registerGeneratedCommands)(program, () => ({}));
        const ui = program.commands.find((c) => c.name() === 'ui');
        const find = ui.commands.find((c) => c.name() === 'find');
        expect(find.commands).toHaveLength(0); // `ui find deep` did not turn `ui find` into a group
        expect(ui.commands.filter((c) => c.name() === 'find')).toHaveLength(1);
    });
});
//# sourceMappingURL=generated-commands-nested-s390.test.js.map