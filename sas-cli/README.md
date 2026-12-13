# `sas` — Signals & Sorcery CLI

A thin HTTP client over the local S&S API server (`localhost:7655`),
designed for shell-capable agents (Claude Code, the Errantry test harness)
and human terminal users. The CLI is intentionally a *transport* — every
command funnels through the in-process `ToolRegistry` inside Electron, so
MCP, HTTP, and CLI consumers share one chokepoint and one set of guarantees
("CLI as the code-as-tool primitive").

> **Two `sas` binaries exist today.** This standalone package is the active
> development surface. `sas-app` also ships an in-tree CLI built via
> `npm run build:cli` (output: `sas-app/dist/cli/sas.js`) used by the
> Errantry test harness's `npm link` setup. Both honour the same
> auto-discovery contract.

---

## Build & install

```bash
npm install
npm run build         # → dist/index.js (the `sas` bin)
npm link              # `sas` now on $PATH
```

The S&S Electron app must be running for any non-`--help` invocation to
succeed (the CLI talks to its API server).

---

## Quick usage

```bash
sas health                          # is the API server up?
sas list-actions                    # every tool the registry exposes
sas help <action>                   # man-page-style schema + prerequisites + examples
sas <action> key=value key=value    # bare positional KV (auto-routed to `sas run`)
sas run <action> -p key=value ...   # explicit -p form
sas plan "<intent>"                 # produce a typed Plan you can preview before applying
sas apply <plan.json>               # run a validated plan with auto-checkpoint
sas history undo                    # restore the last checkpoint
sas events stream                   # tail typed domain events (one JSON object per line)
```

Global flags (parsed before the subcommand): `--json`, `--host`, `--port`,
`--token`, `--verbose`, `--no-color`. Argument conventions: numbers and
booleans are coerced from each tool's `inputSchema`; nested objects use
either `-p k=[…]` (JSON-shaped values are parsed when the value starts with
`[` or `{`) or `--json-body '<json>'`.

Exit codes: `0` success; `1` inner tool returned `success: false`; `2`
argument parsing or validation error. This makes `set -e` safe in shell
scripts.

---

## Architecture

```
   shell agent (Claude Code) ──→ sas (this CLI) ──┐
   MCP client (Cursor, etc.) ──→ MCP server ──────┼──→ ToolRegistry.execute()
   HTTP direct ───────────────────────────────────┘    (in-process, Electron main)
```

Three transports, one execution path. Every CLI invocation becomes
`POST /api/v1/execute` against the API server inside Electron, which
dispatches to `ToolRegistry.execute(actionName, params)`. Per S&S
`CLAUDE.md`, this is the *single chokepoint for all state mutations* — UI
clicks, MCP tool calls, and CLI commands converge here so reactivity, audit
logging, and undo all work uniformly.

What this means for the CLI:

- Adding a tool to `ToolRegistry` makes it instantly available as
  `sas <tool>` (no CLI rebuild — see *Auto-discovery* below).
- Help text, error messages, and `suggestedFix` envelopes are produced by
  the registry and shared services, not the CLI; the CLI just renders.
- Every CLI feature works equivalently from MCP / HTTP without extra
  wiring.

---

## The prerequisite graph

Every state-mutating tool has an ordered list of preconditions — e.g.
`dsl_generate_midi` requires `[project_bound, scene_active, track_exists]`.
Surfacing the chain *before* invocation lets agents plan three steps ahead
instead of failing in series.

The graph lives in four files inside `sas-app`:

| File | Role |
|------|------|
| `src/main/tools/lib/prerequisites.ts` | Source of truth — helper functions tools call (`requireProjectAsync`, `requireActiveSceneAsync`, `findTrackBySelector`, `findSceneBySelector`, `requireSceneHasTracks`). |
| `scripts/generate-prereq-graph.ts` | AST walker that scans `src/main/tools/**` and `src/main/workflows/**` for direct calls to those helpers. |
| `src/main/services/prerequisite-graph.generated.ts` | Output: the `TOOL_PREREQUISITES: Record<toolName, PrereqId[]>` map. |
| `src/main/services/prerequisite-graph.ts` | Runtime — `getPrerequisiteChain(toolName, state)` materializes ids against live state into status badges, observed values, and the next CLI/MCP commands to run. |

