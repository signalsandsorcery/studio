# Chat / CLI Agent Architecture

How every agent surface in Signals & Sorcery — the in-process chat-plugin (PI-AI/Gemini), the `sas` CLI used by shell agents, MCP clients (Cursor/Claude Desktop), and the Errantry test harness — funnels into a single `ToolRegistry.execute()` chokepoint, plus the shared infrastructure that lives around it (EntityResolver, remediation taxonomy, prerequisite graph, consent gate, agent skills, OperationResult envelope, reactivity broadcast).

Section 1 describes the architecture as it stands. Section 2 lists architectural concerns and improvements, ranked by Impact × Scope.

---

## Section 1 — Architecture

### 1.1 The big picture: five surfaces, one chokepoint

Every agent path converges on `ToolRegistry.execute()` in `src/main/services/tool-registry.ts`. The five surfaces are:

| # | Surface | Transport | Used by |
|---|---------|-----------|---------|
| 1 | `sas` CLI binary | spawns `sas` → HTTP :7655 | External shell agents (Claude Code); chat-plugin **rollback path only** (`SAS_CHAT_TOOL_TRANSPORT=cli`) |
| 2 | HTTP API direct | HTTP :7655 (`/api/v1/execute`) | Python scripts, custom integrations, Errantry CLI bridge |
| 3 | `SasMcpServer` | SSE :19100 | MCP clients (Cursor, Claude Desktop) |
| 4 | `/errantry/chat` bridge | HTTP | Errantry-PI test harness only (`ERRANTRY_TEST=1`) |
| 5 | `host.executeAppTool` | direct JS call inside Electron main | **The chat-plugin's DEFAULT tool transport** (Phase 2a) — all tool calls, plus `buildAmbientContext`'s read-only inspect |

**Key non-obvious fact (updated Phase 2a)**: the chat-plugin executes tools **in-process** by default — `host.executeAppTool(name, params, { provenance: 'agent' })` → `ToolRegistry.execute()` directly, with a 300s watchdog (`panel-tools.ts` `executeInProcess`). This saves the ~50ms+ spawn/serialization per call the historical CLI-subprocess path paid; that path survives as a rollback switch (`SAS_CHAT_TOOL_TRANSPORT=cli` → `invokeSas` in `sas-tool-handler.ts`). The result envelope is kept byte-compatible with what the CLI prints (success → OperationResult JSON in `stdout`, failure → in `stderr`), so truncation, next-steps extraction, UI rows, and Errantry metrics behave identically on both transports. The broadcast contract holds on both: `executeAppTool` fires `mutations:tool-executed` through the shared `mutation-broadcaster` (C-1/C-14 resolution).

### 1.2 Architecture diagram

```mermaid
flowchart TD
    subgraph external["External agents"]
        cc[Claude Code / shell]
        cursor[Cursor / MCP client]
    end

    subgraph electron["Electron main process"]
        subgraph chatplug["Chat plugin (in-process)"]
            agentloop["AgentLoop<br/>(gemini-3.1-pro-preview,<br/>maxIter=25, abortable)"]
            piloader["pi-ai loader shim<br/>(CJS/ESM interop)"]
            agentloop -->|host.generateWithLLMTools| piloader
            piloader -->|gateway| gemini[(Google Gemini API)]
        end

        agentloop -->|"host.executeAppTool<br/>(in-process default;<br/>SAS_CHAT_TOOL_TRANSPORT=cli<br/>rollback spawns sas)"| registry
        cc -->|exec sas| sascli[sas binary]
        sascli -->|HTTP :7655| api

        cursor -->|SSE :19100| mcp[SasMcpServer<br/>mcp-server.ts]

        api["api-server.ts<br/>/api/v1/actions, /execute,<br/>/jobs/*, /events/stream"]

        api --> registry
        mcp --> registry

        registry["⬛ ToolRegistry.execute()<br/>tool-registry.ts<br/>(~180 tools registered)"]

        registry --> resolver["EntityResolver<br/>(scoring, no LLM)"]
        registry --> remed["mkRemediation<br/>+ prereqChain"]
        registry --> consent["requireConsent<br/>(fs/shell)"]
        registry --> handlers["Tool handlers<br/>(scene/track/fx/transition/<br/>compose_scene/...)"]
        registry --> bus["DomainEventBus"]

        bus --> broadcast["mainWindow.webContents.send<br/>'mutations:tool-executed'"]
        broadcast --> ui["LoopWorkstation.tsx<br/>(debounced 500ms reload)"]

        handlers --> engine[(Audio engine<br/>JSON-RPC)]
        handlers --> sqlite[(SQLite)]
    end

    style registry fill:#222,color:#fff,stroke:#888,stroke-width:3px
    style chatplug fill:#1a2,color:#fff
    style external fill:#221,color:#fff
```

A single chat turn end-to-end:

```mermaid
sequenceDiagram
    autonumber
    participant U as User
    participant P as ChatPanel (renderer)
    participant L as AgentLoop (main)
    participant H as host.generateWithLLMTools
    participant G as Gemini (via pi-ai)
    participant R as ToolRegistry.execute
    U->>P: "make a chill scene"
    P->>L: ipc chatPlugin.sendMessage
    L->>L: buildAmbientContext (sas_inspect_project)
    L->>H: LLMToolUseRequest (tools + system + ambient)
    H->>G: pi-ai → Gemini API
    G-->>H: functionCall(compose_scene, ...)
    H-->>L: response
    L->>R: host.executeAppTool('compose_scene', …, {provenance:'agent'})
    R-->>L: OperationResult (success/remediation/jobId)
    Note over L: (rollback transport SAS_CHAT_TOOL_TRANSPORT=cli<br/>spawns `sas` → POST /api/v1/execute instead)
    L->>L: envelope-aware truncate (4KB cap)
    L->>H: next LLMToolUseRequest (functionResponse)
    H->>G: pi-ai → Gemini
    G-->>H: textOnly turn
    H-->>L: response
    L-->>P: final_text event
    P-->>U: rendered reply
```

### 1.3 PI-AI / chat-plugin agent loop

The chat panel is a plugin (`sas-chat-plugin/`) that runs inside Electron main and uses Google's Gemini 3 via the `@earendil-works/pi-ai` library.

