# `sas`, the command line of Studio

This is the `sas` that Studio installs, on the Mac, on Windows and on Linux: `cli/sas.ts`, built with
`npm run build:cli` to `dist/cli/sas.js`. The app's hints and next steps, the examples of its tools, `host.getCliPaths()`
and the tests all mean this one.

It answers in JSON, or with `--human` in text. It takes a tool by its name (`sas scene_create --name Verse`), by its words
(`sas scene create Verse`), and in the form that hints are written in (`sas run scene_create -p name=Verse`).
`sas help <action>` shows a tool's parameters and examples.

## Quickstart

`sas` is an HTTP client for a **running Signals & Sorcery Electron app** API server (default `http://127.0.0.1:7655`; it does not run standalone offline against the engine).

### Start and quit

```bash
sas start --no-window   # macOS, Windows, Linux: no window, no Dock icon, no dialog; returns when the engine answers
sas start               # Studio as from its icon
sas quit                # the same as Quit in the menu; returns when it is gone (refused while changes are not saved)
```

Without a window, what needs a person's approval is refused at once and says so. The sound goes to the output device on
macOS and Windows and nowhere on Linux; `SAS_SERVER_AUDIO=device` or `=none` says otherwise. The installed `sas` knows
its Studio; from a source tree name the program with `--app` or `SAS_APP`.

### The command itself, on Linux

The `.deb` package puts `sas` in `/usr/bin`, and takes it away when it is removed.

The AppImage is the command itself when its first word is `sas`, or when it is called through a link of that name
(`src/main/appimage-command.ts`). It needs no display and no Node.js:

```bash
./<the file>.AppImage sas status
ln -s /full/path/to/<the file>.AppImage ~/.local/bin/sas   # once; again when a new version has another file name
```

### The command itself, on Windows

```bat
sas command add      # Studio's folder "bin" on your own PATH; open a new console afterwards
sas command remove   # off it again; uninstalling Studio does the same
sas command status   # {"installed":true,"command":"C:\\...\\bin\\sas.cmd","hiddenBy":null}
```

The first-run wizard and Settings > Developer Tools do the same. Without a window, start it once by its full path:
`"<Studio's folder>\bin\sas.cmd" command add`. No admin rights are needed. `hiddenBy` names another
program's `sas` that stands before it on the PATH.

**From a program, do not start `sas.cmd`.** Windows runs a `.cmd` file through cmd, which reads the words again: with a song
called `Drum & Bass` it would run `Bass`, it replaces `%NAME%`, and it cuts a text at a line break. Start Studio's own program
instead, with the words as a list:

```python
studio = r"C:\...\Signals & Sorcery"   # the folder above "bin" in the answer of "sas command status"
subprocess.run([studio + r"\Signals & Sorcery.exe", studio + r"\resources\app.asar\dist\cli\sas.js", "health"],
               env={**os.environ, "ELECTRON_RUN_AS_NODE": "1"})
```

In Node it is the same with `spawn`, without `shell: true`. In a `.cmd` file or at a cmd prompt, give such a text with
`--json @file`.

### Global flags & `--api` override

- `--api <url>` (or `SAS_API_URL=<url>`) — override API base URL (default `http://127.0.0.1:7655`)
- `--human` — the answer as text to read, with tables, next steps and the way out of a refusal; a refusal goes to stderr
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

# Which tool the words lead to and what has to be there first; nothing is run, and it ends with 1 while something is missing
sas plan "generate a bassline" --human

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

## From a source tree

```bash
npm run build:cli   # dist/cli/sas.js
npm link            # it is `sas` on your PATH
```

It runs on Node alone, with no packages of its own. The installed command starts it with the app's own Electron
(`ELECTRON_RUN_AS_NODE`); `src/main/services/cli-installer.ts` writes that command, `src/main/ipc-cli-install.ts` says from
where. `COMMANDS` in `sas.ts` lists its own commands: the help is printed from it, and the feature census counts it.
