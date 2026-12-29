# Signals & Sorcery: architecture

[README](README.md) covers source setup. The [root guide](CLAUDE.md), [app guide](sas-app/CLAUDE.md), and
[skills](.claude/skills/) cover working conventions and component boundaries.

## What it is

An AI-driven desktop music workstation. You talk to it (chat panel, the `sas` CLI, an MCP client); it composes scenes,
fills them with MIDI and audio parts through panel plugins, mixes, renders, arranges them into a song and exports. S&S
began in 2025 as an MCP server for a third-party DAW ("DAWNet"); it was rebuilt around its own native engine in 2026, and the
MCP-child and bridge code that survives is residue, not architecture.

## Subproject map

| Subproject | Lang | Role | Where |
|---|---|---|---|
| **sas-app** | TS / Electron | the hub: UI (two rows: scenes + panels, the arrangement), SQLite, ToolRegistry, HTTP API, native MCP server, plugin host, engine supervisor, gateway client | in-repo |
| **sas-core** | Rust | separate engine process, reached over JSON-RPC on TCP | app-facing client in [sas-app/src/audio-engine](sas-app/src/audio-engine/) |
| **sas-audio-tool** | Rust | file-to-file DSP/MIR CLI used by the desktop and the gateway render worker | [sas-native-tools](sas-native-tools/) |
| **sas-stem-splitter** | C++ (demucs.cpp) | stem separation; bundled | in-repo (+ submodule `demucs.cpp`) |
| **sas-arranger** | TS (npm workspaces) | `contract` (the arrangement ops engine + the export contract), `generator` (the brain), `ui` (the timeline editor), `web` (the cloud SPA) | in-repo |
| **sas-gateway** | Python / FastAPI | Fly.io: Clerk auth and tiers, Gemini and Lyria proxy, the arranger cloud API with CAS sync, a render worker on Tigris, CLAP embeddings, the hosted SPA at `/arranger` | in-repo |
| **sas-ableton-extension** | TS | an Ableton Live 12 Extensions SDK extension that imports an S&S export bundle; staged into the app | in-repo |
| **sas-plugin-sdk** | TS | `@signalsandsorcery/plugin-sdk`: the PluginHost contract and panel-core; public, published to npm by CI | submodule |
| Panel packages | TS | drum, instrument, synth, bass, ensemble, arpeggiator, pad, loops, animate, mix-assets, stems, recorder, chat, text2voice and freesound | submodules consumed as `file:` dependencies |
| **Errantry** | TS | the agent-legibility test harness (`@errantry/core`, `cli`, `electron-bridge`, `playwright`) | submodule |
| **signals-and-sorcery-docs** | VuePress | signalsandsorcery.com; CI deploys to the separate `dawnet-docs-gh-pages` repo | submodule |
| **sas-inference** | Python | Cloud Run Stable Audio inpainting for arranger seam beds; called only by the gateway | separate public repo |
| **sas-sample-generator** | Python | offline producer of sample packs; its artifacts are live, its code is dormant | submodule |
| **sas-patch-service** | Python | offline producer of the Surge patch index / CLAP model; its artifacts are live (fetched from the assets bucket), its code is dormant | separate repo |
| dormant | | `asset-generation/` | |

## Process and protocol topology

```
chat panel (in-process PI agent) ──host.executeAppTool──┐
sas CLI (either binary) ──HTTP :7655 /api/v1──────────────┤
MCP client ──SSE :19100 (SasMcpServer)────────────────────┼──▶ ToolRegistry.execute() ──▶ SQLite (one DB, every project)
Errantry bridge ──HTTP :7656 (/errantry/*, tests only)────┤                            └─▶ Core engine client
renderer ──Electron IPC──▶ main process ──────────────────┘                                   │ JSON-RPC over TCP :9998 (scans 9998–10010)
                                                                                              ▼
                                        sas-core (Rust process) ──spawns──▶ plugin-host child (third-party plugins)
                                        decks loop-a / loop-b · scenes · panel buses · the Arrangement Edit · renders

main process ──spawn──▶ sas-audio-tool / sas-stem-splitter (from resources/)
main process ──HTTPS──▶ sas-gateway (Fly) ──▶ Gemini / Lyria · arranger API + sync ──▶ Postgres + Tigris ──▶ render worker (linux sas-audio-tool)
                                        └──▶ sas-inference (Cloud Run, optional seam beds)
arrangement row ──iframe (Cloud tab)──▶ the hosted SPA at signalsandsorceryapi.com/arranger
```

Ports: engine 9998 (fallback range to 10010, `sas-app/src/audio-engine/port-utils.ts`); HTTP API 7655 (`SAS_API_PORT`);
native MCP 19100 (`SAS_NATIVE_MCP_PORT`); Errantry bridge 7656; test server 7654.

## The chokepoints

- **`ToolRegistry.execute()`** (`sas-app/src/main/services/tool-registry.ts`): every mutation from the UI, the CLIs, MCP
  and the chat agent; one listing (`listTools`) feeds all discovery surfaces (parity-guarded); 296 static tools plus
  per-plugin skills. Prerequisites and remediation envelopes come from `tools/lib/prerequisites.ts` and `mkRemediation`.
