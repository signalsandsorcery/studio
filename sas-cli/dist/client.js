"use strict";
/**
 * HTTP client for the SAS API server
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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.SASClient = void 0;
exports._resetManifestStaleWarningForTests = _resetManifestStaleWarningForTests;
exports.requestHeaders = requestHeaders;
const axios_1 = __importDefault(require("axios"));
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const os = __importStar(require("os"));
const config_1 = require("./config");
/**
 * Module-level guard so we act on staleness at most once per CLI
 * invocation, even if a single command issues multiple HTTP calls.
 */
let manifestStalenessHandled = false;
/**
 * Compare an observed server manifest hash to the locally-cached one.
 *
 * Default behavior (no env vars set): auto-refresh on detected drift.
 * Prints a one-line notice to stderr explaining what happened so the
 * user understands why the next invocation might feel slightly slower.
 * Most CLIs (npm, brew, gh) refresh stale caches automatically;
 * requiring an opt-in env var for a 0.1s HTTP roundtrip was UX friction.
 *
 * Opt-outs:
 *   - `SAS_NO_AUTO_REFRESH=1` — warn only, don't refresh. The legacy
 *     "alert me but don't change anything" behavior.
 *   - `SAS_AUTO_REFRESH=1` — back-compat alias; same as the default
 *     auto-refresh. Kept so users who scripted the env var don't
 *     have to update.
 *
 * Best-effort: any error path is swallowed — a stale-cache check must
 * never interfere with the user's command. Refresh failures degrade
 * gracefully to a warning.
 *
 * Resolves C-3 + the §2.6 follow-up UX question in
 * `sas-app/docs/chat-cli-architecture.md`.
 */
function maybeWarnStaleManifest(serverHash) {
    if (manifestStalenessHandled)
        return;
    try {
        const cacheFile = path.join(os.homedir(), '.sas', 'actions-manifest.json');
        if (!fs.existsSync(cacheFile))
            return;
        const raw = fs.readFileSync(cacheFile, 'utf-8');
        const parsed = JSON.parse(raw);
        const cachedHash = parsed && typeof parsed === 'object' && typeof parsed.manifestHash === 'string'
            ? parsed.manifestHash
            : null;
        if (cachedHash && cachedHash === serverHash)
            return;
        manifestStalenessHandled = true;
        const reason = cachedHash
            ? `manifest hash drift: cached=${cachedHash.slice(0, 8)} server=${serverHash.slice(0, 8)}`
            : 'manifest predates hash tracking';
        const optOut = process.env.SAS_NO_AUTO_REFRESH === '1';
        if (optOut) {
            process.stderr.write(`[sas] action cache may be stale (${reason}). Run \`sas refresh\` (auto-refresh suppressed by SAS_NO_AUTO_REFRESH).\n`);
            return;
        }
        // Schedule the refresh inline. We can't await here (this hook fires
        // synchronously from rememberManifestHash, which runs inside an HTTP
        // response interceptor) — the refresh runs in the background and
        // populates the cache for the NEXT invocation. The current command
        // still uses whatever resolution it already made; that's correct
        // behavior, since changing CLI resolution mid-command would be
        // confusing.
        process.stderr.write(`[sas] refreshing action cache (${reason})...\n`);
        triggerBackgroundRefresh();
    }
    catch {
        /* best-effort */
    }
}
/**
 * Fire-and-forget refresh of `~/.sas/actions-manifest.json`. Lives in
 * this module so the staleness detector can call it without importing
 * the full `generated-commands` module (which transitively pulls in
 * Commander and other heavy deps). Uses the same `/actions?include_deferred=true`
 * endpoint `sas refresh` does.
 */
function triggerBackgroundRefresh() {
    // Lazy-construct a one-shot client so we don't recursively trigger
    // ourselves through the response interceptor.
    const oneShot = new SASClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    void (async () => {
        try {
            const res = await oneShot.get('/actions?include_deferred=true');
            if (!res.success)
                return;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const actions = Array.isArray(res.data)
                ? res.data
                : (res.data ?? {}).actions ?? [];
            const cacheDir = path.join(os.homedir(), '.sas');
            if (!fs.existsSync(cacheDir))
                fs.mkdirSync(cacheDir, { recursive: true });
            const payload = JSON.stringify({
                actions,
                fetchedAt: new Date().toISOString(),
                ...(res.manifestHash ? { manifestHash: res.manifestHash } : {}),
            }, null, 2);
            fs.writeFileSync(path.join(cacheDir, 'actions-manifest.json'), payload + '\n');
        }
        catch {
            /* best-effort */
        }
    })();
}
/** Test seam — reset the once-per-session handled latch. */
function _resetManifestStaleWarningForTests() {
    manifestStalenessHandled = false;
}
/**
 * Default request headers. `SAS_RUN_ID` binds every call of this invocation to an open run (the app records it
 * as `X-SAS-Run-Id`; an unknown run is answered with an `X-SAS-Run-Warning` header, never refused).
 */