**`AgentLoop`** (`sas-chat-plugin/src/agent-loop.ts:229`):
- `DEFAULT_MAX_ITERATIONS = 25` (line 218), `DEFAULT_MODEL = 'gemini-3.1-pro-preview'` (line 219).
- Drives a Gemini-native function-calling loop: `LLMToolUseRequest` → `host.generateWithLLMTools` → extract `functionCall` parts → execute → feed `functionResponse` back → repeat until text-only turn or cap.
- **Scene-change race guard** (lines 245–255, 271–277): `isRunning` + `pendingReset` flags defer a `reset()` that arrives mid-loop until the run completes; without this, a tool that creates a new scene (e.g. `compose_scene`) re-enters the host's scene-change broadcast while a tool execution is awaiting, leaving the contents array in a shape Gemini rejects.
- **Abort + turn budget** (2026-07): `AgentLoop.abort('user' | 'budget')` stops the in-flight run — every provider/tool await races the abort signal, so a wedged call unblocks immediately (the underlying work detaches, watchdog-style). History is closed provider-valid: pending `functionCall` parts get synthetic "stopped" `functionResponse`s and the turn ends with a model ack. Surfaced as the chat panel's stop button (`chat-plugin:stop` IPC → `ChatPanelPlugin.stop()`), a per-turn wall-clock budget (`turnBudgetMs`, default 10 min), and the Errantry bridge's hung-run unstick (grace 10s → abort → 60s drain).
- **Empty-content retry** (lines 428–439): Gemini occasionally returns `stopReason=STOP` with zero parts; retry once before surfacing.
- **Shape-error recovery** (lines 372–392): on iteration 1, a 400 "function response turn comes immediately after a function call turn" triggers a one-shot drop-everything-except-last-user retry.

**`pi-ai` loader shim** (`src/main/services/pi-ai-loader.ts:61–64`):
- `@earendil-works/pi-ai` is pure ESM. The Electron main process compiles to CommonJS via `tsc`. `new Function('specifier', 'return import(specifier)')` escapes tsc's import rewriting and performs a true ESM `import()` at runtime. The module promise is cached so concurrent calls share one resolution.

**Gateway** (`src/main/services/gateway-client.ts`):
- `geminiGenerateWithToolsPI` converts the host's `LLMToolUseRequest` ↔ pi-ai's `Context` shape, manually echoes `thoughtSignature` per Gemini 3.x's strict alternation contract (see C-7), and calls pi-ai's `complete()` via the gateway URL (which strips API key + retry policy from the renderer process).

**Tool surface** (`sas-chat-plugin/src/panel-tools.ts`):
- Discovery: `host.listAppTools({ scope: 'scene' })` returns the curated scene surface (~54 tools) + `PROMOTED_PROJECT_TOOLS` (15 project/deferred names lifted onto the default declarations via ONE `includeDeferred` scan) + synthetics (`ask_user`, `chat_task_ledger`, `producer_preferences`) + hand-declared journal tools — ~72 declarations total.
- **Synthetic `ask_user` tool**: bypasses tool execution; calls `awaitUserResponse` which round-trips to the renderer over IPC and blocks until the user answers or the turn unwinds.
- **Deferred-tool single-flight fallback**: on an unknown tool name, fetch `listAppTools({ includeDeferred: true })` once, cache, retry. Lets the LLM call tools advertised by `tool_search` without bloating the default surface (the promotion scan pre-seeds this cache).
- **Auto-bind active scene**: tools that declare `sceneId` in their schema get the active scene injected at CALL time (not build time — mid-turn scene changes would otherwise target a dead scene).
- **Execution**: in-process `executeInProcess` → `host.executeAppTool` with a 300s watchdog (default); `invokeSas` subprocess as the `SAS_CHAT_TOOL_TRANSPORT=cli` rollback.

**Ambient context** (`panel-tools.ts` `buildAmbientContext`, called once per `run()`):
- Invokes `sas_inspect_project` with `include: ['scenes', 'tracks', 'musical_context', 'history']` and renders a preamble: project + active scene (+ its key/BPM/chords), session-goal ledger, active-scene tracks (with mute/solo flags), scene name→id table, recent history, producer preferences, journal tail. Caps: `AMBIENT_MAX_SCENES=8`, `AMBIENT_MAX_TRACKS=16`, `AMBIENT_MAX_HISTORY=3`, total `AMBIENT_CONTEXT_CAP=3000` bytes.
- Cached per host keyed on `(activeSceneId, getMutationSeq())` with a 5s TTL fallback for pre-2.6 hosts.
- Injected into the system instruction: `${systemPrompt}\n\n${ambientThisTurn}`. Refreshed per **turn**, not per **iteration** — state changes mid-turn surface via tool results.

**Persistence + restart hydration** (Phase 2b + 2026-07): conversations persist per-project (`ConversationStore`, 256KB soft cap → compaction request) and reseed the AgentLoop on activate/project-switch. The renderer fetches the restored snapshot over `chat-plugin:get-history` and renders it as a transcript (`ui/history-hydration.ts` maps LLMContent[] → TerminalEntry[]; restored turns collapse; the live turn counter seeds above the restored max).

**Envelope-aware truncation** (`agent-loop.ts:569–687`):
- `LLM_OUTPUT_CAP = 4_000` bytes (line 569). On an oversized tool result, the algorithm first **parses as OperationResult**: preserves `clarification`, `remediation`, `nextSteps` verbatim, trims candidate arrays to `MAX_CANDIDATE_ITEMS = 12` with a `[+N more — call db_query or sas_inspect_project for the full list]` marker, summarizes `changes` bulk over 500 chars. Falls back to head/tail (2.4KB/1.2KB) if still over cap.
- Rationale: `compose_scene`-class workflows return ~5KB OperationResult JSON; over a few turns this saturates Gemini's window and surfaces as misleading "shape error" rejections.

### 1.4 CLI resolution mechanism (the `sas` binary)

The `sas` CLI is the unified shell-agent interface — the same binary is used by Claude Code, by the in-process chat-plugin, and by Errantry's CLI suite.

**Entry**: `sas-cli/src/index.ts` (sas-cli is a sibling repo at `sas-platform/sas-cli/`, not under sas-app). Three-layer dispatch:
1. **Hand-written subcommands** (e.g. `sas scene create`, `sas track volume`) — highest precedence; bespoke argv parsing per command.
2. **Auto-generated subcommands** from the manifest cache — populated by `sas refresh`, stored at `~/.sas/actions-manifest.json`.
3. **`sas run <action> ...` fallback** — generic dispatcher for any registered ToolRegistry tool. Auto-routes flag→`key=value` (`--name Bass --role bass` → `name=Bass role=bass`).

**Manifest cache** (`~/.sas/actions-manifest.json`):
- Hydrated by a single `GET /api/v1/actions?include_deferred=false` on `sas refresh`.
- Lets the CLI start fast (no HTTP on every invocation) and work offline.
- **Has no auto-invalidation** — see C-3.

**Discovery commands**:
- `sas list-actions` — formatted, grouped output (`inferGrouping` heuristic).
- `sas list-actions --all` — includes deferred tools.
- `sas help <action>` / `sas describe <action>` — full schema + prerequisite chain for one tool.

**Output / exit codes** (`output.ts:printToolResult`):
- Double envelope: HTTP `ApiEnvelope<OperationResultLike>` wraps the tool's `OperationResult`.
- Renders `nextSteps[]` and `remediation` blocks identically across success/failure.
- Exit codes: `0` success, `2` tool error (`success:false`), `3` connection refused, `4` timeout.
- `--json` mode emits raw envelope for agent consumption (this is the surface Errantry CLI measures).

