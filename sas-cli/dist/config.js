"use strict";
/**
 * CLI configuration — reads/writes ~/.sas/config.json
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
exports.runtimeDirsUnder = runtimeDirsUnder;
exports.runtimeDirUnder = runtimeDirUnder;
exports.discoveryFileCandidates = discoveryFileCandidates;
exports.readDiscoveryFile = readDiscoveryFile;
exports.discoveryFilePath = discoveryFilePath;
exports.readDoorToken = readDoorToken;
exports.getConfig = getConfig;
exports.saveConfig = saveConfig;
exports.saveToken = saveToken;
exports.clearToken = clearToken;
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const os = __importStar(require("os"));
const CONFIG_DIR = path.join(os.homedir(), '.sas');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const TOKEN_FILE = path.join(CONFIG_DIR, 'token');
/**
 * Where the app writes its discovery files, readers first (the same rule as sas-app shared/paths
 * `runtimeDirsUnder`; `runtime-paths.json` holds the cases): `~/.signals-and-sorcery` on macOS and Windows; on Linux
 * `$XDG_RUNTIME_DIR/signals-and-sorcery` (an absolute value only), then the fallback
 * `$XDG_STATE_HOME/signals-and-sorcery/run` (default `~/.local/state/...`), for a reader whose runtime folder differs
 * from the app's (a container, cron, `su`, a service).
 */
function runtimeDirsUnder(homeDir, platform = process.platform, env = process.env) {
    if (platform !== 'linux')
        return [(platform === 'win32' ? path.win32 : path.posix).join(homeDir, '.signals-and-sorcery')];
    const state = env.XDG_STATE_HOME && path.posix.isAbsolute(env.XDG_STATE_HOME)
        ? env.XDG_STATE_HOME
        : path.posix.join(homeDir, '.local', 'state');
    const fallback = path.posix.join(state, 'signals-and-sorcery', 'run');
    const run = env.XDG_RUNTIME_DIR;
    return run && path.posix.isAbsolute(run) ? [path.posix.join(run, 'signals-and-sorcery'), fallback] : [fallback];
}
/** The folder the app writes to: the first of [runtimeDirsUnder]. */
function runtimeDirUnder(homeDir, platform = process.platform, env = process.env) {
    return runtimeDirsUnder(homeDir, platform, env)[0];
}
/** The discovery files to try, in order: `SAS_API_DISCOVERY_FILE` alone when set, else `api.json` in each folder. */
function discoveryFileCandidates(env = process.env) {
    const override = env.SAS_API_DISCOVERY_FILE;
    if (override && override.trim() !== '')
        return [override];
    return runtimeDirsUnder(os.homedir(), process.platform, env).map(d => path.join(d, 'api.json'));
}
/** Is `pid` a live process? (signal 0: EPERM means alive, owned by another user). */
function pidAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (e) {
        return e.code === 'EPERM';
    }
}
/**
 * The first discovery file that parses and whose writer still runs, or undefined (no app running, an older app). A
 * file naming a dead `pid` (an app that crashed before removing it) is skipped; one without a `pid` is taken.
 */
function readDiscoveryFile(env = process.env) {
    for (const file of discoveryFileCandidates(env)) {
        let parsed;
        try {
            parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        }
        catch {
            continue;
        }
        const pid = typeof parsed === 'object' && parsed !== null ? parsed.pid : undefined;
        if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && !pidAlive(pid))
            continue;
        return parsed;
    }
    return undefined;
}
/**
 * S-387 (chat-to-DAW M0): the app's door discovery file. The app writes it at boot (0600) with this boot's bearer
 * token; sending it VERIFIES the caller to the app (it never changes what the call may do). `SAS_API_DISCOVERY_FILE`
 * overrides the path (tests).
 */
function discoveryFilePath(env = process.env) {
    return discoveryFileCandidates(env)[0];
}
/** The door token from the discovery file, if the app is running and wrote one. */
function readDoorToken(env = process.env) {
    const parsed = readDiscoveryFile(env);
    return typeof parsed?.token === 'string' && parsed.token !== '' ? parsed.token : undefined;
}
const DEFAULTS = {
    host: 'localhost',
    port: 7655,
    defaultOutputFormat: 'human',
};
function getConfig() {
    let config = { ...DEFAULTS };
    try {
        if (fs.existsSync(CONFIG_FILE)) {
            const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
            config = { ...DEFAULTS, ...raw };
        }
    }
    catch {
        // Use defaults
    }
    // Token precedence (S-387): SAS_API_TOKEN env → the app's door file (this boot's token) → the legacy
    // ~/.sas/token. No token at all sends no Authorization header, exactly as before (the app's compat mode).
    const envToken = process.env.SAS_API_TOKEN;
    if (envToken && envToken.trim() !== '') {
        config.token = envToken.trim();
        return config;
    }
    const doorToken = readDoorToken();
    if (doorToken) {
        config.token = doorToken;
        return config;
    }
    try {
        if (fs.existsSync(TOKEN_FILE)) {
            config.token = fs.readFileSync(TOKEN_FILE, 'utf-8').trim();
        }
    }
    catch {
        // No token
    }
    return config;
}
function saveConfig(updates) {
    const current = getConfig();
    const { token: _token, ...rest } = { ...current, ...updates };
    if (!fs.existsSync(CONFIG_DIR)) {
        fs.mkdirSync(CONFIG_DIR, { recursive: true });
    }
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(rest, null, 2) + '\n');
}
function saveToken(token) {
    if (!fs.existsSync(CONFIG_DIR)) {
        fs.mkdirSync(CONFIG_DIR, { recursive: true });
    }
    fs.writeFileSync(TOKEN_FILE, token, { mode: 0o600 });
}
function clearToken() {
    try {
        if (fs.existsSync(TOKEN_FILE)) {
            fs.unlinkSync(TOKEN_FILE);
        }
    }
    catch {
        // Ignore
    }
}
//# sourceMappingURL=config.js.map