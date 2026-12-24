# `sas` — in-tree CLI build

> **Two `sas` entrypoints exist in this repository:**
> 1. **In-tree `sas-app` CLI (linked here):** `sas-app/cli/sas.ts` → `sas-app/dist/cli/sas.js`, mapped by `sas-app/package.json` (`"bin": { "sas": "./dist/cli/sas.js" }`) and built with `npm run build:cli` (or `npm run build:cli && npm link`). This is the binary used by Errantry tests, `/usr/local/bin/sas`, and `host.getCliPaths()`.
> 2. **Standalone `sas-cli`:** [`../../sas-cli/`](../../sas-cli/) (`../../sas-cli/README.md`), built separately (`sas-cli/dist/index.js`). It uses different command grammar (`sas run ... -p ...`, `sas plan`, bare `key=value`, `--host`/`--port`/`--json`) and human output by default.
>
> The linked `sas` also runs the forms that a tool's `cli.examples` and the app's next steps are written in: `sas run <action> -p key=value`, a tool by its words (`sas scene create "Verse"`), and `--json-body '{…}'`. `--host`, `--port` and bare `key=value` belong to `sas-cli` only.

## Quickstart for the linked `sas-app` CLI (`dist/cli/sas.js`)

The linked `sas` CLI is an HTTP client for a **running Signals & Sorcery Electron app** API server (default `http://127.0.0.1:7655`; it does not run standalone offline against the engine).

### Start and quit

```bash
sas start --no-window   # macOS, Windows, Linux: no window, no Dock icon, no dialog; returns when the engine answers
sas start               # Studio as from its icon
sas quit                # the same as Quit in the menu; returns when it is gone
```

Without a window, what needs a person's approval is refused at once and says so. The sound goes to the output device on
macOS and Windows and nowhere on Linux; `SAS_SERVER_AUDIO=device` or `=none` says otherwise. The installed `sas` knows
its Studio; from a source tree name the program with `--app` or `SAS_APP`.

### The command itself, on Linux

The `.deb` package puts `sas` in `/usr/bin`, and takes it away when it is removed. The AppImage does not bring it.

### The command itself, on Windows

```bat
sas command add      # Studio's folder "bin" on your own PATH; open a new console afterwards
sas command remove   # off it again; uninstalling Studio does the same
sas command status   # {"installed":true,"command":"C:\\...\\bin\\sas.cmd","hiddenBy":null}
```

The first-run wizard and Settings > Developer Tools do the same. Without a window, start it once by its full path:
`"<Studio's folder>\bin\sas.cmd" command add`. No admin rights are needed. `hiddenBy` names another
program's `sas` that stands before it on the PATH.

### Global flags & `--api` override

- `--api <url>` (or `SAS_API_URL=<url>`) — override API base URL (default `http://127.0.0.1:7655`)
- `--pretty` — pretty-print JSON output (default is compact JSON)
- `--quiet` — Suppresses unknown-flag warnings and some error messages on stderr. Successful commands still write their results to stdout.
- `--json '{…}'` — the parameters as JSON; `--json @plan.json` reads them from a file and `--json -` from what is piped in
- Parameter flags use `--kebab-case value` (a list or an object as JSON; camelCased before dispatch, e.g. `--deck-id loop-a` → `deckId`, `--from-seconds 12` → `fromSeconds`).

```bash
# Verify the running app API is reachable (custom port via --api)
sas --api http://127.0.0.1:7655 health

# Curated default actions (excludes deferLoading: true tools)
sas --api http://127.0.0.1:7655 list-actions
```

How a command ends: `0` done; `1` refused, failed or not reached, also for a plan that is not valid and a job that failed or
was cancelled; `2` the parameters were not understood and nothing was run; `4` the time of `jobs wait` is over and the job
still runs.

```bash
# A plan, from the command that makes it to the one that applies it
sas plan create --intent "a lo-fi beat" | sas apply --json -
sas validate --json @plan.json && sas apply --json @plan.json

# Only the events with this in their name
sas events stream --filter track:created
```

### Deferred tool discovery (`tool_search`)

Tools marked `deferLoading: true` (including `project_create_new_engine`, `project_open`, `arrangement_play`, and `export_audio`) are omitted from `list-actions` by default. Discover them with `tool_search` and invoke any returned tool name directly with `--flag value`:

```bash
sas --api http://127.0.0.1:7655 tool_search --query "project"
sas --api http://127.0.0.1:7655 tool_search --query "deck"
```

### Verified create / open / playback / async export examples

```bash
# Create & open a core .sasproject
sas --api http://127.0.0.1:7655 project_create_new_engine --name "Trial"
sas --api http://127.0.0.1:7655 project_open --path "/path/to/MySet.sasproject"

# Playback (note: arrangement_play hands output to the arrangement and stops composition decks)
sas --api http://127.0.0.1:7655 deck_play --deck-id loop-a
sas --api http://127.0.0.1:7655 arrangement_play --from-seconds 12

# Async export (manifestAsyncJob: true, irreversible: true; gated by user approval for agent calls)
sas --api http://127.0.0.1:7655 export_audio --path "/path/to/out.wav"
sas --api http://127.0.0.1:7655 jobs list
sas --api http://127.0.0.1:7655 jobs get job-mock-1
sas --api http://127.0.0.1:7655 jobs wait job-mock-1 --timeout 5000
```

The arrangement as one file for the song player (`.sasplay`), like a song published on the Web:

```bash
sas arrangement export --outputs '["sasplay"]' --path "/path/to/folder"
```

`export_audio` queues a background job (`{ jobId, status: "queued" }`) and writes outside the app sandbox; inspect or wait on jobs with `sas jobs list`, `sas jobs get <id>`, `sas jobs wait <id>`, or `sas jobs cancel <id>`.

---

This directory hosts the **in-tree CLI build** that ships inside the
`sas-app` package. It is bin-mapped from
`sas-app/package.json` and produced by:

```bash
npm run build:cli   # → dist/cli/sas.js (executable)
```

It is the binary the **Errantry test harness** picks up via
`npm run build:cli && npm link`.

For architectural context on the planning system and prerequisite graph in the standalone [`sas-cli`](../../sas-cli/) package, see [`../../sas-cli/README.md`](../../sas-cli/README.md) (keeping in mind that standalone `sas-cli` flags and subcommands differ from `dist/cli/sas.js` as documented above).

## One CLI (chat-to-DAW M0, S-392): why this directory still exists

The design deletes this directory once `sas-cli` (generated from the tool manifest, `ToolDefinition.cli`) is the
only `sas`. S-392 did the generator side (the manifest's `readOnly` / `consentClass` / `asyncJob` in generated help;
`sas runs …` / `sas skill …` from `cli.command`; `SAS_RUN_ID` → `X-SAS-Run-Id` in both binaries) and left the deletion,
because these still need the in-tree build (`dist/cli/sas.js`):

- `src/main/ipc-cli-install.ts` (`resolveInstallParams`) + `src/main/services/cli-installer.ts`: the installed
  `/usr/local/bin/sas` wrapper runs `dist/cli/sas.js` via `ELECTRON_RUN_AS_NODE`. Shipping `sas-cli` instead needs it
  bundled into the app (a `file:` dependency or a build step + `build.files` / `asarUnpack` + its axios / commander /
  eventsource runtime deps) — a packaging change and an `npm install`.
- `host.getCliPaths()` (`src/main/services/plugin-host-mixins/host-services.ts`, SDK `plugin-sdk.types.ts`): returns
  `dist/cli/sas.js`; `sas-chat-plugin` spawns it for its `SAS_CHAT_TOOL_TRANSPORT=cli` rollback.
- Errantry's CLI suite (`errantry-tests/helpers/cli.ts`) drives `dist/cli/sas.js`; its scenarios and baselines use
  this binary's grammar (`sas <action> --flag value`, compact JSON by default). `sas-cli` prints human output unless
  `--json` and parses flags differently, so a switch re-baselines Errantry (real tokens: Steve's word).
- `package.json`: `bin.sas`, `build` / `build:cli`, `build.files` `dist/cli/**/*`; `tsconfig.cli.json`;
  `scripts/make-executable.js`.
- Docs: this README, `README.md` (CLI install section), `errantry-tests/README.md`, `errantry-tests-pi/README.md`,
  the docs site (`src/automation/{for-agents,cli-reference,README}.md`), the `tool-authoring` / `build-release` skills.
