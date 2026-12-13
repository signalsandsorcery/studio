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
 * S-387: the CLI sends the app's door token from ~/.signals-and-sorcery/api.json (SAS_API_DISCOVERY_FILE in tests).
 * Precedence: SAS_API_TOKEN env → the door file → the legacy ~/.sas/token; none → no token (compat mode).
 */
const fs = __importStar(require("fs"));
const os = __importStar(require("os"));
const path = __importStar(require("path"));
const config_1 = require("../config");
describe('door token (S-387)', () => {
    const saved = { file: process.env.SAS_API_DISCOVERY_FILE, token: process.env.SAS_API_TOKEN };
    let dir;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-cli-door-'));
        process.env.SAS_API_DISCOVERY_FILE = path.join(dir, 'api.json');
        delete process.env.SAS_API_TOKEN;
    });
    afterEach(() => {
        process.env.SAS_API_DISCOVERY_FILE = saved.file;
        if (saved.token === undefined)
            delete process.env.SAS_API_TOKEN;
        else
            process.env.SAS_API_TOKEN = saved.token;
        fs.rmSync(dir, { recursive: true, force: true });
    });
    it('resolves the discovery path from SAS_API_DISCOVERY_FILE, else api.json in the runtime folder', () => {
        expect((0, config_1.discoveryFilePath)({ SAS_API_DISCOVERY_FILE: '/x/api.json' })).toBe('/x/api.json');
        expect((0, config_1.discoveryFilePath)({})).toBe(path.join((0, config_1.runtimeDirUnder)(os.homedir(), process.platform, {}), 'api.json'));
        if (process.platform !== 'linux')
            expect((0, config_1.discoveryFilePath)({})).toBe(path.join(os.homedir(), '.signals-and-sorcery', 'api.json'));
        else
            expect((0, config_1.discoveryFilePath)({ XDG_RUNTIME_DIR: '/run/user/7' })).toBe('/run/user/7/signals-and-sorcery/api.json');
    });
    it('without the override: api.json in the runtime folder, then (Linux) the XDG state fallback', () => {
        const runtime = path.join(dir, 'runtime');
        const state = path.join(dir, 'state');
        const env = { XDG_RUNTIME_DIR: runtime, XDG_STATE_HOME: state };
        if (process.platform !== 'linux') {
            expect((0, config_1.discoveryFilePath)(env)).toBe(path.join(os.homedir(), '.signals-and-sorcery', 'api.json'));
            return;
        }
        expect((0, config_1.discoveryFilePath)(env)).toBe(path.join(runtime, 'signals-and-sorcery', 'api.json'));
        expect((0, config_1.readDoorToken)({ ...env })).toBeUndefined();
        // Only the fallback holds a file (the app ran with another XDG_RUNTIME_DIR): it is read.
        fs.mkdirSync(path.join(state, 'signals-and-sorcery', 'run'), { recursive: true });
        fs.writeFileSync(path.join(state, 'signals-and-sorcery', 'run', 'api.json'), JSON.stringify({ token: 'sas_fallback' }));
        expect((0, config_1.readDoorToken)({ ...env })).toBe('sas_fallback');
        // A runtime file whose writer is gone (a crashed app; a pid past any pid_max) is skipped for the live fallback.
        fs.mkdirSync(path.join(runtime, 'signals-and-sorcery'), { recursive: true });
        fs.writeFileSync(path.join(runtime, 'signals-and-sorcery', 'api.json'), JSON.stringify({ token: 'sas_dead', pid: 2147483646 }));
        fs.writeFileSync(path.join(state, 'signals-and-sorcery', 'run', 'api.json'), JSON.stringify({ token: 'sas_fallback', pid: process.pid }));
        expect((0, config_1.readDoorToken)({ ...env })).toBe('sas_fallback');
        // The runtime folder's file wins when both exist and its writer runs.
        fs.writeFileSync(path.join(runtime, 'signals-and-sorcery', 'api.json'), JSON.stringify({ token: 'sas_runtime', pid: process.pid }));
        expect((0, config_1.readDoorToken)({ ...env })).toBe('sas_runtime');
    });
    it('no door file → no door token', () => {
        expect((0, config_1.readDoorToken)()).toBeUndefined();
    });
    it('reads the token the app wrote', () => {
        fs.writeFileSync(process.env.SAS_API_DISCOVERY_FILE, JSON.stringify({ version: 1, token: 'sas_abc', port: 7655 }));
        expect((0, config_1.readDoorToken)()).toBe('sas_abc');
        expect((0, config_1.getConfig)().token).toBe('sas_abc');
    });
    it('a malformed door file is ignored', () => {
        fs.writeFileSync(process.env.SAS_API_DISCOVERY_FILE, '{not json');
        expect((0, config_1.readDoorToken)()).toBeUndefined();
    });
    it('SAS_API_TOKEN wins over the door file', () => {
        fs.writeFileSync(process.env.SAS_API_DISCOVERY_FILE, JSON.stringify({ token: 'sas_file' }));
        process.env.SAS_API_TOKEN = 'sas_env';
        expect((0, config_1.getConfig)().token).toBe('sas_env');
    });
});
//# sourceMappingURL=config-door-token-s387.test.js.map