**"Did you mean" legibility**: the agent-facing surface measured by `errantry-tests/` — unknown action names attempt a close-match suggestion.

### 1.5 ToolRegistry — the single chokepoint

`src/main/services/tool-registry.ts:43` defines the singleton.

**Tool shape** (`shared/types/tool-registry.types.ts`):

```ts
{
  name: string;
  description: string;
  inputSchema: JSONSchemaLike;          // properties may declare canonical+aliases
  outputSchema?: JSONSchemaLike;
  handler: (params, ctx?) => Promise<OperationResult>;
  scope?: 'scene' | 'project';          // chat-plugin uses this to curate the default surface
  deferLoading?: boolean;               // progressive disclosure — hidden from default list
  autoBindSceneId?: boolean;            // PluginHost overrides caller-supplied sceneId
  cli?: { commands: string[]; examples: string[] };
  prerequisites?: PrereqId[];           // (legacy; the AST graph is authoritative)
}
```

**Discovery** — `listTools({ scope, includeDeferred })` (`tool-registry.ts:208–231`):
- Filters by `scope` and excludes `deferLoading:true` by default.
- Three callers thread these options identically:
  - `/api/v1/actions?scope=&include_deferred=` (`api-server.ts:261–271`)
  - `host.listAppTools(opts)` (`plugin-host-impl.ts:3036–3040`)
  - `SasMcpServer.tool_search` (full-surface search; `mcp-server.ts:236–249`)
- **Parity guard**: `src/main/__tests__/tool-surface-parity.test.ts` asserts the two wrappers produce identical name sets for every supported filter shape.

**Execution** — `execute(name, params, options?)` (`tool-registry.ts:85`):
1. Look up tool; return `unknown tool` failure if missing.
2. Extract optional `idempotencyKey` (cache lookup; `IdempotencyCache`).
3. Normalize input aliases (`normalizeInputAliases` — fixes `trackId` vs `trackGuid` confusion at the boundary).
4. Validate canonical params (`validateCanonicalParams` — taxonomy gate, e.g. `role` must be a `LLM_PROMPT_ROLES` value).
5. Invoke handler.
6. On success: auto-fill `nextSteps` from `suggestNextStepsFor` if handler didn't set them.
7. Emit domain events via `DomainEventBus`, stamped with `provenance` (`'user' | 'agent' | 'cli' | 'system'`, defined in `shared/types/domain-events.ts:22` — drives renderer UIOrchestrator auto-navigation gating; MCP traffic currently maps to `'agent'`).

**Registration** — `src/main/tools/register-all-tools.ts`:
- 47 `registerAll` calls across 16 categories (scene, transport, track, midiGeneration, fxChain, rack, presets, samples, audio, transition, deck, audioRouting, devtools, fs, shell, audioAnalysis, stem, notes, jobs, …).
- `applyPolicy(tools, scope)` patches `scope` + `autoBindSceneId` per the local constants.
- `AUTO_BIND_SCENE_ID = new Set([...])`: scene-scoped tools (`scene_get_tracks`, `play_scene`, `render_to_performance`, `audio_texture_generate`, …) where PluginHost **overrides** caller's `sceneId` with the active scene — prevents the chat panel from accidentally targeting another scene.
- `PROJECT_SCOPE_OVERRIDES` — 4 cross-scene outliers that live in scene-scoped categories but bind at project level: `create_transition_scene` and the three Transition Designer tools. (`export_arrangement` was retired in S-062; the local arrangement exports through the project-scoped `arrangement_export`.)

**Roughly 220 tools registered today**; ~135 are flagged `deferLoading:true` (deck, audio-routing, fx-rack, project-document, recording, …) and reachable via `tool_search` + the chat promotion list. The chat-plugin's default surface is ~54 scene tools + 15 promoted + synthetics (~72 declarations).

### 1.6 Supporting infrastructure

#### EntityResolver — deterministic ambiguity gate

`src/main/services/entity-resolver.ts` + `entity-resolver-tokens.ts`.

When the user says **"add reverb to the synth lead"**, the resolver scores every candidate track on a weighted sum (name, role, plugin family, state) and returns one of `resolved` / `ambiguous` / `not_found`. Three thresholds, all exported (lines 43–45):

- `AMBIGUOUS_FLOOR = 0.4` — candidates below this are dropped entirely.
- `AUTO_PICK_MIN_SCORE = 0.85` — top candidate must clear this to auto-pick on a 2+ survivor set.
- `AUTO_PICK_MIN_GAP = 0.2` — gap between winner and runner-up.

The single-survivor short-circuit (one candidate above floor) auto-resolves. The multi-survivor decisive winner (two thresholds satisfied) auto-resolves. Everything else returns a `clarification` envelope with the candidate list.

**Five resolvable entity types today**: `resolveTrack`, `resolveScene`, `resolveTransition`, `resolveFxInstance`, `resolveSample`. All called through `findXBySelector` helpers in `src/main/tools/lib/prerequisites.ts` (`findTrackBySelector`, `findSceneBySelector`, `requireTransitionExists`, `findFxBySelector`, `findSampleBySelector`). The resolver and tokenizer are **pure functions** — callers pre-load candidates and pass them in. No LLM in this path (deliberate — see §2 trade-off discussion).

Each entity type scores on a different dimension mix:

| Resolver | Distinctive dimensions | Notable selectors it unlocks |
|---|---|---|
| `resolveTrack` | name, role, plugin presence, state (loud/muted/recent) | "the bass", "the muted synth" |
| `resolveScene` | name, displayName | "verse", "the chorus" |
| `resolveTransition` | source / target scene names | "verse → chorus" |
| `resolveFxInstance` | plugin family, position, bypassed state | "the second reverb on bass", "the bypassed delay" |
| `resolveSample` | filename, category, tags, bpm-fit, key-fit | "a lo-fi kick at 90 bpm", "a C-minor pad" |

The FX and sample resolvers add weights `W_FX_FAMILY = 0.7`, `W_POSITION = 0.6`, `W_FILENAME = 0.45`, `W_CATEGORY = 0.6`, `W_TAG = 0.5`, `W_BPM_FIT = 0.2`, `W_KEY_FIT = 0.2`, plus a `SCORE_EPSILON = 1e-9` slack on threshold checks (weighted sums hit IEEE-754 rounding). The tokenizer (`entity-resolver-tokens.ts`) was extended with two new vocabularies: **position tokens** (`first`/`second`/`third`/`fourth` → 1/2/3/4; `last`/`final` → -1; drives FX-instance ordinal selectors) and **category tokens** (`kick`/`snare`/`pad`/`vocal`/`piano`/… → canonical `SampleCategory`). New state hints `bypassed` and `enabled` cover FX-instance state.

#### Remediation taxonomy

