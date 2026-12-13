# Review Sweep — 2026-08-13

Fresh-perspective re-review of the 2026-08-02 → 2026-08-13 push (`c2d8c612..64231e8f` + sibling repos), plus the Windows bug hunt and the test-tier hardening that came out of it. Working doc — grows as the sweeps land. Sections marked ⏳ are in flight.

**Companion work in the same effort:** Tier-1 concurrency tests (Phase 3), the opt-in `test:stress` tier (Phase 4), cross-platform scripts + Windows CI (Phase 5).

---

## 0. Commit plan (awaiting Steve's approval — nothing committed; explicit paths only)

The working tree maps onto these batches (`sas-inference/` untracked = Steve's, untouched). Suggested commits, in order:

1. **fix(win): shared file-url/retry-fs utils + file:// URL parsing (W1)** — `sas-app/src/shared/file-url.ts sas-app/src/shared/retry-fs.ts sas-app/src/shared/__tests__/file-url.win32-sim.test.ts sas-app/src/shared/__tests__/paths.win32-sim.test.ts sas-app/src/shared/__tests__/retry-fs.test.ts sas-app/src/main/tools/audition-tools.ts sas-app/src/main/tools/stem-tools.ts sas-app/src/main/tools/audio-analysis-tools.ts sas-app/src/main/services/plugin-protocol.ts sas-app/src/main/services/__tests__/plugin-protocol.test.ts sas-app/src/renderer/components/CrashInfo.tsx` ⚠ includes one adapted assertion in plugin-protocol.test.ts (URL now properly %-encoded).
2. **fix(win): platform-aware Ableton export root (W2)** — `sas-app/src/main/services/ableton-export-service.ts sas-app/src/main/services/__tests__/ableton-export-root.win32-sim.test.ts`
3. **fix(win): dev preflight — CIM instead of wmic, canon path match, exact netstat parse (W3)** — `sas-app/scripts/preflight-dev.js sas-app/scripts/utils/port-checker.js sas-app/scripts/__tests__/preflight-dev.win32-sim.test.ts`
4. **fix(win): retry EBUSY/EPERM on delete/rename-while-open (W4)** — `sas-app/src/main/services/pack-download-service.ts sas-app/src/main/services/user-sample-library-service.ts sas-app/src/main/services/audio-tool-installer.ts sas-app/src/main/services/OE-preset-installer.ts sas-app/src/main/services/stem-splitter-installer.ts sas-app/src/main/services/layer-render-service.ts sas-app/src/main/services/scene-render-mastering-service.ts`
5. **fix(win): CLI 127.0.0.1, execPath connector, the old DAW CRLF, windowsHide, portable audio paths (W5)** — `sas-app/cli/api-client.ts sas-app/src/main/plugin-connector.ts sas-app/src/main/surge-manager.ts sas-app/src/main/services/audio-engine-manager.ts sas-app/src/main/index.ts sas-app/src/main/services/audio-path-utils.ts sas-app/src/main/services/__tests__/audio-path-utils.win32-sim.test.ts`
6. **fix(win): packaging — delete dead electron-builder.yml, afterPack works on win (W6)** — `sas-app/electron-builder.yml sas-app/scripts/fix-python-framework.js sas-app/scripts/__tests__/fix-python-framework.win32-sim.test.ts` ⚠ file deletion (dead config carrying deleteAppDataOnUninstall:true).
7. **fix(playback): render-lock gates on dsl_play/play_scene/render_to_performance + preview scene-bars (sweep P0s)** — `sas-app/src/main/tools/transport-controls.ts sas-app/src/main/workflows/play-scene.ts sas-app/src/main/workflows/render-to-performance.ts sas-app/src/main/services/prerequisite-graph.ts sas-app/src/main/services/prerequisite-graph.generated.ts sas-app/src/main/services/__tests__/prerequisite-graph.test.ts sas-app/src/main/__tests__/play-paths-render-lock-gate.test.ts sas-app/src/main/services/audio-preview-service.ts sas-app/src/main/services/__tests__/audio-preview-scene-bars.test.ts sas-app/src/main/tools/track-freeze-tools.ts sas-app/src/main/tools/animate-tools.ts sas-app/src/main/tools/__tests__/animate-tools.test.ts` ⚠ two adapted expectations in prerequisite-graph.test.ts (chain legitimately grew).
8. **test(concurrency): Tier-1 suites + 16-limit reservation + FX param-cache invalidation** — `sas-app/src/main/services/plugin-host-impl.ts sas-app/src/main/tools/fx-rack-tools.ts sas-app/src/main/tools/fx-tools.ts sas-app/src/main/tools/fx-chain-tools.ts sas-app/src/audio-engine/__test_helpers__/mock-OE-engine.ts sas-app/src/main/services/__tests__/tool-registry-concurrent-tools.test.ts sas-app/src/main/services/__tests__/multi-plugin-host-concurrency.test.ts sas-app/src/main/services/__tests__/param-cache-invalidation.test.ts sas-app/src/main/services/__tests__/job-manager-concurrency.test.ts sas-app/src/__tests__/integration/api-server-jobs-wait.test.ts sas-app/src/audio-engine/__tests__/write-queue-backpressure.test.ts sas-app/src/main/tools/__tests__/fx-param-cache-invalidation.test.ts sas-app/src/music-engine/__tests__/database.test.ts sas-app/src/main/workflows/__tests__/gates.test.ts sas-app/src/layers/implementations/__tests__/tool-execution.layer.test.ts sas-app/src/layers/implementations/__tests__/intent-analysis.integration.test.ts sas-app/src/test/integration/project-binding.integration.test.ts` ⚠ 4 de-flaked existing tests + 1 orphan deletion (approved in plan).
9. **feat(test): opt-in test:stress tier + cross-platform scripts + root CI** — `sas-app/jest.config.js sas-app/jest.stress.config.js sas-app/scripts/run-stress.js sas-app/scripts/diff-stress-baselines.mjs sas-app/src/__tests__/integration/audio-engine/engine-test-client.ts sas-app/src/__tests__/integration/stress sas-app/package.json sas-app/tsconfig.scripts.json sas-app/scripts/clean.js sas-app/scripts/make-executable.js sas-app/scripts/stage-mattergraph.js sas-app/scripts/dev.js sas-app/scripts/electron-dev-safe.js sas-app/.github/workflows/ci.yml sas-app/.github/workflows/release.yml .github/workflows/sas-app-ci.yml .github/workflows/sas-app-release.yml scripts/build-workspace-deps.js`
10. **docs(audit): 2026-08-13 review sweep report + Sweep A ledger** — `audit/2026-08-13-review-sweep.md audit/2026-08-13-sweep-a-ledger.json`
11. **sas-plugin-sdk repo:** `ci: run the jest suite before npm publish` — `.github/workflows/publish.yml` (remember the merge-not-rebase rule before pushing sdk).
12. **fix(arranger): fresh brain bundle + seam-bed timeouts + bed-dir cleanup + artistGainDb clamp (sweep B P1s)** — super-repo: `sas-gateway/vendor/generator.mjs sas-gateway/app/services/arranger/seam_bed.py sas-gateway/app/worker/render.py sas-gateway/tests/test_arranger_seam_bed_timeouts.py sas-app/src/main/services/arranger/push-service.ts sas-app/src/main/services/arranger/__tests__/artist-gain-clamp.test.ts audit/2026-08-13-sweep-b-ledger.json` ⚠ vendor/generator.mjs is a build artifact of sas-arranger/packages/generator (unchanged source; bundle was stale).

## 1. Windows fix ledger (Phase 1 — code complete, pending commit approval)

Baselines before any change: `npm test` 783/783 suites green, tsc clean, eslint 0 errors (197 known warnings), gateway pytest 372 green.

New shared utils (canonical targets for the fixes + their tests):
- `sas-app/src/shared/file-url.ts` — dependency-free (renderer-safe) `pathToFileUrl` / `fileUrlToPath` / `tryFileUrlToPath`, injectable platform, parity-tested against node:url.
- `sas-app/src/shared/retry-fs.ts` — `retryOnBusy` / `retryOnBusySync`: bounded exponential retry for EBUSY (all platforms) + EPERM/EACCES (win32-only, where they're transient delete-while-open/AV signals).

| Batch | Defect | Fix | Regression tests |
|---|---|---|---|
| **W1** file:// URLs (P0) | `url.slice('file://'.length)` leaves `/C:/…` (audition broken on Windows; stem/analysis tools also skipped %-decoding); `` net.fetch(`file://${p}`) `` parses `C:` as URL host (every `sas-plugin://` asset 404s); CrashInfo same concat | `tryFileUrlToPath`/`pathToFileUrl` at all 5 sites: `audition-tools.ts`, `stem-tools.ts`, `audio-analysis-tools.ts`, `plugin-protocol.ts`, `CrashInfo.tsx` | `file-url.win32-sim.test.ts` (33 tests incl. round-trips + node:url parity); 2 new cases in `plugin-protocol.test.ts` (one existing assertion adapted: URL is now properly %-encoded — intent preserved, asserts decoded form) |
| **W2** Ableton export root (P0) | `ABLETON_EXPORT_ROOT` hardcoded `~/Library/...` — Windows exports "succeed" into a dir Live never reads; leaked into Settings display | Platform-aware `getAbletonExtensionsDataRoot()` (win32: `%APPDATA%\Ableton\Extensions Data`); Settings display fixes itself via the shared const. ⚠ Needs one-time path confirmation on the Windows box | `ableton-export-root.win32-sim.test.ts` |
| **W3** dev preflight (P0) | Case/separator-sensitive repo matching + removed-on-Win11-24H2 `wmic` → every Vite holder "foreign" → `electron:dev` permanently blocked; `findstr :5173` also matches `:51730` + remote columns — and `killProcessOnPort` would taskkill those PIDs | `canonWin32` matching, `describePidWin32` via `Get-CimInstance` (execFileSync, no cmd), `parseNetstatListeners` exact local-port LISTENING parse used by find + kill paths, platform-aware hint text | `preflight-dev.win32-sim.test.ts` (14 tests) |
| **W4** delete-while-open (P1) | Windows EBUSY/EPERM on rm/rename of files the engine or AV holds: pack install swap + disable, user-pack remove, 3 installers' clean-room wipes, layer-stem move (fallback also unguarded), mastering rename-over-fresh-render | `retryOnBusy(Sync)` wraps at 9 sites across 7 services | `retry-fs.test.ts` (12 tests) covers the retry contract; call-site wraps are behavior-preserving on the happy path (existing 169 tests across the 7 services' suites stay green) |
| **W5** small high-confidence (P1) | CLI `localhost:7655` → ::1-first = ECONNREFUSED on Windows; plugin-connector spawns bare `node` (absent on end-user machines); OldDAW.ini CRLF leaves `\r` in vstpath64 paths; engine start/stop netstat/tasklist/taskkill flash console windows; `.sasproj` stores backslash rel paths + case-sensitive prefix → absolute-path fallthrough (cross-OS-broken documents) | `127.0.0.1`; `process.execPath`; `\r?\n` split + trim; `windowsHide: true` ×4; `audio-path-utils` platform-parameterized — always stores posix, resolves legacy `\` rows, case-insensitive prefix on win32 | `audio-path-utils.win32-sim.test.ts` (12 tests incl. cross-OS round trips); rest covered by existing suites (156 tests green) |
| **W6** packaging landmines | Dual electron-builder config: dead `electron-builder.yml` carried `deleteAppDataOnUninstall: true` (uninstall would wipe the music library if it ever won), placeholder team id, nonexistent icons. **Proof it's dead:** `dist/builder-effective-config.yaml` (from the 08-08 build) matches `package.json build` exactly; its `signalsandsorcery://` protocol block is referenced nowhere. afterPack hook returned early with no `.app` → mac binaries shipped in the NSIS installer AND `Resources/shared` (required by out-of-asar MCP server) never staged on Windows | Deleted `electron-builder.yml` (nothing ported — nothing live in it); hook reworked: `resolveResourcesDir` handles mac + flat win/linux layouts, arch strip knows `win32-x64`, `copySharedToResources` runs everywhere, framework fix stays mac-gated | `fix-python-framework.win32-sim.test.ts` (7 tests, real tmp-dir layouts) |

Gate after all batches: **GREEN** — `npm test` 790/790 suites (12,536 passed; +7 suites / +98 tests over baseline), tsc clean, eslint 0 errors / 197 warnings (unchanged baseline).

**Deferred to the Windows box (cannot verify from macOS):** Ableton `Extensions Data` location confirmation; `electron-builder --win --dir` effective-config sanity check; `Resources/shared` presence in a fresh win build.

**Known-issue list NOT fixed here (P3 / report-only, for Steve's triage):**
- `sanitizeFilename` (midi-file-writer.ts) misses trailing dots/spaces + reserved device names (AUX/CON/NUL/COM1) → broken folder names / rejected files for scenes/tracks with such names on Windows.
- `project-import-service.ts:984` name sanitize preserves trailing spaces → recorded `engine_project_id` can point at a path Windows silently normalized away.
- Save-As `defaultPath` unsanitized (`:` `?` `*` `|` legal on mac, rejected by the Windows dialog).
- `embedded-relay-server.ts` binds `0.0.0.0` (firewall prompt) and appears to have **no callers** — recommend deletion.
- `plugin-host-mixins/instrument.ts:334` splits a non-posix-normalized path on `/` (cosmetic: preset display name becomes the whole path on Windows).
- `~\` (backslash after tilde) not expanded in fs-tools/audio-analysis/stem-tools resolvePath.
- `pack-download-service.ts:706` `statSync().dev` is not a reliable volume discriminator on Windows (disk-space preflight can check the wrong drive; EXDEV fallback still saves it).
- Surge installer 3-min timeout kills only PowerShell, orphaning a child installer (no process groups on Windows).
- `release.js` POSIX shell-outs (`cp -R`, `fetch_weights.sh`) currently unreachable on win32 but one refactor away — cross-platform them when the Windows stem-splitter path lands.

## 2. Review sweep ledger (Phase 2)

### Sweep A — sas-app main process: COMPLETE

18 agents (9 reviewers/auditors → refuters → adjudicator), ~3M tokens, 39 min. **58 raw findings → 51 confirmed (2 P0, 2 P1, 21 P2, 26 P3), 3 killed, 0 contested, 37 classed mechanical.** Full machine-readable ledger with evidence quotes, proposed fixes, and per-file coverage: **`audit/2026-08-13-sweep-a-ledger.json`**.

**The headline findings:**
- **P0 x-render-lock-01/02 + P1 -03 — three ungated playback paths.** `dsl_play` (the primary agent "play it" tool), `play_scene` (which also flips every scene's mute), and `render_to_performance` (renders AND starts loop-b) all started audio with NO render-lock gate — inside a freeze/transition/arranger-push stop-the-world window. **FIXED** (same `requireTransitionNotRendering` gate as deck_play, at `transport-controls.ts`, `play-scene.ts` `runPlayScene`, `render-to-performance.ts` `runRenderToPerformance`) + 5-test regression suite `src/main/__tests__/play-paths-render-lock-gate.test.ts`.
- **P1 freeze-trim-01 (risky — reported, not fixed):** duplicating a scene containing a frozen track yields a permanently SILENT clone (disabled chain deep-copied, stem clip not copied, no track_freezes row, reports frozen:false — no rescue path). Fix needs a design decision (re-enable clone chain vs clone the freeze).
- **P2 interop-seams-04 — dead SQL, real damage:** `audio-preview-service.resolveSceneBars` queried a nonexistent `scenes` table; the throw was swallowed and **every agent audio preview rendered 4 bars regardless of scene length**. **FIXED** (loop_sections + project scoping; dead `musical_context` lookup replaced with `extracted_key`) + regression suite `audio-preview-scene-bars.test.ts`. Twin dead query in `inspect-tools.ts:569` still pending (it has a working fallback).
- **P2 interop-seams-05 (risky):** deck-load-service clone mapping/volume-restore queries a nonexistent `tracks.loop_section_id` column — clone mappings + volume restore silently never happen. Mechanical half (column name) possible, but the display-name correlation needs a real identity channel — reported.
- **P2 interop-seams-01:** the arranger-push silence belt keys on `tracks.midi_hash`, which nothing ever writes — silent synth stems get sealed and cache-served. Reported (fix touches the push gate design).
- **P2 freeze-trim-03 — description lie:** `scene_freeze` claimed transition scenes work; handler refuses them. **FIXED** (description now states the refusal).
- **Also independently found by the sweep and already fixed earlier today:** the duck-without-sources dead guidance (animate-mattergraph-11) and the FX-reorder param-cache invalidation gap (the C-sweep hypothesis surfaced early via Phase 3's A3 work).

**Remaining Sweep A fix queue** (34 mechanical + 8 risky/report-only, prioritized in the JSON ledger): alt-track enforcement on the scene-switch fast path, alt filtering in scene-mastering re-render + exportTrackAudio + mattergraph context render, arranger-tools error envelopes + empty-jobId poll + upload timeout scaling, describeActiveRender/toast copy for new lock kinds, machine codes on deck-load refusals, transport-bridge re-sync after lock release, mattergraph output-name collisions + sidecar leaks + index-cache stall, animate tools visible while panel disabled, ping-in-flight invalidation gap, connection-manager log chatter, engine-manager start-guard window, panel-bus resurrection race, ArrangerPanel mount-time job discovery. Each entry in the JSON carries a proposed fix + regression-test sketch.

### Sweep B — arranger cloud (gateway/generator/inference): COMPLETE

13 agents. **45 raw findings → 39 confirmed (5 P1, 12 P2, 22 P3), 0 killed, 0 contested, 22 mechanical.** Full ledger: **`audit/2026-08-13-sweep-b-ledger.json`**. (First run died at the adjudicator on a session usage limit; resumed from cache.)

**Deploy-critical, FIXED: the vendored brain was STALE (x-contract-drift-01, P1).** `sas-gateway/vendor/generator.mjs` was brain-**0.12.0** with zero `artist_gain_db` — a gateway deploy from this tree would have silently dropped the artist-mix-carryover feature the app now unconditionally emits (the 948d4bb3 failure class again). **Rebundled to brain-0.13.0** (verified: version string + `artist_gain_db` ×3; generator vitest 133/133; gateway pytest green against the fresh bundle). The missing freshness guard is its own reported finding (x-contract-drift-04). ⚠ The pending "deploy gateway+brain FIRST" plan was running on the stale bundle — re-verify before deploying.

**Other P1s:**
- **seam_bed subprocess hangs (FIXED):** all three subprocess sites (`_tool`, `_detect_key`, ffmpeg ingest) had NO timeout — one hung child wedged the render thread forever while the heartbeat kept the job from being reaped. Now timeboxed, converting hangs into the designed `BedSkip` fail-soft; +3 gateway tests incl. a guard that any new `subprocess.run` in seam_bed must carry `timeout=` (375 pytest green).
- **Bed-dir disk leak (FIXED):** `jobs/{id}_beds` was never cleaned — tens of MB per bedded render accumulating on the fixed 50GB Fly volume until disk-full. Now rmtree'd in a finally.
- **Presigned uploads unbounded (reported, mechanical):** `presign_put` never signs ContentLength, finalize rejects size mismatches but never deletes, no the old DAW — any authenticated user can store unbounded unaccounted bytes in Tigris.
- **Quota reserve/record non-atomic (reported, risky):** a crash or duplicate `begin_push` between the two commits permanently strands `bytes_reserved` with NO recovery path (not even project deletion clears it).

**Also fixed now (P2 mechanical, sas-app side): artistGainDb clamp** — parked fader + deep engaged bus composed below the gateway's [-96,24] bound and 422'd the ENTIRE push over an audibly-silent track. Clamped at emission (`clampArtistGainDb`) + 4-test suite.

**Notable reported backlog (see JSON for all 39):** BAD-seam verdicts dropped on the mechanical remix path so rejected beds are reused byte-identically forever (generator-brain-01/02 — the epoch salt is dead code there); silent zero-padding accepts dead beds permanently (seam-bed-03); `scene_id` path traversal into worker output paths (worker-03); unbounded `performance_stack` render size (worker-04); `reserve_render` consumed on failures with no release (quota-03); dead `expired/failed` bundle states = reservations held forever (quota-04); GPU warm-up fires before quota gates (429'd users keep the L4 warm); client/server canonical-JSON float divergence can break the seal hash (x-contract-drift-07, risky); every draft stamped `flat-0.1.0` regardless of producer (provenance lies, x-contract-drift-06).

### Sweep C — C++/SDK/panels: COMPLETE

11 agents. **35 raw → 31 confirmed (0 P0, 0 P1, 8 P2, 23 P3), 3 killed, 0 contested, 15 mechanical.** Full ledger: **`audit/2026-08-13-sweep-c-ledger.json`**. The native/SDK layer held up best — no severity above P2.

**Top items (all reported, none auto-fixed — several interact with version-policy or need native rebuilds):**
- **sdk-diff-01 (P2):** anchor-mix's auto-engage made `getPanelBusState` a *mutating read* (writes the panelBus blob, realizes an engine folder) while the coverage ledger still says `read` and `PLUGIN_SDK_VERSION` never moved — recommend bumping to 2.70.0 and reclassifying (or adding an inspect-only path so `dsl_bus_inspect` stays a true read).
- **timbre-host-02 (P2):** a TOCTOU the earlier param-cache fix doesn't cover — `setSynthParameters` in flight across an invalidation re-caches the PRE-mutation table afterward, resurrecting the 54edb84b stale-origin bug under interleaving. Fix sketch: per-track epoch counter.
- **timbre-host-03 (P2):** sub-64-param instruments (and the mid-load window) rebuild `relativeBase` every call → cumulative morph drift; delta 0 stops restoring the anchor.
- **export-devx-01 (P2):** cancel/failure during pack streaming strands the partial zip (up to ~26 GB) — `tempZipPath` is only recorded after the download resolves, so every cleanup site misses it.
- **timbre-host-06 (P2, report-only):** TimbreGraph morph gestures write ABSOLUTE persisted fader levels on six tracks — clobbering the user's mix, contradicting its own "must not fight the mixer" doctrine.
- **engine C++ (report-only, need rebuilds):** SceneRenderer's mute/solo/transport restore isn't RAII (an exception mid-render strands mute state + skips transport resume); Ducker/MotionFilter audio-thread `shared_ptr` copies can free heap on the realtime path; `deleteScene` doesn't clear `m_soloedSceneId`; audio-tool `cmd_mix` parses `pan` only when `gain` is present (latent — compiler always sends gain) + EXTENSIBLE-float WAVs summed as int32 garbage.
- **Ecosystem hygiene (P3 mechanicals):** the SDK's own `PLUGIN_SDK_VERSION` constant re-drifted (2.68.0 vs package.json 2.69.0 — the exact drift fixed once before); 11 sibling manifests pin `minHostVersion '1.0.0'`; the Ableton extension's manifest is missing `renderedOnly` one commit after its "KEEP IN SYNC" contract was written, and silently falls back to importing an OLD bundle on unsupported schemaVersion; `arranger_export_ableton` classifies errors by substring-matching prose (the codified no-hardcoded-heuristics violation); MixAssets Shuffle-All can double-pick the same sample.

## Sweep totals

| Sweep | Agents | Raw | Confirmed | Killed | Contested | Fixed this session |
|---|---|---|---|---|---|---|
| A — sas-app main process | 18 | 58 | 51 (2 P0, 2 P1) | 3 | 0 | 6 (both P0 gates, P1 gate, preview bars, freeze desc, duck msg) |
| B — arranger cloud | 13 | 45 | 39 (5 P1) | 0 | 0 | 4 (stale brain bundle, seam timeouts, bed-dir leak, gain clamp) |
| C — C++/SDK/panels | 11 | 35 | 31 (0 P0/P1) | 3 | 0 | 0 (native/version-policy — all reported) |
| **Total** | **42** | **138** | **121** | **6** | **0** | **10 + 2 found by new tests** |

## 3. Test-tier work (Phases 3–5)

### Phase 3 — Tier-1 concurrency tests (COMPLETE): 8 new suites, 62 new tests, 2 real bugs found & fixed

| Suite | Result |
|---|---|
| `tool-registry-concurrent-tools.test.ts` (5) | Chokepoint contracts HOLD: result isolation, AsyncLocalStorage provenance isolation, per-call event stamping, approval-gate inheritance, same-key idempotency sharing |
| `multi-plugin-host-concurrency.test.ts` (5) | **Found+fixed: 16-track limit check-then-act race** — 20 concurrent creates all passed (`plugin-host-impl.ts:495`); now reserves a slot synchronously (`pendingTrackCreations`), exactly 16 admitted, failed creates release their slot |
| `param-cache-invalidation.test.ts` (9) | Full invalidation matrix green; **found+fixed: FX move/remove tools never invalidated the param cache** (`fx-rack-tools.ts` ×2, `fx-tools.ts`, `fx-chain-tools.ts`) + `fx-param-cache-invalidation.test.ts` (5) |
| `job-manager-concurrency.test.ts` (10) + `api-server-jobs-wait.test.ts` (5) | N-parallel jobs, multi-waiter, waiter-timeout isolation, diamond deps, cancel cascade — all hold, incl. over real HTTP long-poll |
| `write-queue-backpressure.test.ts` (6) | TCP pause/FIFO-flush/re-pause, queue rejection, reconnect classification (never-sent replays; maybe-applied mutations don't; reads do) — all hold |
| `animate-tools.test.ts` (15) | **Found+fixed: duck-without-sources returned a misleading generic message** (dead duck-specific guidance made reachable) |
| De-flake (4 suites edited) | Wall-clock assertions out of the default gate: `database.test.ts` → EXPLAIN QUERY PLAN index assertion; upper bounds dropped in gates/tool-execution/intent-analysis |
| Orphan file | `src/test/integration/project-binding.integration.test.ts` DELETED (never ran under any config; tested the removed MCP-child architecture; 13 modern suites supersede it) |

Pending from Phase 3: mattergraph render-guard + tools tests (A6) — deferred to ride with the mattergraph fix batch from the sweep ledger.

### Phase 4 — `test:stress` tier (SCAFFOLDING COMPLETE, first live run pending)

- `npm run test:stress` → `scripts/run-stress.js`: refuses if ports 9998-10010 occupied (app running), refuses without the engine binary, hard 20-min timebox (`SAS_STRESS_TIMEBOX_MS`).
- `jest.stress.config.js` + shared engine on port 20997+ (globalSetup/teardown), `EngineTestClient.attach()` mode (connect-only, stop() never kills), services wired via the EXISTING `setAudioEnginePort` seam — zero production changes needed.
- `jest.config.js` ignore entry added — `npx jest --listTests` count unchanged (798): no leak into `npm test`.
- Suites: `metrics-under-load.stress.test.ts`, `project-churn.soak.test.ts` (structural asserts only; cpu/xruns/durations RECORDED). Baselines fold to `stress-baselines/` via jest reporter; `npm run test:stress:diff` compares runs (⚠ at ≥20% drift, informational).
- **First live run requires the app closed + Steve's go-ahead.** Same session should verify-and-unskip `performance-metrics.test.ts` in test:engine (its skip premise is stale — the C++ RPC exists at IPCServer.cpp:3648). Remaining suites (render-lock-vs-engine, multi-plugin-session, load-guard-thresholds, resource-sharing) land after the harness's first live validation.

### Phase 5 — cross-platform scripts + Windows CI (CODE COMPLETE; CI legs verify on first push)

**Cross-platform npm scripts** (cmd.exe-fatal constructs removed; per-machine Git-Bash `script-shell` no longer required for these):
- `scripts/clean.js` (rm -rf with an inside-repo guard), `scripts/make-executable.js` (chmod, win32 no-op), `scripts/stage-mattergraph.js` (mkdir/cp/$HOME chain ported).
- `tsconfig.scripts.json` + `ts-node -P` replaces the single-quoted `--compiler-options '{"module":"CommonJS"}'` in verify-resources / verify:plugin-dists / audit:tools / **generate:prereq-graph (the pretest — this alone unblocked `npm test` on Windows)**; env prefixes via cross-env.
- `scripts/dev.js` `sleep 2` → Atomics.wait; `electron-dev-safe.js` referenced a nonexistent `build:mcp` (broken on ALL platforms) → `build:main`.
- Verified on mac: generate:prereq-graph, verify-resources 20/20, audit:tools (runs; its exit-1 is PRE-EXISTING drift — three `rack-operations.ts` graph entries whose prereq imports moved — untouched by this effort, worth its own cleanup), clean.js guard + positive path.

**CI — the big discovery: sas-app had NO working CI at all.** The git repo root is `sas-platform/`; `sas-app/.github/workflows/{ci,release}.yml` were never registered (GitHub only loads root workflows; only `audio-tool-linux` ran). Delivered:
- **Root `.github/workflows/sas-app-ci.yml`** — mac + windows matrix, Node 20, tsc + eslint strict on BOTH from day one, `npm test` with `continue-on-error` on the Windows leg only (800 suites never ran on win32 — burn down, then flip strict: tracked here). Bootstraps `file:` deps via new root `scripts/build-workspace-deps.js` (topo order SDK → 14 panels → Errantry pkgs; selective `git submodule update --init` — NOT recursive, which would hit the private OE mirror).
- **Root `sas-app-release.yml`** — the dead release workflow relocated + fixed (Node 18→20; tests now GATE — was `continue-on-error: true`; v4 actions; monorepo paths) but **workflow_dispatch-ONLY**: the canonical flow remains local `scripts/release.js`, and this cloud path needs one supervised run (signing + GCP secrets unverified) before any tag trigger returns.
- Dead `sas-app/.github/workflows/` files deleted; `sas-plugin-sdk` publish.yml now runs `npm test` before publishing.
- **Verify on first push:** watch both matrix legs; iterate the Windows jest baseline; flip `continue-on-error` off.
