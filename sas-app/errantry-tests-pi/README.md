# Errantry-PI — agent-surface usability tests for the chat-plugin

Agent-surface usability tests for Signals & Sorcery's **chat-plugin** (`sas-chat-plugin/`). Drives the chat-plugin's PI agent (Gemini-driven `AgentLoop`) directly through the bridge's `/errantry/chat` endpoint and asserts on the resulting `AgentLoopEvent` stream + DB state.

See also: [`../errantry-tests/README.md`](../errantry-tests/README.md) — the CLI-surface equivalent. The two suites cover the same ToolRegistry from opposite directions; both ride the same friction-reduction loop.

## What this suite answers (and what it doesn't)

| Suite | Surface | Driver | Friction signal |
|-------|---------|--------|-----------------|
| `errantry-tests/` | `sas` CLI subprocess | OpenAI `gpt-4o-mini` (probe agent) | CLI text — `--help`, argv parser, "did you mean" |
| **`errantry-tests-pi/`** *(this suite)* | chat-plugin's `AgentLoop` | Gemini (the chat-plugin itself) | Tool descriptions + `OperationResult` envelopes |

Both surfaces converge at `ToolRegistry.execute()`, so most tool-level work (error envelopes, EntityResolver clarifications) shows up on both. The CLI-shaped surface (help text, argv coercion) is exercised only by `errantry-tests/`; the chat-plugin's agent loop (tool-schema descriptions, `ask_user` flow, `iterationLimitHit` behavior) is exercised only by this suite.

## Critical rule — DOES NOT run with `npm test`

These tests cost real Gemini tokens and need a running Electron app + bridge. Like the CLI suite, they are deliberately excluded from `npm test`. Never plumb them into the default test path.

## Architecture

```
Test → POST /errantry/chat → onChat handler → ChatPanelPlugin.chat()
                                                  ↓
                                              AgentLoop.run() (Gemini)
                                                  ↓
                                              ToolRegistry.execute()
                                                  ↓
                                              tool result envelope back up
```

There is **no outer test LLM**. The chat-plugin IS the agent under test. Tests just feed it a natural-language message and inspect the `{ text, events, iterations, iterationLimitHit }` payload that comes back.

## Suite organization (41 specs)

32 specs share a name with an `errantry-tests/` suite; the other 9 exist only here, and 2 CLI suites have no chat port. Each port replaces the CLI-suite's `errantry.run({ surface: 'cli', goal })` with `pi.run({ message })` and seeds via direct API calls (the `seed` fixture).

### Tier 0 — wiring (no LLM, free)

| Spec | What it checks |
|------|----------------|
| `00-wiring-smoke.spec.ts` | bridge health, chat-plugin smoke check, `/api/v1/actions?scope=scene` reachable + non-empty |

### Tier 1 — single-action specs

`scene-crud`, `track-crud`, `track-mixer`, `transport`, `inspect`, `history-undo`, `project-lifecycle`, `audio-routing`, `deck-control`, `fx-rack-edit`, `plugin-discovery`, `transition-crud`, `midi-generation`, `rendering`, `plan-flow`

### Tier 2 — error / context / discovery

`error-recovery`, `tool-discovery`, `deck-error`, `fx-error-recovery`, `transition-edge-cases`, `entity-disambiguation`

### Tier 3 — composite multi-step

`composite-build-drum-kit`, `composite-full-loop`, `composite-scene-recipes`, `composite-transition`, `composite-natural-refs`, `creative-composites`, `iterative-revision`

## Prerequisites

1. Same boot as the CLI suite — both bridge routes get installed together.
   **Include `ERRANTRY_AUTO_CONSENT=1`**: without it every consent-gated spec
   (capability-fs-shell, approval-gate) stalls the full 120s consent timeout
   on a dialog no one can answer, then fails as an *environment* failure that
   reads exactly like agent friction:
   ```bash
   ERRANTRY_TEST=1 ERRANTRY_AUTO_CONSENT=1 ENABLE_TEST_SERVER=true npm run electron:dev
   ```