`src/main/services/next-steps-engine.ts` + `src/shared/types/tool-result.ts`.

Every failure returns a structured `Remediation` (not free-text). `RemediationCategory` is a 17-value union (`tool-result.ts:40–57`): `no_project_bound`, `no_active_scene`, `scene_not_found`, `track_not_found`, `engine_unreachable`, `validation_failed`, `transition_render_in_progress`, `sample_not_found`, `fs_path_invalid`, `unsupported_value`, `clarification_needed`, `transition_not_found`, `plugin_not_enabled`, `sample_lib_not_indexed`, `deck_busy`, `concurrent_mutation_rejected`, `unknown`.

The `mkRemediation(category, overrides?)` factory builds the standard `{ category, reason, fix, cli?, mcp?, prerequisiteChain[] }` block. Recent passthrough fix (commit `856505c4`) ensures `wait_for_job` lifts a job's terminal remediation onto both the job state snapshot and the top-level OperationResult — sync and async failures look identical to the agent.

#### Prerequisite graph — AST-generated, runtime-traced

`scripts/generate-prereq-graph.ts` walks `src/main/tools/**` + `src/main/workflows/**` at build time, detecting calls to helpers in `src/main/tools/lib/prerequisites.ts` (`requireProjectAsync`, `findTrackBySelector`, `requireActiveScene`, …). Output: `src/main/services/prerequisite-graph.generated.ts` — a static `Map<toolName, PrereqId[]>` (~86 tools tracked).

At runtime, helpers return `PrereqResult<T> = { ok: true, … } | { ok: false, errorResult }`. The `errorResult` carries a full `remediation` with `prerequisiteChain[]` — the *whole road ahead* — so the agent can plan instead of fail-recover-fail-recover.

Defense in depth: an `enablePrereqTracer()` mode in tests records actual helper calls and cross-checks them against the generated graph. Drift (helper added, codegen pattern missed) fails the suite.

`PrereqId` union (14 values; `tool-result.ts:78–92`): `project_bound`, `scene_active`, `scene_exists`, `track_exists`, `track_role`, `engine_running`, `sample_in_lib`, `transition_exists`, `transition_not_rendering`, `track_has_plugin`, `track_has_midi`, `deck_has_clip`, `plugin_enabled`, `sample_lib_indexed`.

#### Consent gate — `fs_*` and `shell_exec`

`src/main/services/agent-consent.ts`.

Every filesystem write and shell-exec tool calls `requireConsent(ConsentRequest)` before any side effect. The function serializes via a single-slot mutex (no modal-stacking), pops an Electron `dialog.showMessageBox` with action + reason + details (path, args, byte count), and returns `{ approved }`. Headless environments (CI, Jest) deny by default; `ERRANTRY_AUTO_CONSENT=1` overrides for the test harness.

Discipline (per top-level `sas-app/CLAUDE.md`):
- `shell_exec` uses `execFile` with `shell: false`; args ALWAYS as array (no injection surface).
- `DENY_PATTERNS` list short-circuits before consent for `rm -rf /`, `dd of=/dev/sd*`, `mkfs*`, fork bombs.
- Audit log is in-memory only (no persistence; v1 design).

#### Agent skills

`src/main/services/skill-loader.ts` + `plugin-skill-handlers.ts` + `skills/*/SKILL.md`.

Skills are agent-readable capability docs (YAML frontmatter + markdown body) describing when to invoke a tool, expected inputs/outputs, edge cases. Currently 9 in-tree: `audio-stem-split`, `dsp-audio-chop`, `dsp-loop-finder`, `dsp-time-stretch`, `mir-bpm-detection`, `mir-key-detection`, `mir-loudness-analysis`, `mir-onset-detection`, `sas-terminology`. All point at bundled `sas-audio-tool` / `sas-stem-splitter` binaries — zero Python at runtime.

Built-in skills surface via `host.listAgentSkills` (`plugin-host-impl.ts:3098`); plugin-provided skills auto-materialize as `deferLoading:true` ToolRegistry tools (discoverable via `tool_search`, off the default surface).

### 1.7 OperationResult — the universal agent contract

Every tool return:

| Field | When | Notes |
|---|---|---|
| `success: boolean` | always | Discriminator. |
| `action: string` | always | Tool name (for telemetry / dedupe). |
| `message: string` | always | Human-readable summary. |
| `error?: string` | failure | One-line cause; UI/CLI may surface verbatim. |
| `changes?: Record<string, unknown>` | success | Payload (created ids, modified fields, audio refs). |
| `nextSteps?: NextStep[]` | success | Auto-filled by registry if unset; each carries `description`, `cli` (with ids substituted), optional `mcp: { tool, args }`. |
| `events?: DomainEvent[]` | success | Relayed to `DomainEventBus`. |
| `remediation?: Remediation` | failure | Structured cause + `fix` + `cli`/`mcp` + `prerequisiteChain[]`. |
| `clarification?: Clarification` | failure | Ambiguity envelope: question + candidate list with ids. |
| `jobId?: string` | async start | Tool returned immediately; agent should call `wait_for_job` to block. |
| `status?: 'queued' \| 'running'` | async start | Paired with `jobId`. |

The same envelope flows over CLI (rendered by `printToolResult`), HTTP (wrapped in `ApiEnvelope`), and MCP (wrapped as `CallToolResult` with `isError = !success`).

### 1.8 Reactivity — mutation broadcast

State in S&S can be mutated by **two sources**: the renderer (user clicks something → IPC) or an agent (HTTP/MCP/chat-plugin-subprocess → ToolRegistry). For the second case, the UI needs to learn about it.

`api-server.ts:336` (in the `/api/v1/execute` handler) calls `this.mutationBroadcaster(...)`, which is wired in `src/main/index.ts:808–810` to `mainWindow.webContents.send('mutations:tool-executed', ...)`. `LoopWorkstation.tsx` (listener starts at line 917) registers, debounces 500ms (so a burst of tool calls coalesces into one reload), and calls `LoopProjectService.reloadTracks()` + `reloadChordProgression()`. Skipped if `bulkGeneratingScenesRef.current.size > 0` (avoids thrash mid-composite).

A second, typed channel (`domain:event`) carries granular events — domain events from `DomainEventBus` map to surgical patches in the renderer, with the legacy `mutations:tool-executed` channel as a fallback full reload.

**No gap (resolved)**: both `/api/v1/execute` and the in-process `host.executeAppTool` path now broadcast through the shared `src/main/services/mutation-broadcaster.ts` module. `main/index.ts` wires the renderer-send broadcaster once at startup; both surfaces fire `mutations:tool-executed` identically. Mutations through `executeAppTool` (today only used by `buildAmbientContext` for read-only `sas_inspect_project`, but any future caller too) reach the renderer reload hook. Resolved by C-1/C-14 in §2.

### 1.9 Errantry — agent-legibility regression suites

Two sibling Playwright suites measure how well agents navigate our surfaces:

| Suite | Drives | Surface tested | Token cost |
|---|---|---|---|
| `errantry-tests/` | OpenAI gpt-4o-mini probe vs real `sas` binary subprocess | CLI text (`--help`, error msgs, "did you mean") | $0.05–0.10 / full run |
| `errantry-tests-pi/` | Gemini via pi-ai vs `/errantry/chat` bridge → AgentLoop | Tool descriptions, `OperationResult` envelope text | $0.05–0.15 / full run |

Both suites have 29 specs in mirrored layouts (Tier 0 wiring smoke, Tier 1 single-action, Tier 2 context/error, Tier 3 composite multi-step). The friction metric `max(0, (errors - recovered) / completedSubgoals)` lets us measure the impact of any surface-text change as a baseline diff.

Deliberately excluded from `npm test` — they require a running Electron app + the test bridge (`ERRANTRY_TEST=1 ENABLE_TEST_SERVER=true npm run electron:dev`).

Metric vocabulary divergence: CLI suite uses `turns` and `helpInvocations`; PI suite uses `iterations` and `clarificationsRequested`. Baselines are not interchangeable.

---

## Section 2 — Concerns & Improvements

Each concern is tagged by **Impact** (blast radius if unaddressed), **Scope** (Local = one subsystem; Cross-cutting = multiple subsystems; Architectural = changes the shape of the system), rough **Effort** (S < day, M < week, L > week), and **Status**. All 14 concerns are resolved as of the rewrite batch — the "Resolved" block under each subsection summarises what shipped.

### 2.1 Matrix

| ID | Concern | Impact | Scope | Effort | Status |
|----|---------|:------:|:-----:|:------:|:------:|
| C-1 | Chat-plugin uses out-of-process CLI for tool execution | **High** | Architectural | M | ✅ |
| C-2 | Async `jobId` surface inconsistencies across CLI / HTTP / MCP | **High** | Cross-cutting | M | ✅ |
| C-3 | CLI manifest cache never auto-invalidates | **High** | Cross-cutting | S | ✅ |
| C-4 | Truncation logic lives in the chat-plugin; CLI does its own thing | Med | Local | S | ✅ |
| C-5 | Ambient context refreshes every turn even when state unchanged | Med | Local | S | ✅ |
| C-6 | Parameter aliasing happens at three layers (Registry / CLI / generated-commands) | Med | Cross-cutting | M | ✅ |
| C-7 | Gemini `thoughtSignature` round-trip is model-version-brittle | Med | Local | S | ✅ |
| C-8 | Scene-change during tool execution: subtle invariant, no integration test | Med | Local | S | ✅ |
| C-9 | Single-slot consent mutex can wedge the agent if a dialog hangs | Low | Local | S | ✅ |
| C-10 | EntityResolver scoring weights hardcoded; no telemetry on miscategorization | Low | Local | M | ✅ |
| C-11 | Remediation copy lives in a 17-branch switch in `mkRemediation` | Low | Local | S | ✅ |
| C-12 | Provenance is per-request, not per-tool; nested async loses context | Low | Cross-cutting | M | ✅ |
| C-13 | AST walker can silently miss new prereq helpers; tracer is test-only | Low | Local | M | ✅ |
| C-14 | `host.executeAppTool` exists, does NOT broadcast — latent landmine | Low | Local | S | ✅ |

### 2.2 High-impact

#### C-1 — Chat-plugin uses out-of-process CLI for tool execution

**Current**: The chat-plugin runs inside Electron main but executes tools by spawning `sas <action> --json '...'` as a subprocess (`sas-tool-handler.ts:272` → `spawnSasArgs` → child process). The subprocess HTTPs back to the same Electron main at port 7655 → `ToolRegistry.execute()`. Meanwhile, `plugin-host-impl.ts:3049` defines `executeAppTool` which calls the same `ToolRegistry.execute()` directly — used today only by `buildAmbientContext` for read-only `sas_inspect_project` (`panel-tools.ts:467`); no mutating tool call in the loop goes through this path.

**Trade-off**:
- ✅ Uniform behavior: chat-plugin = Errantry CLI suite = external CLI agent. A passing CLI Errantry test reflects what chat users see.
- ✅ Mutation broadcast fires uniformly (because every call goes through `/api/v1/execute`).
- ❌ Spawn + JSON serialization overhead per tool call (~50ms baseline).
- ❌ `executeAppTool` is used only for read-only ambient context today; tempting to "switch the tool-call loop to it" for performance, and doing so silently breaks the broadcast contract.
- ❌ Two code paths to maintain (one used, one not).

**Options**:
- **(a)** Commit to subprocess path; delete `executeAppTool` to reduce surface area; document the chat-plugin → CLI subprocess fact in the chat-plugin README.
- **(b)** Commit to direct in-process path; wire `mutations:tool-executed` broadcast into `executeAppTool`; accept that Errantry CLI runs no longer fully match chat-plugin behavior (would need a third in-process Errantry harness, or a tighter `tool-surface-parity` regime).
- **(c)** Status quo + add a load-bearing comment + a test asserting nothing in the chat-plugin imports `executeAppTool`.

