"use strict";
/**
 * Runtime CLI command generator.
 *
 * Reads a cached actions manifest at `~/.sas/actions-manifest.json` and
 * synthesizes Commander subcommands for every ToolRegistry tool that lacks
 * a hand-written CLI command. Hand-written commands always win — the
 * generator skips any (group, verb) pair that is already registered.
 *
 * The manifest is populated by `sas refresh` (one HTTP fetch); the CLI
 * itself stays synchronous on every other invocation, so startup is fast.
 *
 * Group inference rules:
 *   scene_*               → `sas scene <verb>`
 *   dsl_track_*           → `sas track <verb>`
 *   dsl_play / dsl_stop   → `sas transport <verb>`
 *   dsl_set_tempo / dsl_get_tempo_info → `sas transport <verb>`
 *   rack_*                → `sas rack <verb>`
 *   *fx*                  → `sas fx <verb>`
 *   *transition*          → `sas transition <verb>`
 *   *sample*              → `sas sample <verb>`
 *   project_* / list_projects → `sas project <verb>`
 *   anything else         → not generated; reachable via `sas run <name>`
 *
 * Flag names are kebab-cased from `inputSchema` properties; `sceneId` →
 * `--scene-id`, `barLength` → `--bar-length`, etc.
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
exports.manifestHelpLines = manifestHelpLines;
exports.loadCachedManifest = loadCachedManifest;
exports.loadCachedManifestHash = loadCachedManifestHash;
exports.saveManifest = saveManifest;
exports.checkManifestStaleness = checkManifestStaleness;
exports.inferGrouping = inferGrouping;
exports.coerceValue = coerceValue;
exports.parseStructuredFlag = parseStructuredFlag;
exports.registerGeneratedCommands = registerGeneratedCommands;
exports.refreshManifest = refreshManifest;
exports.registerRefreshCommand = registerRefreshCommand;
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const os = __importStar(require("os"));
const client_1 = require("./client");
const output_1 = require("./output");
/**
 * S-392: the manifest's behavioural facts as help lines — read-only, the consent class the user is asked under, and
 * whether the call answers with a jobId. Empty when the manifest says none of these (older apps).
 */