Seven `PrereqId` values today — adding a new one is the only invasive
change:

| id | description |
|----|-------------|
| `engine_running` | The audio engine is reachable. |
| `project_bound` | A project is currently bound. |
| `scene_active` | A scene is active in the bound project. |
| `scene_exists` | A selector resolves to a scene. |
| `track_exists` | A selector resolves to a track. |
| `track_role` | A track of the required role exists (e.g. `bass`, `drums`). |
| `sample_in_lib` | A matching sample exists in the library. |

**Drift contract.** An ESLint rule (`no-restricted-imports`) blocks helper
imports from anywhere except `src/main/tools/**` and
`src/main/workflows/**`, making wrapping impossible by policy. A dev-mode
runtime tracer (`enablePrereqTracer()`) cross-checks observed helper calls
against the generated map and fails the test suite on mismatch.

The CLI surfaces the chain in two places:

- `sas help <action>` → renders a `PREREQUISITES (in order …)` section.
- `sas list-actions --json` → carries `prerequisites: string[]` per action.

On failure, every tool returns a `remediation.prerequisiteChain` with the
full ordered list — including already-satisfied steps — so a first-turn
agent reading the error can plan the next ~3 actions in one round-trip.

---

## The planning system

Plans are first-class JSON artifacts. The pipeline:

```
inspect → plan → validate → preview → apply → undo
```

Four services, all in-process under `sas-app`'s main process:

| Stage | Service | What it does |
|-------|---------|--------------|
| Build | `src/main/services/plan-builder.ts` | Free-text intent → typed `Plan`. One pure builder per `PlanType` (`scene_create`, `track_revise`, `transition_create`, `composite`, …). |
| Validate | `src/main/services/plan-validator.ts` | Six passes; returns `{valid, errors, warnings, preview}`. Errors block `apply`. |
| Execute | `src/main/services/plan-executor.ts` | Sequential idempotent execution against `ToolRegistry`. Resolves `${steps.X.outputs.Y}` placeholders at run-time. LIFO compensate-hook rollback on failure. |
| Checkpoint | `src/main/services/checkpoint-service.ts` | Auto-snapshots project state before execution; restorable via `sas history undo`. |

Validator passes (in order):