- **`EntityResolver`** (`entity-resolver.ts`): every natural-language target; ambiguity becomes a `clarification`, never a guess.
- **`prepareForPlayback()`** (`playback-rule-engine.ts`) and `runDeckPlay`: two decks, one output pair, three busy refusals.
- **`switchToProjectById`** (`project-switch-service.ts`): the one project open path; engine ids are rebound by `sasTrackId`.
- **the render lock** (`transition-render-lock.ts`, misnamed): every long render; deck starts refuse while it is held.
- In the engine: one message thread runs every RPC, save, load and render; a reader thread answers pings, live state and
  stops around it; the Arrangement is a second Edit with a single output owner; the sandbox child hosts third-party plugins.

## Data and persistence

- Each project is a **`.sasproject`** package that the engine core (`sas-core`) owns; the app opens, saves and closes it
  through `sas-app/src/main/services/core-project-session.ts` (project id `core:<package path>`, `src/shared/types/project-ref.ts`).
- `.sas` and `.sasproj` files are refused before they are read (`LEGACY_REFUSED`); v1 projects are imported only
  through the read-only converter (`sas-app/src/main/services/convert/`).
- `sasTrackId` is the stable track key across loads.
- Caches on disk: per-layer stems (`layer_stems`), scene renders (`renders`), freeze stems (`track_freezes`), samples.
  Caches self-heal through startup sweeps; user data is surfaced (`track:file-missing`) and never auto-deleted.
- The arrangement lives in `arrangements` + ops tables and syncs to the cloud through a CAS ops log; the gateway demands an
  exact contract version (409 `update_required` otherwise), so a contract bump is one coordinated landing.

## Plugin boundary

Every panel is a plugin in its own repo, built against the published SDK and consumed as a `file:` package; plugins reach
the app only through the scoped `PluginHost` (ownership, per-plugin secrets, network capability gating, a track limit):
no back doors. Roles come from `host.getValidRoles()` (canonical list `instrument-classification.ts`). Each plugin's
skills become deferred agent tools. The SDK version lives in three files kept in step.

## Native binaries

Staged packages use `sas-app/resources/{sas-core,audio-tool,stem-splitter}/<arch>/`. Rebuild the audio tool or stem
splitter with the relevant `build:native` command in `sas-app`. Check staged resources in the producer workspace before packaging.
Never rebuild or restage the engine while an engine is running. The [source build](README.md) produces the app and CLI.

## Where the rules live

| Topic | Source of truth |
|---|---|
| tests, native staging and model registry | [root guide](CLAUDE.md) |
| app invariants: DB scoping, identity, resolver, decks, plugins, packaging | [app guide](sas-app/CLAUDE.md) and retained skills `engine-bridge`, `plugin-authoring`, `deck-playback` and `transitions` |
| engine client, transport and feature detection | [engine-bridge skill](.claude/skills/engine-bridge/SKILL.md) and [app engine client](sas-app/src/audio-engine/) |
| arrangement contract, brain, embeds, export contract | skill `arranger`; `sas-arranger/packages/contract/export/SPEC.md`; public mirror `shiehn/sas-arrangement-export-contract` |
| gateway routes, readiness and inference | [gateway source](sas-gateway/) (`/health` liveness vs `/health/ready` readiness) |
| source build and native resource checks | [source build and packaging boundaries](README.md#compile-from-source) |
| downstream contract review | [app contribution guide](sas-app/CONTRIBUTING.md) |

## Cloud gateway health, readiness and live probing

`sas-gateway` splits internal proxy machine liveness from end-to-end service readiness:

- **Liveness (`GET /health`, `/api/v1/status`)**: fast, database-free process check used by Fly Proxy routing so a transient database blip does not blackhole static web surfaces (`/` and `/lab/`).
- **Readiness (`GET /health/ready`)**: timeout-bounded end-to-end check verifying PostgreSQL connectivity, PostgreSQL writable transaction state (`SHOW transaction_read_only == off`, catching volume read-only tripwires), and expected bundled web entrypoints; returns `503` without exposing DSNs or stack traces when degraded.
- **External live probes**: multi-region HTTPS uptime checks poll `/health/ready`, `/`, and `/lab/` on a 5-minute cadence within the Cloud Monitoring free tier, firing outage notifications only after a sustained 10-minute multi-region quorum failure so rolling deployments and brief regional transients never trigger false alarms.

## Two request lifecycles

**"Make a chill lo-fi beat with bass, keys, drums" (chat).** The chat panel's agent (Gemini through the gateway) picks
`compose_scene` → `ToolRegistry.execute` → scene row + LLM contract (genre, key, BPM) → MIDI per track through the panel
plugins → engine creates tracks and clips over JSON-RPC → domain events → the panels refresh.

**`sas dsl_shuffle_preset --track Snare` (CLI).** `sas` → `POST /api/v1/execute` on :7655 → `ToolRegistry.execute` →
`EntityResolver` picks the Snare track (or returns a clarification) → the engine loads a new Surge XT preset →
`preset:loaded` → the UI updates.
