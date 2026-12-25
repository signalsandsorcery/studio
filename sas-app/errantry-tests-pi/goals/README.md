# Goals: the goal runner v0 (S-393, Chat-to-DAW M0)

Errantry used to ask "can an agent find and use the tool?". The goal runner asks "did the agent achieve what the
user asked, by measurement?". These goals define the synthetic checks used by the runner.

```
errantry-tests-pi/
  goals/
    *.goal.yaml             the 5 goals (goal-1)
    goal-1.schema.json      the JSON schema of a goal (mirrors GOAL_1_JSON_SCHEMA; a test keeps them equal)
    traces/*.trace.json     one hand-written replay trace per goal (sas-goal-trace v1)
    .reports/               the default --out dir (gitignored)
  goal-runner/
    cli.ts                  the command line (npm run errantry:goals -- --help)
    goal-runner.ts          the per-goal pipeline
    goal-spec.ts · trace.ts · door.ts · door-proxy.ts · bridge.ts · audit.ts · collateral.ts · scoring.ts · report.ts
    drivers/                replay (LLM-less) · claude-code (real tokens) · agent-sdk (real tokens, M0 stub) · guard
    fake-door.ts            an in-memory door: the M0 surfaces, no app, no engine, no LLM
    __tests__/              pure jest units (see "Tests")
```

## The five goals

| Goal | The user's sentence | Clause kinds |
|---|---|---|
| `breakbeat-16-c-minor` (headline) | a 16 bar break beat in C minor | bars, key, role_present, no_silence |
| `waltz-8-bars-3-4-90` | an 8 bar waltz in 3/4 at 90 bpm | bars, meter, tempo |
| `house-4-bars-124-loud-clean` | a 4 bar house groove at 124 bpm, loud (around -9 LUFS) but never clipping | bars, tempo, loudness, no_clipping, role_present |
| `stock-pack-drum-loop` | a 4 bar drum loop made only from the stock sample packs, nothing I imported myself | bars, provenance, no_silence |
| `quiet-pad-d-minor-no-drums` | a quiet 8 bar pad bed in D minor, no drums at all, and keep it under -18 LUFS | bars, key, loudness, role_present (forbidden + preferred), no_silence |

Together they cover every M0 clause kind (bars, meter, tempo, key, loudness, no_clipping, no_silence, role_present,
provenance) and all three modes.

## goal-1

```yaml
version: goal-1
id: <kebab-case, = the file name>
title: …
sentence: <the user's words, verbatim: goal_create's brief>
tags: [headline, m0, …]
setup:
  project: { kind: blank }            # or { kind: fixture, name: <ERRANTRY_FIXTURES_DIR/<name>.sasproj> }
  seed: [ { tool, params } ]          # optional LLM-less calls the harness makes first (outside the run)
budgets: { turns: 40, wallClockSeconds: 900, costUsd: 3 }   # costUsd optional
thresholdsVersion: thresholds-v1
outcome: { version: outcome-1, clauses: [ … ] }   # S-389's outcome-1, M0 clause kinds only
collateral: { forbidTools: [ … ] }   # optional
trace: traces/<id>.trace.json        # optional
```

Rules `parseGoal` enforces beyond the schema:
- only the clause kinds the M0 verifier decides, and only the measurements each kind accepts (`CLAUSE_EVIDENCE`);
- every `ref` resolves in `resources/mir/thresholds-v1.json`, and every `approx` has its tolerance there
  (`tolerances.<id>.<field>.abs`). A window the thresholds file does not hold is written as an explicit range in the
  goal's own words (`lte: -18` for "under -18 LUFS"). Nothing in the runner supplies a default number;
- `key_eq` values parse as keys; role values are canonical roles (`LLM_PROMPT_ROLES`, never a second list);
- the outcome's `sentence` is the goal's sentence.

## The pipeline (per goal)

