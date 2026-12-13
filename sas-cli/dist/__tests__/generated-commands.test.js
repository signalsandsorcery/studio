"use strict";
/**
 * Tier 2: generated-commands unit tests.
 *
 * Pure-function coverage of:
 *   - inferGrouping per known prefix family
 *   - manifest persistence (load/save round-trip)
 *   - explicit cli.command override behavior
 *   - registerGeneratedCommands integration with a Commander program
 *
 * Manifest file location is the user's `~/.sas/actions-manifest.json`. To
 * keep these tests hermetic we redirect $HOME to a per-test temp dir.
 */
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
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const os = __importStar(require("os"));
const commander_1 = require("commander");
// Mock os.homedir() to point at a per-test temp directory. Without this,
// jest workers don't observe `process.env.HOME` mutations consistently and
// the tests would clobber the developer's real ~/.sas/actions-manifest.json.
jest.mock('os', () => {
    const actual = jest.requireActual('os');
    return { ...actual, homedir: () => process.env.SAS_TEST_HOME || actual.homedir() };
});
const generated_commands_1 = require("../generated-commands");
let tmpHome;
beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-cli-test-'));
    process.env.SAS_TEST_HOME = tmpHome;
});
afterEach(() => {
    delete process.env.SAS_TEST_HOME;
    fs.rmSync(tmpHome, { recursive: true, force: true });
});
describe('inferGrouping', () => {
    it('respects an explicit cli.command override', () => {
        const a = {
            name: 'whatever_unrelated',
            description: '',
            cli: { command: 'foo bar' },
        };
        expect((0, generated_commands_1.inferGrouping)(a)).toEqual({ group: 'foo', verb: 'bar' });
    });
    it('groups scene_*', () => {
        expect((0, generated_commands_1.inferGrouping)({ name: 'scene_create', description: '' })).toEqual({
            group: 'scene',
            verb: 'create',
        });
        expect((0, generated_commands_1.inferGrouping)({ name: 'scene_get_all', description: '' })).toEqual({
            group: 'scene',
            verb: 'get_all',
        });
    });
    it('groups dsl_track_* under track', () => {
        expect((0, generated_commands_1.inferGrouping)({ name: 'dsl_track_create', description: '' })).toEqual({
            group: 'track',
            verb: 'create',
        });
        expect((0, generated_commands_1.inferGrouping)({ name: 'dsl_list_tracks', description: '' })).toEqual({
            group: 'track',
            verb: 'list',
        });
    });
    it('groups transport tools', () => {
        expect((0, generated_commands_1.inferGrouping)({ name: 'dsl_play', description: '' })).toEqual({
            group: 'transport',
            verb: 'play',
        });
        expect((0, generated_commands_1.inferGrouping)({ name: 'dsl_stop', description: '' })).toEqual({
            group: 'transport',
            verb: 'stop',
        });
        expect((0, generated_commands_1.inferGrouping)({ name: 'dsl_set_tempo', description: '' })).toEqual({
            group: 'transport',
            verb: 'set-tempo',
        });
        expect((0, generated_commands_1.inferGrouping)({ name: 'dsl_get_tempo_info', description: '' })).toEqual({
            group: 'transport',
            verb: 'tempo',
        });
    });
    it('groups rack_*', () => {
        expect((0, generated_commands_1.inferGrouping)({ name: 'rack_set_instrument', description: '' })).toEqual({
            group: 'rack',
            verb: 'set_instrument',
        });
    });
    it('groups project_* and list_projects', () => {
        expect((0, generated_commands_1.inferGrouping)({ name: 'project_get_status', description: '' })).toEqual({
            group: 'project',
            verb: 'get_status',
        });
        expect((0, generated_commands_1.inferGrouping)({ name: 'list_projects', description: '' })).toEqual({
            group: 'project',
            verb: 'list',
        });
    });
    it('groups workflow tools by hand-coded mapping', () => {
        expect((0, generated_commands_1.inferGrouping)({ name: 'compose_scene', description: '' })).toEqual({
            group: 'scene',
            verb: 'compose',
        });
        expect((0, generated_commands_1.inferGrouping)({ name: 'play_scene', description: '' })).toEqual({
            group: 'scene',
            verb: 'play',
        });
        // D-674: render_to_performance was retired with Deck B; no hand-coded mapping remains.
        expect((0, generated_commands_1.inferGrouping)({ name: 'render_to_performance', description: '' })).toBeNull();
        expect((0, generated_commands_1.inferGrouping)({ name: 'export_audio', description: '' })).toEqual({
            group: 'render',
            verb: 'export',
        });
        expect((0, generated_commands_1.inferGrouping)({ name: 'tool_search', description: '' })).toEqual({
            group: 'tools',
            verb: 'search',
        });
        expect((0, generated_commands_1.inferGrouping)({ name: 'process_audio', description: '' })).toEqual({
            group: 'audio',
            verb: 'process',
        });
        expect((0, generated_commands_1.inferGrouping)({ name: 'add_instrument', description: '' })).toEqual({
            group: 'instrument',
            verb: 'add',
        });
    });
    it('groups *transition* tools', () => {
        const r = (0, generated_commands_1.inferGrouping)({ name: 'delete_transition', description: '' });
        expect(r?.group).toBe('transition');
        expect(typeof r?.verb).toBe('string');
    });
    it('groups *fx* tools', () => {
        const r = (0, generated_commands_1.inferGrouping)({ name: 'set_scene_fx', description: '' });
        expect(r?.group).toBe('fx');
    });
    it('groups *sample* tools', () => {
        const r = (0, generated_commands_1.inferGrouping)({ name: 'search_samples', description: '' });
        expect(r?.group).toBe('sample');
    });
});
describe('manifest persistence', () => {
    it('returns null when the manifest file does not exist', () => {
        expect((0, generated_commands_1.loadCachedManifest)()).toBeNull();
    });
    it('round-trips actions through saveManifest + loadCachedManifest', () => {
        const actions = [
            { name: 'scene_create', description: 'Create a scene' },
            { name: 'dsl_play', description: 'Play' },
        ];
        (0, generated_commands_1.saveManifest)(actions);
        const loaded = (0, generated_commands_1.loadCachedManifest)();
        expect(loaded).not.toBeNull();
        expect(loaded.length).toBe(2);
        expect(loaded[0].name).toBe('scene_create');
    });
    it('returns null on corrupt manifest JSON', () => {
        const dir = path.join(tmpHome, '.sas');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'actions-manifest.json'), '{not valid json');
        expect((0, generated_commands_1.loadCachedManifest)()).toBeNull();
    });
});
describe('registerGeneratedCommands', () => {
    function makeProgram() {
        const p = new commander_1.Command();
        p.name('sas');
        return p;
    }
    it('does nothing when manifest is missing', () => {
        const p = makeProgram();
        (0, generated_commands_1.registerGeneratedCommands)(p, () => ({}));
        expect(p.commands).toHaveLength(0);
    });
    it('creates a group and a verb subcommand for a known prefix', () => {
        (0, generated_commands_1.saveManifest)([
            {
                name: 'scene_create',
                description: 'Create a scene',
                inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
            },
        ]);
        const p = makeProgram();
        (0, generated_commands_1.registerGeneratedCommands)(p, () => ({}));
        const scene = p.commands.find((c) => c.name() === 'scene');
        expect(scene).toBeDefined();
        expect(scene.commands.find((c) => c.name() === 'create')).toBeDefined();
    });
    it('skips a (group, verb) already claimed by a hand-written command', () => {
        (0, generated_commands_1.saveManifest)([
            {
                name: 'scene_create',
                description: 'Generated should not register',
                inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
            },
        ]);
        const p = makeProgram();
        // Pre-register a hand-written `scene create` so the generator must skip.
        const sceneCmd = p.command('scene').description('hand-written');
        let called = false;
        sceneCmd.command('create').description('hand-written create').action(() => {
            called = true;
        });
        (0, generated_commands_1.registerGeneratedCommands)(p, () => ({}));
        const sub = sceneCmd.commands.find((c) => c.name() === 'create');
        expect(sub).toBeDefined();
        // The hand-written description must still be there — generator can't have
        // overwritten it.
        expect(sub.description()).toBe('hand-written create');
        expect(called).toBe(false); // we never invoked it; just ensuring it stayed
    });
    it('reuses an existing group command instead of creating a duplicate', () => {
        (0, generated_commands_1.saveManifest)([
            {
                name: 'scene_activate',
                description: 'Activate a scene',
                inputSchema: { type: 'object', properties: { sceneId: { type: 'string' } } },
            },
        ]);
        const p = makeProgram();
        p.command('scene').description('existing group');
        (0, generated_commands_1.registerGeneratedCommands)(p, () => ({}));
        const sceneGroups = p.commands.filter((c) => c.name() === 'scene');
        expect(sceneGroups).toHaveLength(1);
        expect(sceneGroups[0].commands.find((c) => c.name() === 'activate')).toBeDefined();
    });
    it('honours an explicit cli.command override', () => {
        (0, generated_commands_1.saveManifest)([
            {
                name: 'totally_unrelated_name',
                description: 'Has explicit cli.command',
                cli: { command: 'foo bar' },
                inputSchema: { type: 'object', properties: {} },
            },
        ]);
        const p = makeProgram();
        (0, generated_commands_1.registerGeneratedCommands)(p, () => ({}));
        const foo = p.commands.find((c) => c.name() === 'foo');
        expect(foo).toBeDefined();
        expect(foo.commands.find((c) => c.name() === 'bar')).toBeDefined();
    });
    it('skips tools that don\'t match any grouping rule', () => {
        (0, generated_commands_1.saveManifest)([
            { name: 'no_grouping_fits_this', description: '' },
        ]);
        const p = makeProgram();
        (0, generated_commands_1.registerGeneratedCommands)(p, () => ({}));
        expect(p.commands).toHaveLength(0);
    });
});
//# sourceMappingURL=generated-commands.test.js.map