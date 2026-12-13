# Feature census (S-591, D-879)

The safety net for the legacy scrub: a list of every user-facing Studio feature with the headless call behind it, and a
run that proves each one still works. Every scrub PR re-runs both layers. A feature that disappears or breaks means the
PR is reverted, not patched forward.

## Static layer (seconds, no app launch)

```bash
node scripts/feature-census/census.js --static --compare default        # exit 1 = something in the baseline is gone
node scripts/feature-census/census.js --static --out /tmp/static.json   # write a fresh census (sorted, diffable)
```

The census reads the tree (importing the app's TypeScript through ts-node, with HOME pointed at a scratch dir) and
lists:

- every registered agent tool, from the ToolRegistry after `registerAllTools()`: scope, readOnly, deferLoading, asyncJob,
  its core class (`core` / `as-is` / `unsupported`) and the preview item that refuses it;
- the retired tools;
- every `ipcMain.handle` channel and its coverage-ledger entry;
- the preload's exposed API (`electronAPI.<ns>.<member>`) and the channels it invokes;
- every PluginHost method and its ledger entry;
- the panels in `src/plugins/index.ts` (default-on or opt-in);
- the Settings window's sections;
- the static `sas` CLI commands;
- the preview limitations. Their tools are recorded as refused by design, not as losses.

Things it counts as a LOSS: an item the baseline holds is missing; a tool's core class drops to `unsupported`; a
default-on panel becomes opt-in; a channel or host method loses its tool twin. Additions and other changes are
reported, never failed (`--verbose` lists the changes). The baseline is `baseline/static-baseline.json`.

The jest suite (`__tests__/static-census.test.ts`, part of `npm test`) checks each collector against an independent
source (the registry and ledgers, or a text count of the walked file). Its last test compares the committed baseline
with the tree, so a PR that drops a tool, channel, host method, panel, Settings section or preview item fails
`npm test`. If a removal is intended, regenerate the baseline in the same PR and name what was removed in its body.

## Live layer (about 15 s plus the build, launches the BUILT app)

```bash
npm run build && node scripts/ensure-electron.js
LIVE_ELECTRON_SCRATCH=<scratch dir> LIVE_ENGINE_BINARY=<a sas-core build> \
  node scripts/feature-census/census.js --live --out-dir <dir> --compare scripts/feature-census/baseline/live-baseline.json
```

- It uses `scripts/live-electron/launch.mjs`, so you get its isolation: HOME and CFFIXED_USER_HOME in the scratch
  dir, the gateway pointing nowhere, the dummy audio device, and teardown that SIGKILLs only its own process tree.
- Ports default to 12480 (engine), 12655 (API) and 12100 (MCP). Override them with `LIVE_ENGINE_PORT` /
  `LIVE_API_PORT` / `LIVE_MCP_PORT`. The real app's ports (9998-10010, 7655, 19100) are refused.
- It creates a new project through the tools. The only audio it uses is a synthetic sine and noise WAV that it writes
  itself.
- It runs every check in `live-checks.mjs` through `/api/v1/execute` and writes `live-census.json` and `live-census.md`.
- Afterwards it deletes any macOS preference plist or Chromium temp entry that appeared during the run (only those).
- Each check ends as one of:
  - PASS;
  - FAIL;
  - REFUSED-AS-DESIGNED: the refusal names a preview item, the core ledger, or the check's documented refusal;
  - SKIPPED-WITH-REASON: a binary the tree has not staged, a failed prerequisite, or an LLM, cloud or network call.
    Those calls are listed and never made.
- `--compare` exits 1 on a loss: a PASS or REFUSED check that is now FAIL or missing, or a PASS that is now REFUSED.
- Optional binaries:
  - `npm run build:native:tool` stages the audio tool for `sas_analyze_audio` and `process_audio`;
  - the stem splitter for `sas_split_stems`. Without them those checks are SKIPPED, saying why.
- A lab (not production) core also needs `LIVE_APP_ENV='{"SAS_CORE_LAB":"1"}'`, plus a scratch dir inside its lab root.

Re-compare two saved runs without launching: `node scripts/feature-census/census.js --compare-live <a.json> --current <b.json>`.

## Album-shape group (live, D-882: "all the ported album tracks must load correctly")

These packages are SYNTHETIC and copy the album's shapes, never its data. They use neutral names
(`shape-01`..`shape-24`) and sine stems only. Mac A's anonymised table of the album's 24 core-converted packages
(scenes, tracks, MIDI clips, audio clips, arrangements and external-FX slots each) is `SHAPE_TABLE` in
`album-shapes/shapes.ts`.

Each shape is built as a legacy (v1) project, then converted by the app's own converter (`runConvert`: stage A plus
the core's `sas-convert`):
- the userData comes from the real migration runner;
- the Edit XML is stamped with track ids;
- frozen tracks get 24-bit stems, which arrive as the tracks' audio clips;
- every track gets one MIDI phrase;
- external-FX VST3 slots are paired with the track's FX blob;
- hosted VST3 and AU slots go on shapes 1, 6, 11, 16 and 21;
- `engine_folder_id` goes on every third shape;
- arrangement instances go one per scene;
- a synthetic plugin scan record is written so the slots carry, as they did on the album's machine. They load
  notCompiled here, since there is no plugin host.

```bash
LIVE_ELECTRON_SCRATCH=<dir inside the lab root> LIVE_ENGINE_BINARY=<sas-core> \
  node scripts/feature-census/census.js --live --sas-convert <sas-convert> [--album-shapes default|all|1,4,..|none] [--only album]
```

- Packages are cached under `<scratch>/album-shape-cache/v<ALBUM_SHAPES_VERSION>-<sas-convert sha8>/`:
  - a second run reuses them;
  - bump `ALBUM_SHAPES_VERSION` when a spec or the builder changes.
- Without `--sas-convert` (or `LIVE_SAS_CONVERT`), the group is one SKIPPED row.
- Per shape, every check gets a PASS/FAIL row:
  - `convert`;
  - `open`: readWrite, and scene/track/MIDI/audio/instance/external-slot/FX-blob counts that match the manifest, with no
    error notice;
  - `scenes`: each scene activated, played and stopped on loop-a;
  - `fx`: each slotted track answered by `fx_list_plugins`;
  - `save`;
  - `reopen`: the same counts;
  - `digest`: project.json after a second save equals the first save's, ignoring counters and timestamps, and every
    slot and FX blob is still on disk.
- The default 10 shapes cover every edge case: 4 scenes, no audio, no arrangement, few audio clips, the external FX,
  hosted slots, `engine_folder_id`, and the largest and smallest track counts.
- Timing: the default group takes about 13 s. `all` takes about 45 s, plus about 60 s the first time to make the 24
  packages.
- Generator on its own: `node scripts/feature-census/album-shapes/generate.js --cache <dir> --sas-convert <bin>`.

## Adding a feature

Add a check to `live-checks.mjs`. It needs a stable `id`, which is the compare key, so never rename one. Add a
SKIPPED_LLM_CLOUD row instead if the feature needs a model or the network. New tools, channels, panels and sections
show up in the static layer by themselves; regenerate the static baseline when you add some.