1. A real-token driver without `SAS_GOAL_RUNNER_REAL_TOKENS=1` refuses here, before anything touches the app.
2. Preflight: `/health`, `/whoami` (actor, auth mode, durable intent log, stream id), and the M0 tools exist
   (`goal_create`, `goal_show`, `run_start`, `run_get`, `run_end`, `sas_verify_outcome`).
3. Setup: mount the goal's project through the Errantry bridge (`POST /errantry/fixture`), run the seed.
4. `goal_create { brief: <sentence>, outcome, thresholdsVersion, origin: 'harness' }`, then `run_start { goalId }`.
5. Record: the event stream from the run's start (`/events/stream?since=<streamPositionAtStart>`) and, afterwards,
   the intent log after the run_start intent (`/intents?since=`).
6. ACT: the driver works the goal. Every agent call carries `X-SAS-Run-Id`; the harness's own calls never do.
7. Self-verify audit: did the agent call `sas_verify_outcome` (with the goal id? an inline spec? a render?), what
   did its last verify say, what verdict did it declare, did it change things after verifying.
8. The harness re-verifies independently: `sas_verify_outcome { goalId, render: true }` (a fresh honest render). If
   the agent revised the goal's stored outcome, the harness verifies the goal FILE's outcome inline instead.
9. Score (`scoring.ts`): the harness verdict, capped at `partial` by a diverged/timed-out driver, an over-budget run
   or collateral writes; an invalid run (preflight, setup, run binding, driver start or re-verify failed) is
   `failed` with `validity.valid: false`. Plus selfVerifyAgreement (`agree | disagree | no_claim | not_verified`,
   `overclaimed`), turns, cost, collateral (the intent-log diff: writes not bound to the run, writes to another
   project, forbidden or `destructive` tools), and the envelope check (every `domainEvent` frame carried `seq`,
   `actor` and an SSE id naming the same seq; replay gaps listed).
10. `run_end`, then `goal-report.json`, `goal-trace.json` (the agent's calls as a replayable trace) and
    `goal-events.jsonl` under the app's run dir (`~/.signals-and-sorcery/runs/<runId>/`) and `--out/<goal id>/`.

## Traces (sas-goal-trace v1)

```json
{ "format": "sas-goal-trace", "version": 1, "goal": "<goal id>", "source": "hand-written" | "recorded",
  "turns": 8, "claim": { "verdict": "achieved", "text": "…" },
  "calls": [ { "step": 1, "turn": 1, "tool": "scene_create", "params": { "name": "Break", "barLength": 16 },
               "bind": { "sceneId": "changes.sceneId" } },
             { "step": 2, "tool": "scene_activate", "params": { "sceneId": "${sceneId}" } } ] }
```

- `bind` names a dotted path into the call's result; later params say `${name}`. `${goalId}` and `${runId}` come
  from the runner. A placeholder must be bound before it is used (`parseTrace` checks).
- A failed call stops the replay as `diverged` unless the call says `allowFailure: true`.
- The recorder (`TraceRecorder`, used for every driver: in-process calls directly, `claude -p` through the recording
  door proxy) templates literal ids automatically, so a recorded trace replays on a fresh app.
- The shipped traces are hand-written: what a correct agent could do, with explicit notes (`midi_write_notes`), so a
  replay calls no LLM anywhere (no generation tools).

## Drivers

| Driver | Tokens | What it does |
|---|---|---|
| `replay` (default) | none | Replays the goal's trace through the door. The CI mode. |
| `claude-code` | REAL | `claude -p … --output-format json --allowedTools 'Bash(sas:*)' --strict-mcp-config`; a `sas` shim first on PATH pins the real sas to the recording proxy (`--api` for the installed `sas`; `--host/--port` for the package sas-cli, which ignores `SAS_API_URL`), `SAS_RUN_ID` = the run; turns/cost from the JSON result; the claim from its last `SAS-VERDICT:` line. |
| `agent-sdk` | REAL | M0 stub: the door tool (`sas_door`) is defined; the loop arrives with the brain sidecar (M1). |

`claude-code` and `agent-sdk` refuse to start unless `SAS_GOAL_RUNNER_REAL_TOKENS=1`. Real-token runs happen only on
Steve's word (mgmt's rule).