function requestHeaders(token, env = process.env) {
    const headers = {};
    if (token)
        headers.Authorization = `Bearer ${token}`;
    const runId = env.SAS_RUN_ID?.trim();
    if (runId)
        headers['X-SAS-Run-Id'] = runId;
    return headers;
}
class SASClient {
    http;
    /**
     * Most-recently-observed `X-Tool-Manifest-Hash` header from the server.
     * Read by the cache-staleness check in `generated-commands.ts`.
     */
    lastManifestHash;
    constructor(opts) {
        const config = (0, config_1.getConfig)();
        const host = opts?.host || config.host || 'localhost';
        const port = opts?.port || config.port || 7655;
        const token = opts?.token || config.token;
        // Default timeout is generous — composite actions like `make_beat` and
        // `revise_scene` involve LLM-driven generation per track, so they routinely
        // run 30–120s. Specific blocking endpoints (`sas job wait`) override per-call.
        // Override globally with SAS_TIMEOUT_MS if needed.
        const envTimeout = process.env.SAS_TIMEOUT_MS ? Number(process.env.SAS_TIMEOUT_MS) : NaN;
        const timeout = Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 300000;
        this.http = axios_1.default.create({
            baseURL: `http://${host}:${port}/api/v1`,
            timeout,
            headers: requestHeaders(token),
        });
        if (opts?.verbose)
            this.sayRequests(`http://${host}:${port}`);
    }
    /** `--verbose`: each request and what came of it, on stderr, so the output stays as it is. */
    sayRequests(server) {
        const begun = new WeakMap();
        const say = (config, outcome) => {
            if (!config)
                return;
            const ms = Date.now() - (begun.get(config) ?? Date.now());
            console.error(`${(config.method ?? 'get').toUpperCase()} ${server}/api/v1${config.url ?? ''} -> ${outcome} in ${ms} ms`);
        };
        this.http.interceptors.request.use((config) => { begun.set(config, Date.now()); return config; });
        this.http.interceptors.response.use((res) => { say(res.config, String(res.status)); return res; }, (err) => { say(err.config, String(err.response?.status ?? err.code ?? err.message)); return Promise.reject(err); });
    }
    /** Extract X-Tool-Manifest-Hash from response headers + stash on this client. */
    rememberManifestHash(headers) {
        if (!headers || typeof headers !== 'object')
            return undefined;
        const h = headers;
        const raw = h['x-tool-manifest-hash'] ?? h['X-Tool-Manifest-Hash'];
        const hash = typeof raw === 'string' ? raw : undefined;
        if (hash) {
            this.lastManifestHash = hash;
            maybeWarnStaleManifest(hash);
        }
        return hash;
    }
    async get(path) {
        try {
            const res = await this.http.get(path);
            const hash = this.rememberManifestHash(res.headers);
            return hash ? { ...res.data, manifestHash: hash } : res.data;
        }
        catch (err) {
            return this.handleError(err);
        }
    }
    async post(path, body) {
        try {
            const res = await this.http.post(path, body);
            const hash = this.rememberManifestHash(res.headers);
            return hash ? { ...res.data, manifestHash: hash } : res.data;
        }
        catch (err) {
            return this.handleError(err);
        }
    }
    async put(path, body) {
        try {
            const res = await this.http.put(path, body);
            const hash = this.rememberManifestHash(res.headers);
            return hash ? { ...res.data, manifestHash: hash } : res.data;
        }
        catch (err) {
            return this.handleError(err);
        }
    }
    async delete(path) {
        try {
            const res = await this.http.delete(path);
            const hash = this.rememberManifestHash(res.headers);
            return hash ? { ...res.data, manifestHash: hash } : res.data;
        }
        catch (err) {
            return this.handleError(err);
        }
    }
    /**
     * Dispatch an action via POST /api/v1/execute.
     *
     * This is the path the design doc (§23.2) recommends for programmatic
     * invocation of registered tools. Subcommands that wrap a specific
     * ToolRegistry action should prefer this over direct REST endpoints so
     * the CLI surface stays aligned with the tool surface.
     */
    async execute(action, params = {}) {
        return this.post('/execute', { action, params });
    }
    /**
     * Long-poll: GET with extended timeout
     */
    async wait(path, timeoutMs = 300000) {
        try {
            const res = await this.http.get(path, { timeout: timeoutMs + 5000 });
            return res.data;
        }
        catch (err) {
            return this.handleError(err);
        }
    }
    getBaseURL() {
        return this.http.defaults.baseURL || '';
    }
    handleError(err) {
        const axErr = err;
        if (axErr.response?.data) {
            return axErr.response.data;
        }
        if (axErr.code === 'ECONNREFUSED') {
            return { success: false, error: 'Connection refused — is the Signals & Sorcery Studio app running?' };
        }
        if (axErr.code === 'ETIMEDOUT' || axErr.code === 'ECONNABORTED') {
            return { success: false, error: 'Request timed out' };
        }
        return { success: false, error: axErr.message || String(err) };
    }
}
exports.SASClient = SASClient;
//# sourceMappingURL=client.js.map