# Live Electron runs (isolated profile)

These scripts launch the **built** app with Playwright's `_electron` and drive it the way a person
would: keys, mouse and the application menu. The app runs in a **scratch profile**, so a run can never
read, migrate or write your real data. They are NOT part of `npm test`: jest only matches
`__tests__/**/*.test.ts`. Like Errantry, you run them on purpose.

| Script | What it checks |
|---|---|
| `keys-mouse.mjs` (S-099) | Arrangement editor, all live: marquee, caret, run select, Shift-click / ⌘-click, ⌘C / ⌘X / ⌘V / ⌥⌘V / ⌘D / Delete / Esc / ⌘Z, B for the tool, the Edit menu items, and copy / paste in a composition text field |
| `peaks.mjs` (S-101) | The lanes' waveforms: arrange mode renders the stems; `arrangement:getPeaks` answers one cyclic pass per layer (64–4096 frames per peak, Float32Arrays over real IPC), cached as `<stem>.wav.peaks`; a re-ask with the held keys is all `same`; a screenshot of the lanes. On the virtual device it also checks S-112 (the device's rate, the arrangement builds at it) |
| `busy.mjs` (S-115) | The arranger is busy calmly and the user always wins: arrange mode shows "Preparing n/m…" (no toast); composer Play and Arrange Play pressed DURING a prep play (the prep steps aside — the app log's `YIELD kind=arrangement-prep`), with no "Playback Failed" / "render in progress"; the rest renders once idle |
| `row-mute.mjs` (S-167) | The arranger rows' M / S, live: M silences its row within a beat with no build / patch (the engine's planId is unchanged); S silences the others and un-S restores them; a composer mute silences the row in the arrangement too and shows "muted in Compose"; Export names the silenced rows, leaves them out of the stems, and the Mix is the audible rows only (≈ the sum of its stems) |
| `s175-quit-scope.mjs` (S-175) | A real quit (before-quit runs; the save prompt answered "Don't Save") next to a decoy whose command line contains "sas-core": our engine core and its whole tree are gone, the decoy and every other process naming the binary (another session's core) survive — the old quit's `pkill -f` of the engine's name killed them all |
| `s176-queued-play.mjs` (S-176, S-190) | Play pressed while the arrangement's own background prep holds the engine: the editor says "Preparing the arrangement's audio (…)… playback starts automatically" (no error, never "render lock is held") and playback starts by itself on release; a composition edit while the arrangement plays does NOT stop it (the prep waits, then runs after Stop); Stop while a Play waits cancels it |
| `s178-ruler-loop.mjs` (S-178) | The ruler loop on a real engine: the arrangement loops by default (the engine's loop range is the whole arrangement, the ruler toggle on); played from near the end it wraps; a section loop via `arrangement_set_loop` is the engine's range and playback stays inside it; the ruler toggle (a click) turns looping off and playback runs out at the end; the loop is saved per arrangement (migration 094); a Mix export is the whole arrangement whether a loop is on or not |
| `s179-many-rows.mjs` (S-179b) | The yapyap SIZE: 40 rows; S on a row with latency induced (our engine paused mid-push) and an arrangement edit (a replan) sent meanwhile — the engine must end holding exactly the plan's mutes (the soloed row audible, the other 39 silent), the app's own M/S check clean, un-S restoring every row. `S179_ROWS=<n>` changes the size |
| `s179-solo-repro.mjs` (S-179) | A yapyap-shaped project (bussed drums with two FROZEN, a Ducked bass, a sandboxed bus FX — `LIVE_BUS_FX=KNOCK` for a third-party one): plain playback, then S on each row (the soloed row sounds, the others are silent) and a composer solo on a frozen drum, with the app's "M/S live" / "M/S check" lines. Also records the composition gate after an arrangement stop / clear / a composition play (S-184 evidence) |
| `core-proof.mjs` (S-509, L5 S8) | The app on the engine CORE end to end (`SAS_ENGINE_IMPL=core-only`, a lab or production `sas-core` you name with `--core-bin`, staged as a clone): new `.sasproject`, scene, track (a typed gap until core B4), tracks seeded over the core wire, MIDI, mix, undo / redo, reorder, app data, panel data, lyrics, arrangement undo, a batch across a stalled core landing once, close / reopen, isolation, teardown by pid. Its own ports (12480-12492 / 27681 / 29181), scratch home and lab root. `--dry-run` checks every guard and spawns nothing and creates nothing; a live run checks every guard and the real-profile fingerprint before its first spawn, and signals only processes whose `{pid, lstart, comm}` record still matches. It launches its OWN clone of Electron.app with the bundle id `com.signalsandsorcery.coreproof` (ad-hoc re-signed), so it never writes the shared `com.github.Electron` preferences, and deletes its own plists at the end. Checklist: `S8-RED-TEAM-CHECKLIST.md`; the wire-level tier: `npm run test:core -- --core-bin <path>` |
| `bus-fx.mjs` (S-106) | A composition bus plugin's setting changed outside the app (as a knob in its own window). It must reach the arrangement's instance and the panelBus blob when the editor window closes, and at a handoff |

## Run

```bash
npm run build:utils && npm run build:renderer && npm run build:main   # or npm run build (it also rebuilds the arranger contract)
node scripts/ensure-electron.js   # once per fresh tree: Electron >= 42 does not download its binary at npm install
npm run live:electron:keys-mouse
npm run live:electron:bus-fx    # the first run scans plugins in the scratch engine (needs Surge XT Effects)
npm run live:electron:peaks
npm run live:electron:busy
```

- Scratch dir: `$LIVE_ELECTRON_SCRATCH`, else `<tmpdir>/sas-live-electron`. Each run wipes and recreates `home/`, `tmp/`, `render-cache/` and `shots/` in it.
- Output:
  - screenshots go to `shots/`;
  - results go to `keys-mouse-results.json` / `bus-fx-results.json`;
  - the app's own logs stay in the scratch home: `home/Library/Application Support/signals-and-sorcery/logs/`.
- The engine: the app's engine core, `resources/sas-core/<arch>/sas-core` (staged by `npm run build:native:core`). `LIVE_ENGINE_BINARY=<a sas-core build>` runs another core without touching `resources/`: launch.mjs stages an APFS clone of it in a scratch app root (`live-core-stage.js`) beside the tree's plugin-host child, and `engineBinaries()` checks that the running core is that clone. `LIVE_CLONE_DIST=1` runs the staged core from a cloned dist. A lab core also needs `LIVE_APP_ENV='{"SAS_CORE_LAB":"1"}'` and must pass its own home and port guards.
- Silent: the engine runs on its virtual audio device (no speakers, no interface) unless `LIVE_ELECTRON_REAL_DEVICE=1`. `bus-fx.mjs` also keeps its short arrangement Play quiet on a real device (velocity-1 notes, the bus fader at −60 dB).

## The isolation (do not weaken it)

`launch.mjs` builds the environment from scratch:

- **`HOME` and `CFFIXED_USER_HOME` both → `<scratch>/home`.** `HOME` alone is NOT enough. Electron's appData/userData resolve through `NSHomeDirectory`, which only `CFFIXED_USER_HOME` moves;
  the core's render cache (`SAS_CORE_RENDER_CACHE_DIR`) and crash logs sit under the scratch home too. Without
  it, the early settings stores would read the real dev profile, including its sign-in tokens.
- **Ports clear of the real app:** engine 10200, API 27655 (not 17655: `api-server.test.ts` binds that one), MCP 29100. At startup the app kills any
  Electron/engine process on its engine port, so the default 9998 would kill a running S&S. `LIVE_ENGINE_PORT` / `LIVE_API_PORT` /
  `LIVE_MCP_PORT` move them (the feature census uses 12480 / 12655 / 12100); the real app's ports are refused.
- **No cloud:** `SAS_GATEWAY_URL=http://127.0.0.1:9`.
- `NODE_ENV=production` (it loads `dist/renderer`); `E2E_TEST_MODE=true` (skips the setup wizard and the sign-up gate).

Guards:

- `launch()` **aborts** unless the app's home / appData / userData all sit inside the scratch dir.
- `teardown()` SIGKILLs **only our process tree** (plus a leftover `sas-core` on port 10200). Since
  S-175 the app's `before-quit` ends only its own engine tree (it used to run a global
  `pkill -f` of the engine's name), but a quit still waits on the save prompt — stub
  `dialog.showMessageBox` first, as `s175-quit-scope.mjs` does, or keep using `teardown()`.
- Each script fingerprints the real profile's files (DB, engine settings, configs, logs) before and
  after, and fails if any changed.
- `keys-mouse.mjs` saves and restores the system clipboard's text.

## Seeding without an LLM

`seed.mjs`:

1. Runs `binding.bindWithPath` for a real engine project in the scratch home, then reloads the page. The renderer's binding context only polls every 30 s.
2. Adds tracks with `dsl_track_create` (no `sceneId`: the active scene). Since S-107 an explicit engine sceneId works too (the DB `scene_id` is set).
3. Runs the first Arrange (`enterMode`: S-105 seeds the project's one arrangement) plus `arrangement_insert_instance`.

`engineCall()` talks JSON-RPC straight to the scratch engine. Use it for changes the app must not
see, like a plugin's own window.
