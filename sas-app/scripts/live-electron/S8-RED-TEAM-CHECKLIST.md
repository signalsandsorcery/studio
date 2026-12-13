# S8 red-team checklist: the app on the engine core (S-509, doc 12 §5.2 S8, P5)

The proof has three parts, and a reviewer walks this list against all three before anyone calls a run evidence:

- `core-proof.mjs` (plus its pure half `core-proof-plan.js`) runs the isolated worktree app on the core, end to end.
- The engine-core tier `src/__tests__/integration/core/` is the app's client and parsers against a real `sas-core`. You run it with `npm run test:core -- --core-bin <path>`; it is skipped unless `SAS_CORE_BIN` is set.
- The lab-core launch flag: `SAS_CORE_LAB_ROOT` becomes `--lab-root`, in `engine-profile.ts` and `audio-engine-manager.ts`.

Each item says what to check and where the answer lives. An item ticks only when you have seen the evidence: a
file and line, a log line, or a test name. A claim in a report does not count.

## A. Isolation: nothing reaches Steve's data

- [ ] **A1. Home.** `HOME` and `CFFIXED_USER_HOME` are both `<scratch>/home`. `HOME` alone does not isolate a macOS
  process: NSHomeDirectory reads only `CFFIXED_USER_HOME`.
  - Where: `buildProofEnv`, pinned by the test "is built from nothing".
  - Live: the `launch` step prints `app.getPath('home'|'appData'|'userData')`, and every one must be inside the scratch dir.
