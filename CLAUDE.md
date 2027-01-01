# CLAUDE.md: Signals & Sorcery (top level)

Signals & Sorcery Lab is a desktop music workstation. The Electron app in `sas-app` talks to the
separate `sas-core` engine process over JSON-RPC. The [architecture overview](ARCHITECTURE.md) maps the app,
plugin SDK, panel plugins and gateway. [README](README.md) explains how to build the app and CLI from source.
`AGENTS.md` contains the same contributor instructions. `.agents/skills/` mirrors the guides in `.claude/skills/`.

## Contributor guides

- [Engine bridge](.claude/skills/engine-bridge/SKILL.md) for the engine client, process supervision, and feature detection.
- [Plugin authoring](.claude/skills/plugin-authoring/SKILL.md) for panel and SDK boundaries.
- [Deck playback](.claude/skills/deck-playback/SKILL.md) and [transitions](.claude/skills/transitions/SKILL.md) for playback and render rules.
- [Arranger](.claude/skills/arranger/SKILL.md) for the arrangement contract and editor.
- [UI style guide](.claude/skills/ui-style/SKILL.md) and [text color tokens](docs/UI-STYLE-GUIDE.md) for White, Grey, Brass, and Green (Jade) UI text hierarchy and Tailwind tokens.
- [App contribution guide](sas-app/CONTRIBUTING.md) for app changes and tool architecture.

## Source build and tests

Follow the [source build](README.md#compile-from-source) to install the pinned workspaces and build the app and CLI.
Run the [synthetic source suites](README.md#run-synthetic-tests) from that checkout. Run the relevant checks before
and after a change. Test with generated fixtures and an isolated app profile. Keep real projects and user data out of tests.

For native integration, use a matching runtime and its required resources. Before restaging test resources
or starting integration checks, stop only engine processes started by your test harness. The [architecture overview](ARCHITECTURE.md) describes
the process and packaging boundaries.

## Local runtime and dev logs

When diagnosing runtime, render, or plugin issues during `npm start` or Desktop runs, inspect the local log files directly:

- **macOS:** `~/Library/Logs/Signals & Sorcery/npm-start.log` (live `npm start` stdout/stderr tee), plus structured JSONL logs at `~/Library/Logs/Signals & Sorcery/{app,core,host}/current`
- **Linux:** `/tmp/signals-and-sorcery-logs/npm-start.log` and `~/.local/state/Signals & Sorcery/logs/{app,core,host}/current`
- **Windows:** `%TEMP%\signals-and-sorcery-logs\npm-start.log` and `%LOCALAPPDATA%\Signals & Sorcery\Logs\{app,core,host}\`

## Contributing

Use a focused branch and list the relevant checks in your pull request. Maintainers review changes and handle releases.
Keep credentials, private URLs, personal data, and model weights out of commits.