function manifestHelpLines(action) {
    const lines = [];
    if (action.readOnly)
        lines.push('[read-only — changes nothing]');
    if (action.consentClass) {
        lines.push(`[asks for consent (class: ${action.consentClass}) before it acts — SAS_HEADLESS_CONSENT can allow/deny the class]`);
    }
    if (action.asyncJob)
        lines.push('[async — may answer with a jobId; wait with `sas job wait <jobId>`]');
    return lines;
}
// Resolved lazily so tests can redirect $HOME between runs.
function manifestDir() {
    return path.join(os.homedir(), '.sas');
}
function manifestFile() {
    return path.join(manifestDir(), 'actions-manifest.json');
}
/** Read the cached manifest. Returns `null` if missing or corrupt. */
function loadCachedManifest() {
    try {
        const file = manifestFile();
        if (!fs.existsSync(file))
            return null;
        const raw = fs.readFileSync(file, 'utf-8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed))
            return parsed;
        return parsed.actions ?? [];
    }
    catch {
        return null;
    }
}
/**
 * Read the cached manifest hash, when one is recorded. Returns `null` when
 * the cache predates the hash-tracking change (older format, no `manifestHash`
 * field) or when the cache file is missing/corrupt. The startup staleness
 * check uses this to compare against fresh response headers.
 */
function loadCachedManifestHash() {
    try {
        const file = manifestFile();
        if (!fs.existsSync(file))
            return null;
        const raw = fs.readFileSync(file, 'utf-8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && typeof parsed.manifestHash === 'string') {
            return parsed.manifestHash;
        }
        return null;
    }
    catch {
        return null;
    }
}
/** Persist a manifest fetched from the API server. */
function saveManifest(actions, manifestHash) {
    const dir = manifestDir();
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    const payload = JSON.stringify({
        actions,
        fetchedAt: new Date().toISOString(),
        ...(manifestHash ? { manifestHash } : {}),
    }, null, 2);
    fs.writeFileSync(manifestFile(), payload + '\n');
}
/**
 * One-shot stale-cache check. Compares the cached manifest hash to the
 * server's response header captured during the just-completed HTTP call.
 * Prints a single warning + suggests `sas refresh`. When
 * `SAS_AUTO_REFRESH=1`, performs the refresh inline before returning.
 *
 * Pure best-effort: any error path silently no-ops (we don't want a stale-
 * check failure to interfere with the user's actual command).
 *
 * Resolves C-3 in `sas-app/docs/chat-cli-architecture.md`.
 */
async function checkManifestStaleness(client) {
    try {
        const serverHash = client.lastManifestHash;
        if (!serverHash)
            return; // server isn't stamping the header yet
        const cachedHash = loadCachedManifestHash();
        if (cachedHash && cachedHash === serverHash)
            return;
        if (process.env.SAS_AUTO_REFRESH === '1') {
            await refreshManifest(client);
            return;
        }
        const reason = cachedHash
            ? `manifest hash drift: cached=${cachedHash.slice(0, 8)} server=${serverHash.slice(0, 8)}`
            : 'manifest predates hash tracking';
        process.stderr.write(`[sas] action cache may be stale (${reason}). Run \`sas refresh\` or set SAS_AUTO_REFRESH=1 to refresh automatically.\n`);
    }
    catch {
        /* best-effort */
    }
}
/** kebab-case for flag names. `sceneId` → `scene-id`. */
function kebab(s) {
    return s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}
/**
 * Infer the (group, verb) pair for a tool name. Returns null when the tool
 * doesn't fit one of the known groupings — those tools stay reachable only
 * via `sas run <name>`. Explicit `cli.command` overrides take precedence.
 */
function inferGrouping(action) {
    if (action.cli?.command) {
        const parts = action.cli.command.trim().split(/\s+/);
        if (parts.length >= 3)
            return { group: parts[0], path: parts.slice(1, -1), verb: parts[parts.length - 1] };
        if (parts.length === 2)
            return { group: parts[0], verb: parts[1] };
        if (parts.length === 1)
            return { group: parts[0], verb: '' };
    }
    const n = action.name;
    if (n.startsWith('scene_'))
        return { group: 'scene', verb: n.slice('scene_'.length) };
    if (n.startsWith('dsl_track_'))
        return { group: 'track', verb: n.slice('dsl_track_'.length) };
    if (n === 'dsl_play')
        return { group: 'transport', verb: 'play' };
    if (n === 'dsl_stop')
        return { group: 'transport', verb: 'stop' };
    if (n === 'dsl_set_tempo')
        return { group: 'transport', verb: 'set-tempo' };
    if (n === 'dsl_get_tempo_info')
        return { group: 'transport', verb: 'tempo' };
    if (n === 'dsl_list_tracks')
        return { group: 'track', verb: 'list' };
    if (n.startsWith('rack_'))
        return { group: 'rack', verb: n.slice('rack_'.length) };
    if (n.startsWith('list_projects'))
        return { group: 'project', verb: 'list' };
    if (n.startsWith('project_'))
        return { group: 'project', verb: n.slice('project_'.length) };
    if (n.includes('transition')) {
        const v = n.replace(/_?transition_?/, '').replace(/^_|_$/g, '') || 'run';
        return { group: 'transition', verb: kebab(v) };
    }
    if (n.includes('fx')) {
        const v = n.replace(/^dsl_/, '').replace(/^get_/, 'get-').replace(/^set_/, 'set-');
        return { group: 'fx', verb: kebab(v.replace(/_?fx_?/g, '').replace(/^_|_$/g, '') || 'apply') };
    }
    if (n.includes('sample')) {
        const v = n.replace(/^_?samples?_?/, '').replace(/^_|_$/g, '') || 'run';
        return { group: 'sample', verb: kebab(v) };
    }
    if (n.startsWith('add_instrument'))
        return { group: 'instrument', verb: 'add' };
    if (n === 'compose_scene')
        return { group: 'scene', verb: 'compose' };
    if (n === 'play_scene')
        return { group: 'scene', verb: 'play' };
    if (n === 'export_audio')
        return { group: 'render', verb: 'export' };
    if (n === 'tool_search')
        return { group: 'tools', verb: 'search' };
    if (n === 'process_audio')
        return { group: 'audio', verb: 'process' };
    return null;
}
/** S-291: no union member matched. */
const NO_MATCH = Symbol('no-match');
/** One union member, strictly — mirrors sas-app's input-type-coercion.ts coerceAsMember. */
function coerceAsMember(raw, type) {
    switch (type) {
        case 'null':
            return raw === 'null' ? null : NO_MATCH;
        case 'boolean':
            if (raw === 'true' || raw === '1')
                return true;
            if (raw === 'false' || raw === '0')
                return false;
            return NO_MATCH;
        case 'integer':
            return /^-?\d+$/.test(raw.trim()) ? parseInt(raw, 10) : NO_MATCH;
        case 'number': {
            if (raw.trim() === '')
                return NO_MATCH;
            const n = Number(raw);
            return Number.isNaN(n) ? NO_MATCH : n;
        }
        case 'string':
            return raw;
        default:
            return NO_MATCH;
    }
}
/**
 * Coerce a string CLI argument into the shape expected by the schema —
 * boolean, integer, number, or string. S-291: a union type (`['number', 'null']` …) tries each
 * member in its declared order (`null` → null, a numeric string → number, …); nothing matching
 * leaves the raw string (the app's registry coerces the same way and the handler refuses it).
 */
function coerceValue(raw, schema) {
    if (Array.isArray(schema?.type)) {
        for (const member of schema.type) {
            const value = coerceAsMember(raw, member);
            if (value !== NO_MATCH)
                return value;
        }
        return raw;
    }
    if (!schema) {
        if (raw === 'true')
            return true;
        if (raw === 'false')
            return false;
        if (/^-?\d+$/.test(raw))
            return Number(raw);
        if (/^-?\d+\.\d+$/.test(raw))
            return Number(raw);
        return raw;
    }
    switch (schema.type) {
        case 'boolean':
            return raw === 'true' || raw === '1';
        case 'integer':
            return parseInt(raw, 10);
        case 'number':
            return Number(raw);
        default:
            return raw;
    }
}
/**
 * S-135: an array / object flag's value — JSON (`--points '[{"beat":0,"db":0}]'`),
 * or, for an array of scalars, a comma list (`--tracks kick,bass`). Returns an
 * error message instead of guessing when it can't parse.
 */
function parseStructuredFlag(raw, schema, flag) {
    const text = raw.trim();
    if (text.startsWith('[') || text.startsWith('{')) {
        try {
            const value = JSON.parse(text);
            const isArray = Array.isArray(value);
            if (schema.type === 'array' && !isArray)
                return { ok: false, message: `--${flag} takes a JSON list ([…])` };
            if (schema.type === 'object' && (isArray || value === null || typeof value !== 'object')) {
                return { ok: false, message: `--${flag} takes a JSON object ({…})` };
            }
            return { ok: true, value };
        }
        catch (err) {
            return { ok: false, message: `--${flag} is not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
        }
    }
    if (schema.type === 'array') {
        const items = text === '' ? [] : text.split(',').map((s) => s.trim());
        return { ok: true, value: items.map((s) => coerceValue(s, schema.items)) };
    }
    return { ok: false, message: `--${flag} takes a JSON object ({…})` };
}
/** Register one generated subcommand under `groupCmd` for the given tool. */
function registerGeneratedSubcommand(groupCmd, action, verb, programOptsAccessor, 
/** S-135: a renamed command's old verb — hidden from help, and it says what it is called now. */
renamed) {
    const props = action.inputSchema?.properties ?? {};
    const required = new Set(action.inputSchema?.required ?? []);
    const flagAliases = action.cli?.flagAliases ?? {};
    // Description is the first non-empty line; longer text goes on `--help`.
    const shortDesc = (action.description ?? '').split('\n').find((l) => l.trim().length > 0) ?? action.name;
    const sub = groupCmd.command(verb, renamed ? { hidden: true } : {}).description(shortDesc);
    const propKeys = Object.keys(props);
    // Map of flag-name (kebab, no dashes) → schema property name.
    const flagToProp = {};
    for (const propName of propKeys) {
        const flagName = flagAliases[propName] ?? kebab(propName);
        flagToProp[flagName] = propName;
        const propSchema = props[propName];
        const isReq = required.has(propName);
        const enumHint = propSchema?.enum ? ` (one of: ${propSchema.enum.join(', ')})` : '';
        const desc = `${propSchema?.description ?? ''}${enumHint}`.trim() || `${propSchema?.type ?? 'value'}`;
        if (propSchema?.type === 'boolean') {
            // S-135: --foo (true) / --foo false / --no-foo (false); default unset. A bare
            // `--foo` used to be the only spelling, so false could never be sent.
            sub.option(`--${flagName} [bool]`, `${desc} (true | false)`);
            sub.option(`--no-${flagName}`, `send ${propName}: false`);
        }
        else {
            // String/number/etc.: --flag <value>
            const decl = isReq ? `--${flagName} <value>` : `--${flagName} [value]`;
            sub.option(decl, desc);
        }
    }
    // S-135: the registry dedupes a retry with the same key (60 s, per project); every
    // generated command takes it, as the docs say.
    if (!('idempotencyKey' in props)) {
        sub.option('--idempotency-key <key>', 'retry-safe: the same key + tool + params returns the first result');
    }
    // S-392: what the manifest says about the call's behaviour.
    const facts = manifestHelpLines(action);
    if (facts.length > 0)
        sub.addHelpText('after', '\n' + facts.join('\n'));
    // Deferred-tool annotation in --help footer.
    if (action.deferLoading) {
        sub.addHelpText('after', '\n[deferred tool — surfaced via tool_search by default]');
    }
    // Examples from cli.examples (preferred) or a derived default.
    const examples = action.cli?.examples ?? [];
    if (examples.length > 0) {
        sub.addHelpText('after', '\nExamples:\n' + examples.map((e) => '  ' + e).join('\n'));
    }
    sub.action(async (opts) => {
        if (renamed) {
            console.error(`note: \`sas ${groupCmd.name()} ${verb}\` is now \`sas ${renamed.to}\` — the old name still works for now.`);
        }
        const params = {};
        for (const [flagName, propName] of Object.entries(flagToProp)) {
            // Commander camel-cases flag names: --scene-id → opts.sceneId
            const camel = flagName.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
            const raw = opts[camel];
            if (raw === undefined)
                continue;
            const propSchema = props[propName];
            if (typeof raw === 'string' && (propSchema?.type === 'array' || propSchema?.type === 'object')) {
                const parsed = parseStructuredFlag(raw, propSchema, flagName);
                if (!parsed.ok) {
                    console.error(`Error: ${parsed.message}`);
                    process.exit(2);
                }
                params[propName] = parsed.value;
                continue;
            }
            params[propName] = typeof raw === 'string' ? coerceValue(raw, propSchema) : raw;
        }
        if (typeof opts.idempotencyKey === 'string' && opts.idempotencyKey && !('idempotencyKey' in params)) {
            params.idempotencyKey = opts.idempotencyKey;
        }
        // Validate required params before sending.
        const missing = [...required].filter((p) => !(p in params));
        if (missing.length > 0) {
            console.error(`Error: missing required option${missing.length > 1 ? 's' : ''}: ${missing.map((p) => `--${kebab(p)}`).join(', ')}`);
            process.exit(2);
        }
        const client = new client_1.SASClient(programOptsAccessor());
        const envelope = await client.execute(action.name, params);
        (0, output_1.printToolResult)(envelope);
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
}
/**
 * Register generated commands from the cached manifest. Synchronous —
 * Commander needs all commands registered before `parseAsync`.
 *
 * Skips:
 *   - Groups that don't fit the inference rules (callable via `sas run`)
 *   - (group, verb) pairs already claimed by a hand-written command
 */
function registerGeneratedCommands(program, programOptsAccessor) {
    const actions = loadCachedManifest();
    if (!actions || actions.length === 0)
        return;
    // Index existing top-level commands and their subcommand verbs.
    const handWritten = new Map();
    for (const cmd of program.commands) {
        const verbs = new Set();
        for (const sub of cmd.commands)
            verbs.add(sub.name());
        handWritten.set(cmd.name(), verbs);
    }
    // For each action, pick a group + verb. Reuse existing group commands
    // (so generated `sas scene activate` lands inside the same `sas scene`
    // group as the hand-written `sas scene create`).
    const groupCmds = new Map();
    for (const cmd of program.commands)
        groupCmds.set(cmd.name(), cmd);
    // Pre-compute the verb list per generated group so each new group's
    // description can list its actual subcommands instead of a placeholder
    // ("audio commands"). Empty descriptions mislead vague-prompt agents
    // into picking the wrong branch from `sas --help`.
    const groupVerbs = new Map();
    for (const action of actions) {
        const g = inferGrouping(action);
        if (!g || !g.verb || g.path)
            continue;
        const existing = handWritten.get(g.group) ?? new Set();
        if (existing.has(g.verb))
            continue;
        if (!groupVerbs.has(g.group))
            groupVerbs.set(g.group, []);
        groupVerbs.get(g.group).push(g.verb);
    }
    for (const action of actions) {
        const grouping = inferGrouping(action);
        if (!grouping || !grouping.verb || grouping.path)
            continue;
        const { group, verb } = grouping;
        const existingVerbs = handWritten.get(group) ?? new Set();
        if (existingVerbs.has(verb))
            continue; // Hand-written wins.
        let groupCmd = groupCmds.get(group);
        if (!groupCmd) {
            const verbs = groupVerbs.get(group) ?? [];
            const description = verbs.length > 0 ? verbs.join(', ') : `${group} commands`;
            groupCmd = program.command(group).description(description);
            groupCmds.set(group, groupCmd);
        }
        registerGeneratedSubcommand(groupCmd, action, verb, programOptsAccessor);
        existingVerbs.add(verb);
        handWritten.set(group, existingVerbs);
    }
    // S-390: three-or-more-word commands (`ui scene select`, `ui track fader set`) nest under their group. A word
    // already taken by a two-word verb in that group is left to it (the nested command stays reachable by name).
    for (const action of actions) {
        const grouping = inferGrouping(action);
        if (!grouping || !grouping.verb || !grouping.path)
            continue;
        let parent = groupCmds.get(grouping.group);
        if (!parent) {
            parent = program.command(grouping.group).description(`${grouping.group} commands`);
            groupCmds.set(grouping.group, parent);
        }
        let blocked = false;
        for (const word of grouping.path) {
            const existing = parent.commands.find((c) => c.name() === word);
            if (existing && existing.commands.length === 0) {
                blocked = true; // a leaf verb owns this word
                break;
            }
            parent = existing ?? parent.command(word).description(`${word} commands`);
        }
        if (blocked || parent.commands.some((c) => c.name() === grouping.verb))
            continue;
        registerGeneratedSubcommand(parent, action, grouping.verb, programOptsAccessor);
    }
    // S-135: renamed commands keep their old `group verb` as a hidden alias (after
    // every current verb is claimed, so an old name never shadows a live one).
    for (const action of actions) {
        const grouping = inferGrouping(action);
        if (!grouping || !grouping.verb)
            continue;
        for (const old of action.cli?.deprecatedCommands ?? []) {
            const parts = old.trim().split(/\s+/);
            if (parts.length !== 2)
                continue;
            const [oldGroup, oldVerb] = parts;
            const claimed = handWritten.get(oldGroup) ?? new Set();
            if (claimed.has(oldVerb))
                continue;
            const groupCmd = groupCmds.get(oldGroup);
            if (!groupCmd)
                continue;
            registerGeneratedSubcommand(groupCmd, action, oldVerb, programOptsAccessor, { to: `${grouping.group} ${grouping.verb}` });
            claimed.add(oldVerb);
            handWritten.set(oldGroup, claimed);
        }
    }
    // Hook each auto-generated group to suggest `sas <name>` when the user
    // typed `sas <group> <action_name>` (treating group as a namespace).
    // Without this, Commander emits the bare "unknown command 'X'" with no
    // hint about the auto-routed top-level form.
    const actionNames = new Set(actions.map((a) => a.name));
    for (const [groupName, groupCmd] of groupCmds) {
        // Only attach to auto-generated groups (skip hand-written commands).
        if (handWritten.get(groupName)?.size === 0 || !groupVerbs.has(groupName))
            continue;
        groupCmd.on('command:*', (operands) => {
            const sub = operands?.[0];
            if (typeof sub === 'string' && actionNames.has(sub)) {
                console.error(`error: unknown command '${sub}' under \`sas ${groupName}\`.\n` +
                    `       Groups in \`sas list-actions\` are display categories, not namespaces.\n` +
                    `       Try: sas ${sub} key=value ...   (or:  sas run ${sub} -p key=value ...)`);
                process.exit(1);
            }
        });
    }
}
/**
 * Fetch + write the manifest from the running API server. Used by the
 * `sas refresh` command — see registerRefreshCommand below.
 */
async function refreshManifest(client) {
    const res = await client.get('/actions?include_deferred=true');
    if (!res.success || !res.data) {
        return { ok: false, count: 0, error: res.error ?? 'No data returned from /actions' };
    }
    const actions = Array.isArray(res.data) ? res.data : (res.data.actions ?? []);
    // Persist the server's manifest hash alongside the actions so the next
    // CLI invocation can compare and detect drift without a round-trip.
    saveManifest(actions, res.manifestHash ?? client.lastManifestHash);
    return { ok: true, count: actions.length };
}
/**
 * `sas refresh` command — populates the actions manifest cache so generated
 * subcommands work on the next invocation.
 */
function registerRefreshCommand(program) {
    program
        .command('refresh')
        .description('Refresh the local actions manifest cache (powers generated CLI commands)')
        .action(async () => {
        const client = new client_1.SASClient(program.opts());
        const result = await refreshManifest(client);
        if (!result.ok) {
            console.error(`Error refreshing manifest: ${result.error}`);
            process.exit(2);
        }
        console.log(`Refreshed manifest: ${result.count} tool${result.count === 1 ? '' : 's'} cached at ${manifestFile()}`);
    });
}
//# sourceMappingURL=generated-commands.js.map