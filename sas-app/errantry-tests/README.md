# Errantry test suite for the `sas` CLI

Agent-CLI usability tests for Signals & Sorcery. Drives an LLM (default `gpt-4o-mini`) through the `sas` CLI using only `--help`, error messages, and discovery commands — then asserts the resulting state in the app's DB.

Built on **[Errantry](https://github.com/shiehn/Errantry)** (`@errantry/core` + bundled Playwright fixtures in `helpers/`).

**See also: [`../errantry-tests-pi/README.md`](../errantry-tests-pi/README.md)** — the sibling suite that exercises the same `ToolRegistry` from the chat-plugin's in-process PI agent. Both suites ride the same friction-reduction loop; this one measures CLI-text legibility, the PI one measures tool-description/error-envelope legibility. Tool-level changes (descriptions, error envelopes) should be diff'd in **both**.

## What this suite answers (and what it doesn't)

| Test layer | Question it answers | Method |
|------------|---------------------|--------|
| `cli/__tests__/sas.test.ts` | Does CLI dispatch parse args + format output? | Jest, in-process, mocked ApiClient |
| `src/__tests__/integration/cli-end-to-end.test.ts` | Does the built `sas` binary handle exit codes / JSON / remediation envelopes? | Jest, real subprocess vs mocked ToolRegistry |
| `tests/e2e-electron/cli-ui-parity/*.spec.ts` | Does each tool's CLI invocation produce the same UI state as direct invocation? | Playwright Electron, real engine, `cli.execute(toolName, args)` |
| **`errantry-tests/`** *(this suite)* | Can an LLM **discover** how to use the CLI from `--help` and errors alone? | Playwright + OpenAI, real CLI as black-box subprocess |

The other layers verify **the CLI works correctly when called correctly**. This suite verifies **the CLI is legible enough that an agent can call it correctly without docs**. They are intentionally separate — a parity test passing while an Errantry test fails means the tool works but agents can't find it. That's the exact signal you want preserved.

## Suite layout

The suite is organized into three tiers — single-action, per-area, and composite — to surface failures at the right granularity.

### Tier 0 — wiring (no LLM, free)

| Spec | Tests | Purpose |
|------|------:|---------|
| `00-wiring-smoke.spec.ts` | 5 | Bridge health, `sas --help` responds, DB query guard. **Always run first.** |

### Tier 1 — single-action specs (one CLI surface per spec)

| Spec | Tests | Surface |
|------|------:|---------|
| `scene-crud.spec.ts` | 5 | scene create / create-with-bars / list / rename / delete |
| `track-crud.spec.ts` | 3 | track add / list / delete |
| `track-mixer.spec.ts` | 3 | mute / volume / solo |
| `transport.spec.ts` | 2 | BPM / stop |
| `project-lifecycle.spec.ts` | 2 | status / save |
| `inspect.spec.ts` | 2 | active scene / list scenes via inspect |
| `history-undo.spec.ts` | 1 | mutate → undo |
| `midi-generation.spec.ts` | 2 | drum pattern / bassline |
| `rendering.spec.ts` | 2 | preview render / report path |
| `plan-flow.spec.ts` | 2 | plan → validate → apply / revise on validation error |

### Tier 2 — context & error specs (does the CLI guide recovery?)

| Spec | Tests | Surface |
|------|------:|---------|
| `error-recovery.spec.ts` | 3 | missing arg / unknown subcommand / no project bound |
| `tool-discovery.spec.ts` | 3 | tool_search / list-inspect / render-from-generic-ask |

### Tier 3 — composite multi-step ("graph-action") specs

These are the headline tests. Each goal forces the agent to chain multiple CLI surfaces — verify state, mutate, verify again, mutate dependent state. Failures here usually mean one of the upstream surfaces leaks too little context (track IDs not exposed in list output, scene IDs not returned from create, etc.). **Read the trace closely on failures.**

| Spec | Tests | Graph |
|------|------:|-------|
| `composite-build-drum-kit.spec.ts` | 2 | scene → 4 tracks → patterns |
| `composite-transition.spec.ts` | 2 | 2 scenes → transition → render |
| `composite-full-loop.spec.ts` | 2 | BPM → tracks → patterns → save → revise |
| `composite-scene-recipes.spec.ts` | 6 | natural-language scene archetypes (kick+bass+snare, ambient pad+lead, DnB kit, lo-fi, full band, percussion-only) |
| `composite-natural-refs.spec.ts` | 5 | cross-scene name/role refs ("mute the bass in the techno scene", "regenerate bass midi in techno") — measures cost of navigating away from the active scene |
| `creative-composites.spec.ts` | 5 | Phase 5C shortcut discoverability (`sas make beat`, `sas revise track`, `sas revise scene`, `sas summarize project`) |
| `iterative-revision.spec.ts` | 5 | seeded state → comparative revision (double BPM, drop snare, swap kick→hihat, extend bars, copy scene) |

**Total: ~55 tests across 20 specs.**

## Prerequisites

1. **OpenAI API key** in your shell:
   ```bash
   export OPENAI_API_KEY=sk-...
   ```
2. **`sas` binary on PATH** (or built into `dist/cli/`):
   ```bash
   npm run build:cli && npm link
   ```
3. **A blank-project fixture** — run the bootstrap helper:
   ```bash
   npm run test:errantry:setup                      # walk-through if missing
   npm run test:errantry:setup -- --copy <path>     # copy an existing .sasproj
   ```

## Run

In **terminal 1** — boot S&S with the Errantry bridge enabled:

```bash
ERRANTRY_TEST=1 ENABLE_TEST_SERVER=true npm run electron:dev
```

In **terminal 2** — the test runner:

```bash
# wiring smoke (no LLM, free, always run first)
npm run test:errantry:smoke

# full suite (~$0.10 in OpenAI tokens)
npm run test:errantry

# Playwright UI mode for debugging
npm run test:errantry:ui

# single suite
npx playwright test --config=errantry-tests/playwright.errantry.config.ts scene-crud

# single test
npx playwright test --config=errantry-tests/playwright.errantry.config.ts \
  -g "agent creates a scene called Verse"

# tier 3 only (the headline composite tests)
npx playwright test --config=errantry-tests/playwright.errantry.config.ts composite-
```

## Baselines and A/B testing help text

Every run writes per-test metrics to `errantry-tests/baselines/`:
- `<timestamp>.json` — full snapshot
- `latest.json` — copy of the same, **only when the run qualifies**: runs under
  20 tests (spot-runs) never update it, and a full run where fewer than half
  the tests recorded ≥1 agent turn is stamped `"valid": false` (infrastructure
  failure — dead probe LLM / missing `sas` binary — not a friction
  measurement; see `reporters/baseline-validity.ts`) and leaves `latest.json`
  untouched.

**Fresh-project guarantee**: specs bind throwaway `errantry-*` fixture projects, and suite-level teardown (`global-teardown.ts` → `POST /errantry/restore`) switches the app back to the project you had open before the run — a killed run can be restored by hand with `curl -X POST http://127.0.0.1:7656/errantry/restore`.

The metrics reporter aggregates `turns`, `errorsEncountered`, `helpInvocations`, and `frictionScore` per test. The intended workflow:

```bash
# 1. Establish a baseline
npm run test:errantry
cp errantry-tests/baselines/latest.json errantry-tests/baselines/before.json

# 2. Edit help text or error messages in sas-cli/src/commands/*
npm run build:cli

# 3. Re-run and diff
npm run test:errantry
npm run test:errantry:diff -- \
  errantry-tests/baselines/before.json \
  errantry-tests/baselines/latest.json
```

The diff prints a markdown table — negative friction deltas mean your change improved agent legibility. 🟢 / 🔴 emoji flag improvements / regressions per test.

Baselines are gitignored by default. Check in named baselines (e.g. `baselines/before-help-rewrite.json`) when you want a long-lived reference point.

## Reading a failure

When a Tier-3 composite fails, the friction lives in one specific upstream surface. The Playwright trace tells you which:

1. Open the HTML report: `errantry-tests/.report/index.html`
2. For a failed test, look at the agent's last few bash invocations
3. Identify the pivot — usually a `--help` call, an error, then a sideways attempt
4. Map back to which CLI command's help/error needed to be more specific

Example: if the agent runs `sas track add ...` then `sas track list` and the list output doesn't show track IDs — the next mutation will fail because the agent has no ID to reference. Fix is in `sas-cli/src/commands/track.ts` (`printTable` columns).

## Cost

Roughly:
- gpt-4o-mini: ~$0.001/scenario × 50 scenarios ≈ **$0.05/run**
- gpt-4o (override): ~10× that, but useful when mini fails to navigate

Run the full suite **before/after** any change to `sas-cli/src/commands/*` help text or error messages — that's the workflow Errantry exists to support.

## Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| `Errantry bridge unreachable at http://127.0.0.1:7656` | S&S not running with `ERRANTRY_TEST=1` | Restart S&S with the env var |
| `sas CLI binary not found` | CLI not built or linked | `npm run build:cli && npm link` |
| `Errantry fixture not found: ...blank-project.sasproj` | No fixture staged | Create one (see Prerequisites) |
| `dbQuery → 501` | Bridge install missing `db` handle | Check `src/main/index.ts` install call |
| Many tests fail with same DB error | Stale binary in `resources/` | `npm run build:native:engine` |
| Composite tests time out | Bundle taking too long | Bump `timeout` in `playwright.errantry.config.ts` |

## CI

Not yet wired — these tests cost real money and need a running Electron app. We'll add a budget guard at the runner level and a headless app harness before opting into CI. Until then, run locally before merging changes that touch CLI surface or error messages.