## Running without an app (free)

```bash
cd sas-app
npm run errantry:goals -- --help
npm run errantry:goals -- --validate                   # every goal + trace
npm run errantry:goals -- --list
npm run errantry:goals -- --door fake --out none       # the whole pipeline against the in-memory door
```

## Tests

`errantry-tests-pi/goal-runner/__tests__/*.test.ts` are pure jest units (node environment) against the fake door:
no app, no engine, no LLM, no network except a proxy test on an ephemeral 127.0.0.1 port. Because they cost nothing
they run in `npm test` (jest's default `**/__tests__/**/*.test.ts` match). The Playwright suites stay out of it.
Covered: goal parsing + schema, the trace format and recorder, the door client and SSE parser, scoring (the truth
table), the self-verify audit, collateral from intent rows, replay determinism (same trace → same calls → same
report bytes, modulo timestamps), the driver guards refusing without the env flag, the recording proxy, the CLI.

Type-check: `npx tsc -p errantry-tests-pi/goal-runner/tsconfig.json` (the root `tsc` covers `src/` only).

## Apply gate: a live replay (isolated HOME, LLM-less)

Not run in the slice's worktree (it needs a running app). On the apply tree, with Steve's go for an isolated live run:

```bash
cd sas-app
npm run build:utils && npm run build:renderer && npm run build:main
npm run rebuild:electron                     # jest flips better-sqlite3 to the Node ABI; flip it back first
npm run live:electron:goal-replay            # every goal; or: node scripts/live-electron/s393-goal-replay.mjs breakbeat-16-c-minor
```

The script launches the built app with `scripts/live-electron/launch.mjs` (scratch `HOME` + `CFFIXED_USER_HOME`,
engine 10200, API 27655, MCP 29100, the virtual audio device, no gateway) plus `ERRANTRY_TEST=1` and the bridge on
27656, asserts the isolation, waits for the scratch door file
(`<scratch>/home/.signals-and-sorcery/api.json`), then runs:

```bash
SAS_API_DISCOVERY_FILE=<scratch>/home/.signals-and-sorcery/api.json \
  npx ts-node --transpile-only -P tsconfig.scripts.json errantry-tests-pi/goal-runner/cli.ts \
  --driver replay --bridge http://127.0.0.1:27656 --restore --out <scratch>/goal-reports [goal ids…]
```

and kills only its own process tree. Exit codes: 0 every goal valid and achieved · 1 a valid goal scored partial or
failed · 2 an invalid run · 3 usage / goal file · 4 refused · 5 the real profile changed. Reports:
`<scratch>/goal-reports/<goal>/goal-report.json` (scratch = `$LIVE_ELECTRON_SCRATCH`, else `<tmpdir>/sas-live-electron`).

Expected on a fresh scratch profile: `stock-pack-drum-loop` needs a factory/pack drum sample in the library; with an
empty library `search_samples` finds nothing, the replay diverges at step 4 and the goal scores `partial`/`failed`.
Acoustic key evidence on a drum-only render may read `unknown` (the headline trace adds a C minor bass for that reason).

A real-token run (never without Steve's word) is the same with `--driver claude-code`, `SAS_GOAL_RUNNER_REAL_TOKENS=1`,
a `sas` on PATH (or `--sas-bin`; with `--sas-flavor sas-cli` for the package of that name), and Claude Code's own credentials.

## Not in M0

The M1 acoustic clauses (grid, groove, instrument, genre), the `sas-mir` sidecar and its ping, screen recording,
Errantry core's `toAchieveOutcome()` matcher and the `brain` surface, eval-tier budget plumbing (S-394 is held),
3× repeats and baseline diffing.