**✅ Resolved** — Option (b). A shared `src/main/services/mutation-broadcaster.ts` module now sits between both surfaces; `host.executeAppTool` calls `broadcastMutation('tool-executed', ...)` after `registry.execute()`. `main/index.ts` wires the renderer-send once. Mutations through either surface (HTTP `/execute` or in-process) hit the same renderer reload hook. The chat-plugin still uses the subprocess path for mutations (so Errantry CLI runs remain representative of the chat-plugin's execution shape); the broadcast safety belt covers the read-only `buildAmbientContext` callsite and any future in-process mutation.

#### C-2 — Async `jobId` surface inconsistencies

**Current**: `api-server.ts` exposes `/jobs/:id`, `/jobs/:id/wait?timeout=`, `/jobs/:id/cancel`, plus `/events/stream` SSE. `SasMcpServer` has none of these — async tools block to completion on MCP. The CLI inherits the HTTP API. The chat-plugin sees `jobId` returns but must call `wait_for_job` explicitly (per the `project_async_status_endpoint` memory).

**Direction**:
- Add an `sas_wait_for_job` MCP primitive (mirror of CLI behavior).
- Or explicitly document the MCP "tools block to completion" model + add a `progress` notification channel via MCP's notification system.
- Whichever path: the Errantry-PI baseline + the async contract specs (memory: `project_errantry_post_async_baseline`) should both be re-run after.

**✅ Resolved** — `SasMcpServer` now registers `sas_wait_for_job` alongside the six default primitives + `tool_search` + `sas_run` (9 default tools; `DEFAULT_TOOL_NAMES` in `mcp-server.ts:498` and the matching contract test in `mcp-server.test.ts`). MCP clients have full job-blocking parity with the CLI's `wait_for_job` route. Follow-up: re-run the Errantry-PI baseline after the next chat-plugin pointer bump so the diff captures the new MCP surface.

#### C-3 — CLI manifest cache never auto-invalidates

**Current**: `~/.sas/actions-manifest.json` is hydrated on `sas refresh`. The server already exposes the tool-set hash (`api-server.ts:42–48` defines `manifestHash?` on `ApiEnvelope`; `getManifestHash()` at lines 61–71 returns the sha256 of sorted tool names + descriptions; the middleware at lines 228–237 emits it as the `X-Tool-Manifest-Hash` response header on every reply). **What's missing is the CLI side**: a grep for `X-Tool-Manifest-Hash` / `manifestHash` in `sas-cli/` returns zero matches — the CLI never reads the header, never persists the hash to the manifest file, and never compares on startup. So a CLI agent still runs for days against a stale manifest after new tools land or descriptions change. Today this surfaces as "did you mean" suggestions that miss the actually-correct tool name.

**Direction**:
- CLI: persist `manifestHash` into `~/.sas/actions-manifest.json` on `sas refresh`; on every invocation, read the `X-Tool-Manifest-Hash` response header from any HTTP call and compare. Warn once + offer `sas refresh` if it differs. Optionally: auto-refresh if `ENV[SAS_AUTO_REFRESH] === '1'`.
- Cost: server side is done; the CLI side is roughly half a day of work. Meaningfully cuts CLI staleness.

**✅ Resolved** — `sas-cli/src/client.ts` now captures `X-Tool-Manifest-Hash` from every response and stashes it on `SASClient.lastManifestHash`. `maybeWarnStaleManifest` compares against the cached hash persisted by `saveManifest` in `~/.sas/actions-manifest.json`; on mismatch a one-shot `[sas] action cache may be stale (…)` warning prints to stderr, and `SAS_AUTO_REFRESH=1` triggers an inline `refreshManifest` call instead.

### 2.3 Medium-impact

#### C-4 — Truncation logic lives in the chat-plugin

**Current**: Envelope-aware truncation (preserve `remediation`/`clarification`/`nextSteps`, trim `candidates` to 12, 2.4/1.2KB head-tail fallback at 4KB cap) is implemented in `sas-chat-plugin/src/agent-loop.ts:569–687`. The CLI also caps output, with its own logic in `output.ts`. Two implementations + risk of one drifting in what it preserves.

**Direction**: Move to a shared `@signalsandsorcery/operation-result-truncate` helper (in `shared/utils/`); both surfaces import it. Or, declare a `preserve: string[]` field on OperationResult itself so the truncator is data-driven.

**✅ Resolved** — Canonical implementation lives at `src/shared/utils/operation-result-truncate.ts` (`truncateForLLM`, `LLM_OUTPUT_CAP`, `MAX_CANDIDATE_ITEMS`, `MAX_DB_ROWS`, …). Because the chat-plugin is a sibling repo with its own package boundary, `sas-chat-plugin/src/agent-loop.ts` keeps an inline copy with a "⚠️ KEEP IN SYNC" marker pointing at the canonical file. Cross-repo sharing without a workspace package mechanism is best handled by the marker + a future parity test rather than runtime import.

#### C-5 — Ambient context refresh every turn

**Current**: `buildAmbientContext` (`panel-tools.ts:465`) calls `sas_inspect_project` once per `AgentLoop.run()` — i.e., every user message — even if nothing has changed since the previous turn. The inspection cost is small (~50ms DB query) but multiplied across long sessions it adds latency and DB load.

**Direction**: Cache the ambient block keyed by a state version (e.g., last broadcast `mutations:tool-executed` seq); invalidate on state change. Or sample selectively — only refresh tracks/history (most volatile), keep project/scenes from the prior cache.

**✅ Resolved** — `buildAmbientContext` in `sas-chat-plugin/src/panel-tools.ts` now caches the rendered preamble per `PluginHost` in a `WeakMap`, keyed by `(activeSceneId, ts)`. A 5s TTL bounds staleness; active-scene change invalidates immediately. Repeated turns on the same scene skip the `sas_inspect_project` round-trip. The mutation-seq-keyed invalidation hinted at in the direction was deferred — adding a `host.getMutationSeq()` method needs an SDK bump, and the TTL captures most of the wins without that plumbing.

#### C-6 — Parameter aliasing at three layers

**Current**:
- `ToolRegistry.execute` calls `normalizeInputAliases` (`tool-registry.ts:112`).
- CLI parses flags via `parseParamFlags` (`sas-cli/src/commands/actions.ts:96–133`).
- Auto-routing in `index.ts:119–145` rewrites `--name X` → `name=X`.
- Auto-generated commands have their own `coerceValue` (`generated-commands.ts:143–164`).

A schema-level alias change must be checked against all four layers. Subtle mismatches show up as "the agent thinks it called the tool but the tool got the wrong args."

**Direction**: Make the registry the only normalizer. CLI passes raw `key=value` strings. Schema declares aliases (already supported via `inputSchema.properties[x].aliases`). Tests assert that no other layer transforms keys/values.

**✅ Resolved** — Type coercion (the second responsibility that lived in the CLI's `coerceValue`) is now centralized in `src/main/services/input-type-coercion.ts` and runs in `ToolRegistry.execute` after `normalizeInputAliases`. Any HTTP / form-encoded / scripted caller now gets the same string-to-typed coercion the CLI applies, so the registry is the authoritative boundary. The CLI keeps its pre-pass for back-compat (defense in depth); both implementations have the same semantics and are documented as mirrors. Future divergence should add a schema field rather than fork the logic.

#### C-7 — Gemini `thoughtSignature` round-trip

**Current**: `gateway-client.ts` manually echoes back the `thoughtSignature` field from every Gemini `functionCall` per Gemini 3.x's strict contract (otherwise the API returns 400 "function response turn comes immediately after a function call turn"). This is model-version-specific. When Gemini 4 changes the field shape or behavior, this breaks silently — agents start failing with confusing errors.

**Direction**: Wrap thoughtSignature handling in a versioned compat layer (`gemini-3-shim.ts` vs `gemini-4-shim.ts`); the smoke-load gate (`project_pi_integration_parked` memory) can include a basic functionCall round-trip on model bumps.

**✅ Resolved** — `piContextFromToolUseRequest` and `toolUseResponseFromPI` extracted from `gateway-client.ts` into `src/main/services/gemini-3-shim.ts`. The header comment documents the `thoughtSignature` contract and instructs future Gemini-4 work to land as a sibling `gemini-4-shim.ts` + a dispatch by model id from `gateway-client.ts` — explicit instruction to NOT inline these helpers back. Gateway-client's `geminiGenerateWithToolsPI` continues to call the shim from one site.

#### C-8 — Scene-change during tool execution

**Current**: `AgentLoop.isRunning` + `pendingReset` guards (lines 245–255) handle the case where a tool mutation triggers `onSceneChanged` mid-loop (e.g., `compose_scene` creates and activates a new scene). The invariant is correct but subtle and undocumented at the contract level. No integration test exercises the race explicitly.

**Direction**: Document the invariant in the AgentLoop header comment. Add a Jest test that simulates `compose_scene` → `onSceneChanged` mid-execution and asserts the contents array stays valid for iteration N+1.

**✅ Resolved** — `AgentLoop` class header now carries an explicit "Invariant — scene-change during a tool call must NOT corrupt `contents`" block describing the failure mode (Gemini 400 "function response turn comes immediately after a function call turn") and the deferral contract (`isRunning` + `pendingReset`). The original direct-reset test ("defers reset() requests that arrive while a run is in flight") is joined by a new integration-style test ("defers reset() requests fired by the host-level onSceneChanged path") that fires reset through a simulated host listener — the exact production code shape. Two tests now cover both edges of the race.

### 2.4 Low-impact

#### C-9 — Single-slot consent mutex can wedge

A hung Electron dialog blocks all subsequent agent actions (the in-flight Promise never resolves). Test environments use `ERRANTRY_AUTO_CONSENT=1` so this is invisible there; production users see "the agent stopped responding" with no recovery affordance.

**Direction**: Add a configurable timeout to `requireConsent` (e.g., 60s) that returns `{ approved: false, reason: 'consent_timeout' }`. Or add a "Cancel pending" button in the chat panel.

**✅ Resolved** — `ConsentRequest.timeoutMs` (default `DEFAULT_CONSENT_TIMEOUT_MS = 120_000`) races `dialog.showMessageBox` against a `setTimeout`. On timeout the audit log entry carries `fallbackReason: 'timeout'`, the mutex unblocks, and the caller sees `{ approved: false }` — same shape as a Cancel click. Pass `timeoutMs: Infinity` for the legacy "wait forever" semantic (rarely useful in practice).

#### C-10 — EntityResolver scoring weights are hardcoded

`AMBIGUOUS_FLOOR`, `AUTO_PICK_MIN_SCORE`, `AUTO_PICK_MIN_GAP` are exported constants. The per-dimension weights have grown as new resolvers landed: track/scene/transition use `name 0.9 / word-boundary 0.7 / substring 0.5 / fuzzy 0.3 / role 0.6 / plugin 0.4 / state 0.3`; the FX-instance resolver adds `family 0.7 / position 0.6`; the sample resolver adds `filename 0.45 / category 0.6 / tag 0.5 / bpm-fit 0.2 / key-fit 0.2`. Sixteen tunable weights with no instrumentation tells you when one is wrong.

**Direction**: Add telemetry (log `matchedOn[]` per resolution, sample 1%). If Errantry's `entity-disambiguation.spec.ts` shows specific patterns missing, tune; if no signal, leave alone. The FX and sample resolvers are the newest and least battle-tested — they're the most likely to need adjustment first.

**✅ Resolved** — `setResolutionTelemetryListener(fn)` registers a callback that receives sampled `ResolutionTelemetryEvent` snapshots — cleaned selector, extracted token hints, top three candidates with `matchedOn[]`, gap to runner-up, and the final status. Default sampling rate is 1% via `Math.random`; tests opt in to 100% via `_setResolutionTelemetryAlwaysOnForTests(true)`. Pure-function resolver discipline preserved — no I/O inside the scoring path, only optional callback dispatch. Hook to a real telemetry sink as a follow-up; weight-tuning happens when Errantry shows a signal.

#### C-11 — Remediation copy in a 17-branch switch

`mkRemediation` is a switch on `RemediationCategory`. Each case has hardcoded `reason` / `fix` / `cli` strings. As the taxonomy grows (already 17 values), this gets unwieldy. Localization is impossible.

**Direction**: Move to a data-driven `remediation-strings.ts` (JSON map keyed by category). Future i18n becomes trivial.

**✅ Resolved** — The `REMEDIATION_STRINGS` map lives at `src/main/services/remediation-strings.ts` (one entry per `RemediationCategory`). `mkRemediation` in `next-steps-engine.ts` shrinks to a one-line lookup + `{ category, ...base, ...overrides }` spread. The factory's responsibility is now narrow; copy / i18n / per-surface variants live in their own file.

#### C-12 — Provenance is per-request

`api-server.ts` resolves a single `provenance` per HTTP request and threads it through `ExecuteOptions`. If an agent invokes a tool that spawns an async job, the job's downstream domain events get stamped with the initiating provenance — but a nested async-of-async (rare today) loses context. Today this only affects the renderer's UIOrchestrator auto-navigation gating.

**Direction**: Provenance threading via AsyncLocalStorage, mirroring how `jobId` is threaded today.

**✅ Resolved** — `ToolRegistry.execute` wraps the inner handler in `executeContextStorage.run({ provenance }, fn)` (a Node `AsyncLocalStorage<ExecuteAsyncContext>`). Provenance resolves with precedence `options.provenance → inheritedContext?.provenance → 'system'`. Nested handlers — `compose_scene` calling `add_instrument`, jobs that internally re-enter `execute()` — now inherit the originating provenance instead of degrading to `'system'`. `getCurrentExecuteContext()` is exported for any future caller that needs to inspect.

#### C-13 — AST walker can miss new prereq helpers

`scripts/generate-prereq-graph.ts` pattern-matches `requireProjectAsync`, `findTrackBySelector`, etc. A new helper (`requireSampleLibIndexed`?) needs the walker updated. The runtime tracer catches drift in tests, but only if a test path actually exercises the new helper.

**Direction**: Convert to runtime-only registration (a decorator on each helper that pushes its name into a registry; ToolRegistry queries it at `register()` time). More dynamic, eliminates the codegen step. Trade-off: loses build-time guarantee that prereqs are knowable without booting the app.

**✅ Resolved** — Helper→PrereqId map extracted to `src/main/tools/lib/prereq-helpers.ts` (`HELPER_PREREQS`, `HelperName` type, `HELPER_NAMES` array). The runtime tracer in `prerequisites.ts` and the AST codegen in `scripts/generate-prereq-graph.ts` both import this single file. Adding a new helper is a one-file change; the codegen picks it up automatically next run. The trade-off the doc flagged — losing build-time guarantee — is avoided: codegen runs at `prebuild`, and the drift gate (`scripts/__tests__/prereq-graph-fresh.s807.test.ts`, S-807) fails `npm test` when the committed file differs from the generator output.

#### C-14 — `executeAppTool` broadcast skip is a latent landmine

`plugin-host-impl.ts:3081–3082` explicitly logs: "in-process path — does NOT broadcast `mutations:tool-executed`". The only current caller is `buildAmbientContext` invoking read-only `sas_inspect_project` (`panel-tools.ts:467`), so the broadcast-skip is benign today. The risk is direction-of-travel: if a future plugin author or workflow points a *mutating* tool at `executeAppTool` (e.g. for performance, or because the in-process path is "obviously simpler"), the UI silently stops reacting to that mutation.

**Direction**: Either delete `executeAppTool` and route ambient context through a dedicated read-only API (resolves with C-1 option (a)), or add the broadcast unconditionally to `executeAppTool` (resolves with C-1 option (b); ambient-context calls would broadcast harmlessly since the renderer debounces and skips when state hasn't changed). Either way the "defined but doesn't broadcast" middle state should not persist long-term.

**✅ Resolved** — Co-resolves with C-1 (b). `executeAppTool` now invokes `broadcastMutation('tool-executed', {action, result, timestamp})` from the shared `mutation-broadcaster` after every call. Read-only ambient inspections also broadcast; the renderer's 500ms debounce + bulk-generating guard make those no-ops in practice. The "defined but doesn't broadcast" middle state is gone — there is one broadcast contract for every path through `ToolRegistry.execute()`.

### 2.5 Cross-cutting themes

Two patterns repeated across the concerns. Both are now retired:

1. **Duplication where there should be a single source of truth.** Truncation collapsed into `shared/utils/operation-result-truncate.ts` (C-4). Param normalization collapsed into the registry — aliases + type coercion at one boundary (C-6). Remediation copy collapsed into `remediation-strings.ts` (C-11). Prereq declarations collapsed into `prereq-helpers.ts` (C-13). Future "we have two of X" smells should add a parity test before doing anything else.

2. **Architectural decisions deferred.** All three picked a direction: C-1 wired the broadcast into both paths via a shared module (option b safety belt); C-2 added `sas_wait_for_job` as an MCP primitive for jobId parity; C-14 co-resolved with C-1's broadcast. The "both shapes exist" anti-pattern is gone — each surface has one contract.

### 2.6 Residual follow-ups (post-resolution)

These were intentionally out of scope for the concern-resolution batch. Four have shipped; one is user-gated:

- **EntityResolver telemetry sink** (post-C-10). ✅ **Shipped** — `setResolutionTelemetryListener` is now wired in `main/index.ts` to `logMetricsEvent('entity_resolution', …)`. Sampled resolutions surface in `main.log` under `[MetricsEvent]`. Grep for `status='ambiguous'` or `status='not_found'` to find selectors the deterministic scoring missed; that's the seam for the next weight-tuning pass.
- **Cross-repo truncation parity test** (post-C-4). ✅ **Shipped** — `src/shared/utils/__fixtures__/truncate-parity-cases.json` is the shared fixture. The sas-app side runs `src/shared/utils/__tests__/truncate-parity.test.ts`; the chat-plugin side runs `sas-chat-plugin/src/__tests__/truncate-parity.test.ts` (resolves the fixture via monorepo-relative path; skips cleanly if the chat-plugin is checked out standalone). Either implementation drifting trips one of the suites.
- **Mutation-seq invalidation for ambient cache** (post-C-5). ✅ **Shipped** — Plugin SDK bumped to **2.6.0**; `PluginHost.getMutationSeq()` returns a monotonic counter incremented on every `broadcastMutation` call. `sas-chat-plugin/src/panel-tools.ts:buildAmbientContext` keys its cache on `(activeSceneId, mutationSeq)` first and falls back to the 5s TTL when the host predates SDK 2.6. Cache invalidates immediately on any state mutation instead of waiting up to 5s.
- **CLI manifest auto-refresh on stale** (post-C-3). ✅ **Shipped** — Auto-refresh is now the default behavior; the legacy `SAS_AUTO_REFRESH=1` env flag becomes a no-op alias. New `SAS_NO_AUTO_REFRESH=1` opt-out preserves warn-only mode for users who'd rather refresh explicitly. Aligns with npm / brew / gh — a stale cache fixes itself on the next invocation with a one-line stderr notice.
- **Errantry baseline re-run** (post-C-2 / C-6 / C-12). ✅ **Done** — full CLI + PI runs captured 2026-05-17 (the runs that later served as `before-parity-program.json`), with fresh full baselines again 2026-07-02. The step-by-step procedure doc (`docs/errantry-arch-rewrite-rerun.md`) was removed 2026-07-19 (in git history).

---

## Appendix: source-of-truth file index

Paths under `sas-app/` are this repo. `sas-chat-plugin/` and `sas-cli/` are sibling repos at `sas-platform/` root (`sas-chat-plugin` is a git submodule per `.gitmodules`; `sas-cli` is a sibling working copy).

| Layer | File |
|------|------|
| Chat-plugin agent loop | `sas-chat-plugin/src/agent-loop.ts` (sibling repo, submodule) |
| Chat-plugin tool surface | `sas-chat-plugin/src/panel-tools.ts` |
| Chat-plugin subprocess exec | `sas-chat-plugin/src/sas-tool-handler.ts` |
| pi-ai loader shim | `src/main/services/pi-ai-loader.ts` |
| Gateway client (Gemini) | `src/main/services/gateway-client.ts` |
| Chat-plugin host | `src/main/services/plugin-host-impl.ts` |
| Chat-plugin IPC bridge | `src/main/ipc-chat-plugin.ts` |
| Mutation broadcast listener | `src/renderer/components/LoopWorkstation.tsx` |
| CLI entry | `sas-cli/src/index.ts` (sibling repo, not under sas-app) |
| CLI commands | `sas-cli/src/commands/` |
| CLI HTTP client | `sas-cli/src/client.ts` |
| CLI auto-routing | `sas-cli/src/generated-commands.ts`, `sas-cli/src/commands/actions.ts` |
| CLI output formatter | `sas-cli/src/output.ts` |
| HTTP API server | `src/main/api-server.ts` |
| MCP server | `src/main/mcp-server.ts` |
| ToolRegistry | `src/main/services/tool-registry.ts` |
| Tool registration | `src/main/tools/register-all-tools.ts` |
| Tool surface parity test | `src/main/__tests__/tool-surface-parity.test.ts` |
| EntityResolver | `src/main/services/entity-resolver.ts` |
| EntityResolver vocab | `src/main/services/entity-resolver-tokens.ts` |
| Prerequisite helpers | `src/main/tools/lib/prerequisites.ts` |
| Prereq AST output | `src/main/services/prerequisite-graph.generated.ts` |
| Prereq AST generator | `scripts/generate-prereq-graph.ts` |
| Remediation factory | `src/main/services/next-steps-engine.ts` |
| OperationResult types | `src/shared/types/tool-result.ts` |
| Consent gate | `src/main/services/agent-consent.ts` |
| fs tools | `src/main/tools/fs-tools.ts` |
| shell tool | `src/main/tools/shell-tools.ts` |
| Skill loader | `src/main/services/skill-loader.ts` |
| Plugin skill handlers | `src/main/services/plugin-skill-handlers.ts` |
| Errantry CLI suite | `errantry-tests/` |
| Errantry PI suite | `errantry-tests-pi/` |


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