2. Gemini auth — the chat-plugin reads Clerk JWT from `~/.signals-and-sorcery/`. The same auth that lets the in-app chat panel work covers this suite. (No `OPENAI_API_KEY` required — that's the CLI-suite probe agent.)
3. Optional: `SAS_API_URL` env override if the API server runs on a non-default port (defaults to `http://127.0.0.1:7655`).

## Run

In **terminal 1** — boot S&S with the Errantry bridge enabled:

```bash
ERRANTRY_TEST=1 ENABLE_TEST_SERVER=true npm run electron:dev
```

In **terminal 2** — the test runner:

```bash
# wiring smoke (no LLM, free, always run first)
npm run test:errantry-pi:smoke

# full suite (~$0.05–$0.15 in Gemini tokens; varies by composite count)
npm run test:errantry-pi

# Playwright UI mode for debugging
npm run test:errantry-pi:ui

# single suite
npx playwright test --config=errantry-tests-pi/playwright.errantry-pi.config.ts scene-crud

# single test
npx playwright test --config=errantry-tests-pi/playwright.errantry-pi.config.ts \
  -g "agent creates a scene called Verse"

# tier 3 only (the headline composite tests)
npx playwright test --config=errantry-tests-pi/playwright.errantry-pi.config.ts composite-
```

### Preflight (automatic)

Every run except `test:errantry-pi:smoke` starts with a preflight
(`global-setup.ts`): bridge health → app smoke checks → ONE no-tool probe
through AgentLoop → gateway → Gemini. If the agent leg is dead (Clerk logged
out, gateway down, pi-ai load failure), the run aborts in seconds with a
targeted diagnosis instead of burning ~10 minutes producing 120 opaque
failures (the 2026-07-02/03 incident). Skip manually with
`ERRANTRY_PI_SKIP_PREFLIGHT=1` — the smoke script sets it because the wiring
tier is deliberately LLM-free and must stay runnable when the LLM leg is down.

### Fresh-project guarantee (live dev sessions)

Running this suite against a live dev session must never leave your own
project polluted or hijacked:

- Every spec binds a throwaway `errantry-blank-*` project (`beforeEach`);
  the preflight probe mounts one too, so **no LLM turn ever runs inside the
  project you had open** (probes used to converse in it).
- At suite end, `global-teardown.ts` POSTs `/errantry/restore` and the app
  switches back to the project bound before the first fixture mount
  (captured in `src/main/index.ts`). Before this existed, fixture cleanup
  left the app silently rebound to an arbitrary project — which looks
  exactly like "scenes appeared in my open project".
- If a run is killed before teardown (Ctrl-C mid-suite), restore by hand:
  `curl -X POST http://127.0.0.1:7656/errantry/restore` — or just reopen
  your project from the app.

### Token budget — the full suite does NOT fit in one day (read this first)

The gateway enforces a **per-user daily token budget**, and a full 120-spec
run costs more than one day of it. Observed twice (2026-07-02/03 and again
2026-07-26): the run measures normally for ~15–20 specs, exhausts the budget
mid-suite, and then *every remaining spec fails in ~1 second* with a 429.
Those instant failures look identical to a dead LLM leg — they are not agent
friction, and a baseline written from that run is worthless (the validity
gate stamps it `valid: false` and refuses to update `latest.json`).

Practical strategies:

- **Run by tier across sessions** — Tier 1 single-action specs one day, Tier 3
  composites another. Composites (compose_scene → per-track MIDI) are the
  expensive ones by an order of magnitude.
- **Run a subset while iterating**: `npx playwright test --config=… <spec-name>`.
- **Use a dedicated test account** so suite runs never compete with real
  session work for the same budget.
- The preflight probe classifies quota rejection explicitly and aborts with
  the reset guidance instead of letting a doomed run start.

Budget resets at **UTC midnight**.

## Friction metrics

Same headline metric (`frictionScore`) as the CLI suite, with two field renames specific to the PI surface:

| CLI metric | PI metric | Definition |
|------------|-----------|------------|
| `turns` | **`iterations`** | `AgentLoopResult.iterations` — number of LLM round-trips |
| `toolCalls` | `toolCalls` | count of `tool_call_start` events |
| `helpInvocations` | **`clarificationsRequested`** | count of `tool_call_start` where `toolName === 'ask_user'` (PI has no `--help`; `ask_user` is its only "I'm stuck" affordance) |
| `errorsEncountered` | `errorsEncountered` | count of `tool_call_done` with `result.success === false` |
| `errorsRecovered` | `errorsRecovered` | errors counted as recovered if a later tool succeeded |
| `completedSubgoals` | `completedSubgoals` | `max(1, successfulToolCalls)` |
| `frictionScore` | `frictionScore` | `max(0, (errors - recovered) / completedSubgoals)` |

Per-run baselines land in `errantry-tests-pi/baselines/` as `<timestamp>.json` and `latest.json`.

Two gates protect `latest.json` (the diff workflow's reference point):

- **Partial-run floor** — runs under 20 tests (smoke, single-spec) never update it.
- **Validity gate** (`reporters/baseline-validity.ts`) — a full run where fewer
  than half the tests recorded ≥1 agent iteration is an infrastructure failure
  (dead LLM leg), not a friction measurement. The stamped file is written with
  `"valid": false` + `invalidReason` so forensics see the verdict on its face,
  and `latest.json` is left untouched.

## Friction-reduction loop

Same workflow as the CLI suite — different inputs to tune:

```bash
# 1. Establish a baseline
npm run test:errantry-pi
cp errantry-tests-pi/baselines/latest.json errantry-tests-pi/baselines/before.json

# 2. Edit one of:
#    - Tool descriptions in src/main/tools/*.ts (the chat-plugin agent sees these
#      verbatim via host.listAppTools → toFunctionDeclaration in panel-tools.ts)
#    - Error envelopes / suggestions in tool handlers (OperationResult)
#    - The ask_user tool description in sas-chat-plugin/src/panel-tools.ts:164
#    - The chat-plugin's system prompt in sas-chat-plugin/src/constants.ts
#    - PROJECT_SCOPE_OVERRIDES / AUTO_BIND_SCENE_ID in
#      src/main/tools/register-all-tools.ts (changes what PI's scene-scope
#      surface sees)

# 3. Re-run and diff
npm run test:errantry-pi
npm run test:errantry-pi:diff -- \
  errantry-tests-pi/baselines/before.json \
  errantry-tests-pi/baselines/latest.json
```

Negative friction deltas = the chat-plugin's tool surface got more legible. 🟢 / 🔴 emoji flag improvements / regressions per test.

**Pairing with the CLI suite:** changes that affect tool descriptions or error envelopes (i.e. anything inside `src/main/tools/*` or `ToolRegistry`) impact **both** surfaces — run both diffs. Changes inside `sas-cli/src/commands/*` or `sas-chat-plugin/` are surface-specific.

## Reading a failure

When a Tier-3 composite fails or a metric spikes:

1. Open the HTML report: `errantry-tests-pi/.report/index.html`.
2. The failing test's annotation includes the full `events` array. Look at the last few `tool_call_*` events.
3. Map a high `clarificationsRequested` count or repeated `tool_call_done.result.success: false` events back to:
   - The **tool description** (the LLM saw it as a function declaration — was it clear?)
   - The **error envelope** (did `OperationResult.suggestion` point at the right next tool?)
   - The **EntityResolver** (was the user's selector winnable? See `entity-disambiguation.spec.ts` for the contract).
4. For `iterationLimitHit: true`, PI ran out of turns. Usually means it got stuck in a clarify-retry loop — fix the upstream suggestion text.

## Cost

Roughly:
- Smoke: free
- Full suite: ~$0.05–$0.15 in Gemini tokens (varies by composite count and revision flake-retries).
- A single composite-full-loop run can spend $0.02 on its own.

Run before/after **any** change to:
- Tool descriptions in `src/main/tools/*`
- Error envelopes / `OperationResult` shapes
- The `ask_user` tool in `sas-chat-plugin/src/panel-tools.ts`
- `DEFAULT_SYSTEM_PROMPT` in `sas-chat-plugin/src/constants.ts`
- `PROJECT_SCOPE_OVERRIDES` / `AUTO_BIND_SCENE_ID` in `src/main/tools/register-all-tools.ts`

## Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| `Errantry bridge unreachable at http://127.0.0.1:7656` | S&S not running with `ERRANTRY_TEST=1` | Restart S&S with the env var |
| `[seed] /api/v1/execute → HTTP 404` | API server not running on port 7655 | Confirm `ENABLE_TEST_SERVER=true` is set on boot |
| `chatPlugin: false` in `/errantry/smoke` | chat-plugin not registered | Check `src/plugins/index.ts` activation; confirm `npm run build:cli && npm link` if needed |
| Many tests fail with the same tool-not-found error | The tool name in the test doesn't match registry | Confirm action names via `grep -rn "name:" src/main/tools/` |
| Composite tests timeout | Iteration cap hit | Bump `timeoutMs` in `pi.run()` or `timeout` in `playwright.errantry-pi.config.ts` |
| `clarificationsRequested` count surprisingly high | Tool description ambiguous to Gemini | Tune the description in the tool definition; re-run diff |

## CI

Not yet wired — like the CLI suite, these tests cost money and need an Electron app. The friction-reduction loop is intended to be run locally before merging any tool-description or error-envelope change.