- [ ] **A2. Env from nothing.** No inherited variable reaches the app. PATH is fixed (`/usr/bin:/bin:/usr/sbin:/sbin` plus node's own folder) and LANG is set; nothing else passes through.
  - `.env*` files are never linked into the scratch app root, because the app's dotenv would load them (`stageAppRoot`, N7).
  - `NODE_ENV=production` is load-bearing: it keeps the fixed-port (7654) SimpleTestServer off (N8, pinned).
  - A stored `experimental.engineImpl`, a Clerk token or a real `HOME` must not be able to leak in.
  - Where: the exact key list in `core-proof-plan.s509.test.ts`.
- [ ] **A3. Scratch guard.** The scratch dir is never the real home or one of its ancestors. It is never under
  the user's Library, Desktop, active Studio checkout or engine lab tree, in any letter case.
  - A non-empty folder without the `.sas-core-proof` marker is never adopted or wiped.
  - The path is realpath'd first (or its nearest existing parent is), so a symlink into a refused tree is refused (N1).
  - Where: `scratchViolation`, `resolveScratch`, `claimScratch` and `prepareScratch`, all pinned in `core-proof-safety.s509.test.ts`.
- [ ] **A4. The real DB.** No run opens `~/Library/Application Support/signals-and-sorcery/sas-music-engine.db`.
  - The `isolation` step compares a fingerprint of the real profile taken BEFORE the first spawn with one taken after the run (S2).
    - Covered: the DB with its `-wal` and `-shm`, Settings.xml, the configs, every file under `Library/Application Support/sas-core`, and `~/Library/Preferences/com.github.Electron.plist` (cfprefsd ignores CFFIXED_USER_HOME).
    - METADATA ONLY (mgmt ruling S-r3-2): size, mtime in ns and inode from `stat`. No live file of Steve's is ever opened or hashed (pinned with a stat-only fs that throws on any read).
    - A move of the DB's `-wal` / `-shm` or the active Electron application's preference file is INFO only while that app runs, FAIL otherwise.
      - Check read-only process metadata for the active Studio development Electron or the packaged "Signals & Sorcery.app".
      - The harness's OWN processes are excluded BY PID (its records plus the live tree under its root), never by path (r5).
      - The r4 run showed why: the harness's Electron path resolved through symlinks to the shared tree, and the check took it for Steve's. Anything else that moves (the DB file itself, a config, Settings.xml, a `sas-core` file) is always FAIL.
  - NOT covered: the login keychain item "Electron Safe Storage". It cannot be redirected, and the harness app shares it with `electron:dev`. The harness writes no token, so it only reads that item.
  - The DB the app used is the scratch one.
  - If Steve's own app ran during the proof, a moved fingerprint needs his engine's start time checked first (`ps -o lstart`) before blaming isolation.
- [ ] **A5. The core's own guard holds.** A lab core refuses a HOME outside its lab root, the live ports and the live trees.
  - The tier's last test checks a protected Studio checkout path and the live engine port, and asserts the guard's own refusal text (`live path`, `live port`), not just a failure (S7).
  - Live: `--check-only` passed with the run's own flags (the `preflight` detail).
  - The app passes `--lab-root` only for a lab build of an unpackaged app: `coreLabRootFromEnv`, plus `engine-profile-lab-root.s509.test.ts` ("a production core never gets --lab-root").
- [ ] **A6. Device.** The dummy device is always on: `SAS_ENGINE_DUMMY_DEVICE=1`, `SAS_TEST_DUMMY_DEVICE=1` and `--use-dummy-device`.
  - A lab core also mutes any real device it opens.
  - No speaker or interface is opened. Look for the core's `device dummy` in the `--check-only` line.
- [ ] **A8. Own bundle id (r5, mgmt ruling: never write Steve's `com.github.Electron(.helper).plist`).**
  - cfprefsd keys preferences by bundle id and ignores CFFIXED_USER_HOME, so the harness launches its OWN Electron.
  - `stageElectronApp` builds it in three steps on the copy only:
    - an APFS clone of the tree's Electron.app at `<scratch>/approot/CoreProof Electron/Electron.app` (leave both the source and active Studio checkout's Electron installation untouched);
    - `CFBundleIdentifier` rewritten to `com.signalsandsorcery.coreproof` (the helpers to `….helper`) and `CFBundleName` to `CoreProof`;
    - an ad-hoc re-sign with `codesign --force --deep -s -`.
  - The harness launches exactly that executable (`executablePath`), after `launchExecutableViolation` confirms it sits inside the scratch dir. The root is adopted only if its comm IS that path.
  - A failed plutil or codesign, or a launch path outside the scratch dir, stops the run. There is no fallback to the shared Electron. A mutant that launches the shared Electron fails a test.
  - Cleanup on every ending (`defaults delete` of our two domains, then `removeProofPreferences`): `~/Library/Preferences/com.signalsandsorcery.coreproof.plist` and `…coreproof.helper.plist`, ours only.
  - Note: the tree's own Electron.app already fails `codesign --verify --deep` ("code has no resources", linker-signed ad-hoc, untouched since 2026-03-18). The clone's fresh deep ad-hoc signature verifies.
- [ ] **A7. Plugins.** The core hosts none yet, so no third-party plugin preference file can be written.
  - Re-check this once core B4 lands: plugin prefs go through cfprefsd, which ignores `CFFIXED_USER_HOME`.

## B. Ports: never Steve's app

- [ ] **B1. Proof ports.** The core uses 12480 (the lab's 12xxx range), the API 27681 and MCP 29181.
  - The app's engine fallback scans 12480-12492. Every port of that range is checked free, the API/MCP ports must sit outside it, and the tier's default moved to 12530 (N6).
  - The guard refuses 9998-10010, 7655, 19100 and 17655 (`api-server.test.ts`).
  - Where: `FORBIDDEN_PORT_RANGES` and `portViolation`.
- [ ] **B2. Busy ports.** A port already in use stops the run before anything is spawned (S1). The app's start reaps "an engine on its port", so a shared port could kill someone else's.
- [ ] **B3. Our core only.** The harness's own JSON-RPC (`coreCall`, the seed and the identity read) goes to the proof's engine port and nowhere else. It refuses a live port by itself.
- [ ] **B4. Active Studio dev app.** If development Electron is running, leave its processes and ports alone. Check read-only process metadata before a run.

## C. Processes: tracked and killed by pid

- [ ] **C1. Tracked by record, re-checked before every signal (B1).**
  - A process is ours only while its `{pid, lstart, comm}` record still matches `ps`.
  - Recorded: the Electron root (the moment the launch answers, only if its comm is Electron AND its parent is the harness or a launcher child of the harness, S-r3-1; otherwise nothing is recorded and nothing is ever signalled), then the core (found live under it).
  - A root whose SIGSTOP fails is not walked: nothing more is signalled under it, and teardown says so.
  - A failed `lsof` (anything but "nothing listens") fails closed: in the preflight port check, before signalling the core, and in the teardown check.
  - Every signal re-reads the record. A mismatch (gone, or the pid reused) is skipped and dropped, never signalled.
  - The kill tree is read LIVE from the verified root at teardown: the root gets SIGSTOP first (no respawn), then each child (only while `ps` says its parent is that node) gets SIGCONT + SIGKILL, then the root gets SIGKILL. No stored list of transient children is ever used.
  - pid <= 1 and the harness's own pid are never signalled. A confirmed-dead record is dropped, so a second teardown is a no-op.
  - Pinned with a fake `ps` in `core-proof-safety.s509.test.ts`: a reused root pid, a reused transient child, a reparented child.
  - There is no `pkill`, no `killall` and no pattern match anywhere in the harness. Grep `core-proof.mjs` for `pkill|killall|pgrep -f`: none.
- [ ] **C2. No self-matching wait loop.** No `pgrep` loop waits on a path in the harness's own argv; that pattern matches itself.
- [ ] **C3. Teardown always runs.**
  - Paths: success, a FAIL, a step timeout, the total-timeout watchdog (exit 3), SIGINT, SIGTERM, SIGHUP and an uncaught throw.
  - A launch still pending at teardown is awaited (bounded, 15 s) and its pid adopted, so it is killed too (S4). The launch timeout (60 s) is shorter than a step (90 s).
  - Before SIGSTOP and before SIGCONT of the core, its record, its exe (the staged clone, by realpath) and its listen on the proof port are all re-checked (`coreSignalViolation`). A core that fails them is never signalled.
  - A stopped core gets SIGCONT before SIGKILL.
  - The `teardown` step fails if any of those pids is alive, or anything still listens on the proof ports.
- [ ] **C4. Never Electron's own quit.** Teardown is SIGKILL by pid, never `app.close()`: `before-quit` has its own engine-kill path (S-175 scoped it to the app's own tree, but a quit still waits on the save prompt).
- [ ] **C5. The tier's core.** `EngineTestClient` owns the core: it kills by pid in `afterAll`, and the core has `SAS_EXIT_WITH_PARENT=1`.
  - `run-core-tests-isolated.js` kills jest's process group (the pgid recorded at spawn, never <= 1) on its own timeout AND on SIGINT, SIGTERM and SIGHUP, then removes the lab root (S5).
  - The tier never runs inside `npm test`: the default jest config ignores `src/__tests__/integration/core/`, the suite needs both `SAS_CORE_BIN` and `SAS_CORE_TEST_LAB_ROOT` (set only by the runner), and it checks the isolated home before its first spawn (S6).

## D. Timeouts: nothing waits forever

- [ ] **D1. Every step is bounded.** Each step has a hard timeout (`--step-timeout-ms`, default 90 s) and the run has another (`--total-timeout-ms`, default 15 min).
- [ ] **D2. Every request is bounded.** Every HTTP call has `AbortSignal.timeout`, and every core call a timer.
  - `wait_for_job` is called in 60 s slices (its cap), never with a `timeoutMs`.
- [ ] **D3. The stall window.** The batch-retry stall (default 18 s) sits between two limits:
  - above the core intent timeout (15 s, `CORE_INTENT_TIMEOUT_MS`), meant to force a re-send;
  - below the health monitor's restart (3 pings, 10 s apart), so the app does not restart the core under the test.
  - The plan refuses a stall of 15 s or less, and of 20 s or more (two ping intervals: three failed pings fit in about 22 s) (S3).
  - Open: the first live run (2026-11-06) logged no `RPC_TIMEOUT` and no re-send, and its first reply was `ok` after the
    stall. The step therefore proves "lands exactly once across a stall"; it does NOT yet prove the re-send path.
    Check the app log for a re-send line before claiming that.

## E. The binary: what was proven, on what

- [ ] **E1. A clone.** The core under test is an APFS clone of the binary named, staged in `<scratch>/approot/resources/sas-core/<arch>/`.
  - It is never written into a tree's `resources/`, and never symlinked into the lab, so a lab rebuild mid-run cannot change it.
  - The `identity` step checks that the app's child really is that file (realpath) and that it listens on the proof port.
- [ ] **E2. Which build.** The report names the build (lab or production, from `--check-only`) and the binary's source path and mtime.
  - A lab debug build has the guarded allocator, so an allocation in the audio callback aborts it. Timings from a debug build are not evidence.
  - Whether the core predates D31 track B shows up in the tier's S-504 note ("sends no openEpoch").
- [ ] **E3. Never cargo.** The proof never builds the core (no cargo in the lab). A release build comes from the engine session or a lab worker.

## F. What the steps prove, and what they do not

- [ ] **F1. A GAP is only the named code.** A GAP is the named typed refusal (`unsupported_in_core_project` for `dsl_track_create` until core B4). Any other refusal on that step is a FAIL (`judgeStep`).
- [ ] **F2. The seed.** The seeded tracks arrive over the core wire (`track.insert`, actor `cli`), behind the app's back. The step passes only once the app's own `dsl_list_tracks` lists them, which proves the S3 store follows `intentApplied` from another client.
  - It does not prove the app can create a track itself: that is the gap in F1.
- [ ] **F3. Read back, not trusted.** MIDI, mix (Kick's volume and Snare's mute), undo / redo, reorder (`dsl_list_tracks` order) and app data (exact `bpm` and `genre`) each read their change back through a different tool than the one that wrote it.
  - `arrangement_undo` passes only on success or a known typed code (`no_arrangement`, `no_change`).
  - A write's `success: true` is not evidence on its own.
- [ ] **F4. Once, not merely landed.** The batch retry passes when the change lands exactly once: one `intent.batch` in `project_intent_log` after the stall.
  - Two entries means a double apply, the D31 failure this exists to catch.
- [ ] **F5. Persisted.** Close / reopen passes only when the reopened document still has every change: both tracks and their order, Kick's 2 notes and volume, Snare's mute, the musical context (bpm 101, techno), the project notes and the panel data. It is a SKIP (not a PASS) when nothing was seeded. "Switch back" alone does not count.
- [ ] **F6. Coverage.**
  - Covered: S1 (launch, identity), S2 (new, close, reopen), S3 (the store's reads), S4 (scene, MIDI, mix, undo / redo, reorder), S5 (panel data through `pluginHost:invoke`), S6 (app data, notes), S7 (lyrics description, arrangement undo) and S-504 (a batch across a stall).
  - Not covered: freeze, render, export, decks, recording and instruments. Those are `unsupported` on core projects (doc 12 §4) and need their own proof once served.

## G. Before a run counts as evidence

- [ ] **G1.** The app's `dist/` was built from the tree under test, and the run's detail names that tree.
- [ ] **G2.** The better-sqlite3 the proof loads is a copy (`--sqlite-electron`), never a rebuild of the shared `node_modules` (since better-sqlite3 13 is N-API, a plain clone of the tree's package works).
- [ ] **G3.** `core-proof-results.json` is kept with the report: the verdict of every step, its time and its detail.
- [ ] **G4.** After the run:
  - no process of ours is left;
  - the scratch home is kept for the logs at `<scratch>/home/Library/Application Support/signals-and-sorcery/logs/`, or removed with `rm -rf <scratch>` (it carries the marker);
  - the real profile fingerprint is unchanged.