1. **Schema** — required fields, `plan_schema_version === 1`, non-empty steps.
2. **Step uniqueness + type registration** — duplicate ids fail; types must be in `ToolRegistry` or in the synthetic-types allowlist.
3. **Output references** — `${steps.X.outputs.Y}` must point at an *earlier* step (forward-only); when the referenced tool declares an `outputSchema`, the key is checked against it.
4. **Preconditions** — uses the same `gatherCurrentState()` as the prerequisite graph, so the validator and runtime errors agree on what counts as "bound".
5. **Capacity warnings** — e.g. `>12` track creates triggers a warning (warnings don't block apply).
6. **Risk preview** — counts of would-create / would-modify / would-delete plus a `riskLevel` of `low` / `medium` / `high`. `requiresConfirmation: true` when high-risk or modifying many resources.

CLI surface: `sas plan "<intent>"`, `sas validate <plan.json>`,
`sas apply <plan.json>`, `sas inspect <project|scene|track|history>`,
`sas preview <plan.json>` (renders a content-addressed audio preview
without committing), `sas history undo`.

---

## Contextual error messages — `suggestedFix`

Every validator error includes a structured `suggestedFix` so agents can
self-correct without re-prompting the user. The shape:

```ts
interface PlanValidationIssue {
  path: string;        // e.g. '$.preconditions.scene_active'
  code: string;        // e.g. 'missing_precondition'
  message: string;     // human-readable
  suggestedFix?: { tool: string; args: Record<string, unknown> };
}
```

Three real examples from `sas-app/src/main/services/plan-validator.ts`:

| Failure | `suggestedFix` |
|---------|----------------|
| Step type isn't registered | `{ tool: 'tool_search', args: { query: <step.type> } }` |
| Plan needs an active scene, none exists | `{ tool: 'scene_create', args: { name: 'Verse' } }` |
| Plan references a missing track | `{ tool: 'dsl_list_tracks', args: {} }` |

The same envelope reaches MCP clients verbatim — no separate code path.
Agents pattern-match on `suggestedFix.tool` and dispatch the fix as their
next action; humans see the rendered hint on stderr.

Tool-level errors (not just plan validation) carry the same shape via
`remediation.prerequisiteChain` + `remediation.suggestion` — see
`sas-app/src/main/tools/lib/prerequisites.ts`.

---

## Extending during new feature development

Adding a new tool — say `bounce_to_audio` — touches one file in the
registry, optionally one in the CLI command surface (only when you want a
hand-written verb; otherwise auto-discovery covers it), and one optional
Errantry spec.

### 1. Register the tool

Add a `ToolDefinition` to a category file under
`sas-app/src/main/tools/`. The shape:

```ts
{
  name: 'bounce_to_audio',
  description: '…',
  inputSchema: { /* JSON Schema */ },
  outputSchema: { /* declared output keys */ },
  scope: 'scene',                       // 'project' | 'scene' | 'global'
  cli: { command: '…', examples: [] },  // optional; informs `sas help`
  handler: async (args) => { … },
}
```

Wire it into `sas-app/src/main/tools/register-all-tools.ts`.

### 2. Declare prerequisites by *calling* helpers

Inside the handler, use the helpers from
`sas-app/src/main/tools/lib/prerequisites.ts`:

```ts
const p = await requireActiveSceneAsync('bounce_to_audio');
if (!p.ok) return p.errorResult;

const t = await findTrackBySelector(args.track, 'bounce_to_audio');
if (!t.ok) return t.errorResult;
```

The AST walker detects these calls. Helpers are import-restricted by
ESLint, so the only legal way to declare a prereq is to call one — no
out-of-band registration possible.

### 3. Regenerate the graph

```bash
cd sas-app
npm run generate:prereq-graph
```

This rewrites `src/main/services/prerequisite-graph.generated.ts`. Commit
both your tool file and the regenerated map.

### 4. CLI surface — usually nothing to do

`sas list-actions`, `sas help bounce_to_audio`, and the bare
`sas bounce_to_audio key=value` form all light up automatically via the
`/api/v1/actions` manifest cache. After the assistant adds or removes a
tool, run:

```bash
sas refresh
```

Add a hand-written subcommand only when you want a more ergonomic shape
(`sas track bounce …`). Hand-written commands win over generated ones —
see `inferGrouping` in `src/generated-commands.ts`.

### 5. Validator + planner inherit it for free

When state isn't satisfied, `PlanValidator` produces an error with a
`suggestedFix` pointing at the tool that would resolve it. When the tool
is invoked outside a plan, the helper-produced error already carries
`remediation.prerequisiteChain` — no per-tool wiring.

### 6. Tests

- **Unit** — assert the new tool's prereq chain materializes as expected (mirrors the `materializeStep` switch in `prerequisite-graph.ts`).
- **Output-schema contract** — every tool with an `outputSchema` must emit keys matching it. See `sas-app/src/main/tools/__tests__/output-schema-contract.test.ts`.
- **Errantry** — if `bounce_to_audio` participates in multi-step flows, add a Tier-3 composite spec under `sas-app/errantry-tests/`.

### 7. Adding a new `PrereqId` (rare)

Only when no existing id fits the new tool's gate:

1. Add the literal to the `PrereqId` union in `src/shared/types/tool-result.ts`.
2. Add a `case` in `materializeStep` in `prerequisite-graph.ts` (returns status + observed + cli/mcp hints).
3. Add the helper in `lib/prerequisites.ts` so the AST walker has something to attach to.
4. Add a label in the CLI's `PREREQ_LABELS` (`src/commands/actions.ts`).

---

## Auto-discovery

Tools are read from `/api/v1/actions` at runtime. The CLI caches a copy
locally so subcommands compose offline; refresh after the assistant adds
or removes a tool:

```bash
sas refresh
```

The cache is consumed by `registerGeneratedCommands` in
`src/generated-commands.ts`, which builds `sas <group> <verb>` subcommands
when an action's name follows the `<group>_<verb>` convention. Hand-written
commands take precedence; new tools needn't change either CLI source file.

A separate auto-routing layer (`maybeAutoRouteToRun` in `src/index.ts`)
rewrites `sas <action_name> --foo bar` to
`sas run <action_name> foo=bar`, so vague-prompt agents that try
Commander-style flags before reading `sas help` still hit the right tool.

---

## Testing

```bash
npm test          # unit tests for this CLI package (jest)
npm run typecheck # tsc --noEmit
npm run lint      # eslint
```

End-to-end coverage lives in `sas-app`:

- `src/__tests__/integration/cli-end-to-end.test.ts` — runs the built `sas` binary against the API server inside a real Electron main process.
- **Errantry suite** (`sas-app/errantry-tests/`) — drives an LLM through the CLI as a black-box subprocess, measuring whether agents can use it from `--help` and error messages alone. Costs OpenAI tokens; deliberately excluded from `npm test`. Run via `npm run test:errantry:smoke` (free) or `npm run test:errantry` (paid). Full guide in `sas-app/CLAUDE.md` § *Errantry — agent-CLI usability tests*.

When you change CLI help text or error messages, run Errantry's diff
script before/after — negative friction deltas mean the CLI got more
legible to agents:

```bash
# from sas-app/
npm run test:errantry
cp errantry-tests/baselines/latest.json errantry-tests/baselines/before.json
# … edit help / error text in sas-cli/src/commands/* …
npm run build:cli && npm run test:errantry
npm run test:errantry:diff -- baselines/before.json baselines/latest.json
```


## Export results, notices, and input clip acknowledgement

A successful HTTP response is not proof that an export succeeded. `sas run wait_for_job jobId=...`
reports a successful observation even when `data.changes.status` is `failed` and
`data.changes.result.success` is `false`. Human output names the nested failure and retained outputs;
JSON preserves the complete envelope. The observation command's exit code remains unchanged.
`sas job wait <jobId>` returns the job under `data`, including `data.result`, and exits 5 for a failed job.

On aggregate export failure or cancellation, successfully written files can remain in
`result.changes.files`, with their warnings and `pluginNotices`. These are partial outputs, not a successful
export. A malformed or incomplete receipt instead returns `result.changes.recoveryFolder` and
`receiptsVerified: false`: the folder is preserved as recovery evidence, with no verified completed-file claim.
If `folderOwnershipVerified` is false, even folder ownership is unverified. The CLI does not open or validate
these paths. Receipt uncertainty takes precedence over any contradictory files in human output.

`inputsRefused` means the plugin plays without accepting routed input; it does not mean failed loading,
silence, or bypass. `prepareNoticesUnknown` means the prepared-pass notices and input acceptance could not
be verified. Unknown advisory codes retain their reason without an inferred failure classification.

After `sas refresh`, `sas input clear-clip` discovers the deferred
`recording_clear_input_clip_indicator` tool. It acknowledges clearing the input meter's latched clip
indicator (`changes.acknowledged: true`); it does not start capture or monitoring, change gain, or guarantee
that the live signal stays unclipped. Inspect afterward with `sas run recording_get_input_level`.
