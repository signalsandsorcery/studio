# S855 packaged smoke isolation — prerequisite slice

Status: **startup deliberately refused**, including with a valid isolation plan. This is not a headless adapter, an operational smoke mode, or release evidence. The later D653/D660 source slice makes this candidate Rust-only; post-edit Jest validation is pending.

The first import in `index.ts` executes `packaged-smoke-bootstrap.ts` before Electron, logging, storage, plugin services or engine clients. Outside explicit `SAS_PACKAGED_SMOKE`, it returns without inspecting paths. A malformed explicit value refuses rather than silently taking the ordinary startup path.

The guard accepts only an empty, canonical, uid-owned mode-0700 directory directly under `/private/tmp`, named `sas-packaged-smoke-<32 lowercase hex digits>`. It requires exact HOME/CFFIXED_USER_HOME/TMPDIR/userData locations and ports 21843/21850/21870, records the engine fallback range through 21862, requires dummy audio and isolated HOME, and refuses inherited engine selectors, unknown SAS overrides and loader overrides. Only the constrained root is inspected; no live home/database/plugin metadata is inspected. Existing root entries, including markers or symlinks, are refused. It creates nothing and launches nothing.

Even a valid root ends with `PACKAGED_SMOKE_CUTOVER_PENDING`. This prevents app startup, connect/reconnect scans, plugin loads, orphan killing and fallback from being reachable through the smoke entry point today. App-side scan suppression, track-pool refusal, RPC denial and owned lifecycle hooks are now integrated (below); this does **not** prove native plugin confinement. The inspection is not a filesystem sandbox or a reservation against concurrent replacement. No code may remove the refusal based solely on this validation.

## Proposed next reviewed implementation

1. A launcher creates the private root, establishes OS-level filesystem/network confinement before Electron starts, and reserves/checks all listed ports. Reject occupants; never kill them. This is needed because Electron itself can initialize before JavaScript and HOME cannot hide system plugins. The future adapter must establish and retain this confinement for descendants as well.
2. Bootstrap creates only the specified scratch children, sets Electron home/appData/userData/sessionData/logs/temp before importing services, validates the resulting canonical paths, and uses the same root for project/render/core-child caches. Environment allowlisting must be applied before native spawn; never inherit arbitrary binary/data overrides.
3. Add an independent smoke policy to every app plugin scan/load/track-pool entry and both shared/fresh RPC writers. Do not loosen the existing dev-only guards. Permit only reviewed synthetic operations, with confined project paths and no installed plugin content; reject unsupported operations rather than returning fake success. Reapply on reconnect.
4. AudioEngineManager must refuse non-core profiles in smoke mode without changing the normal engine default. Skip all orphan-kill paths, forbid fallback/attach to existing listeners, enforce the selected native confinement contract, retain owned child identity, and bound startup/restart/teardown. Late descendants and cleanup failures must fail the proof. Do not trust an environment string as proof that a native child cannot discover/load installed plugins.
5. Separately review the default Rust cutover and ordinary `create_project` routing. Only then implement the mounted-candidate adapter with synthetic mutation/readback/reopen and successful owned-process cleanup before writing a receipt.

Production changes beyond this guard/bootstrap slice require the parent's design review. These are outstanding requirements, not claims implemented by this patch. The accepted 21-file release pipeline remains unchanged. Its adapter and cutover gates remain pending.

## Validation scope

Source and mocked tests only; no app/native launches, signing, uploads or publication. Tests cover malformed mode, confined layout, unsafe paths, missing/mismatched port configuration, inherited overrides, ownership/mode/symlinks/canonical mismatch/stale roots, failed inspection, valid-plan refusal, and compiled import ordering before app services. Existing engine/trial tests confirm ordinary behavior.

Prior full-suite baseline remains two failures: `trial-core-guards-wire.s700` expects a scan suppressed by the mandatory isolation environment, and `song-lyrics-sdk-parity.s406` is the known parity baseline failure. This slice does not claim a new full-suite green result.


## Integrated lifecycle slice

`services/packaged-smoke-lifecycle.ts` defines the injected `SmokeLaunchIO` join. There is deliberately no production installer yet. The reviewed external launcher must supply authoritative endpoint ownership, confined native launch (including readiness/check-only children), all-port vacancy inspection, and verified descendant termination. A boolean environment claim is insufficient. `ownsEndpoint` is a synchronous ownership lease: the adapter must revoke it on exit, replacement or identity uncertainty. The app policy refuses when it is false or throws; it does not independently establish OS ownership.

Actual engine-manager start/status/stop now route through this lifecycle in smoke mode. Non-core profiles, profile switches, independent check-only, orphan killing, fallback and external listener attachment refuse. The legacy quit process sweep is bypassed; only the adapter may terminate its owned tree. The lifecycle bounds calls, coalesces starts, revokes connection rights before teardown, cleans late children after cancelled/timed-out launches, and poisons further use on uncertain launch or cleanup failure. It never treats cleanup timeout as successful teardown.

Both shared and fresh RPC writers require ownership; the shared connect path checks again on every reconnect. The current narrow RPC allowlist is only system.ping, system.version, system.methods and transport.stop. All plugin discovery/loading and synthetic mutation RPCs remain refused until a separate reviewed synthetic-operation policy is added. Both scan suppression paths and track-pool preload honor smoke mode in packaged apps. Surge direct filesystem discovery/install/polling is separately guarded. Ordinary launches retain their previous behavior.

The early bootstrap refusal is unchanged. These source hooks cannot bypass it or manufacture a passing receipt. External confinement, the bootstrap path setup/join, native no-plugin enforcement, functional synthetic policy/adapter, and separate default cutover are still prerequisites.


## Amendment/default-cutover checkpoint (2026-11-23)

Euler amendments bind shared sockets and queued writes to the original runtime/child incarnation, recheck at connection callbacks and drain writes, revoke captured sockets on stop, and recheck fresh handshakes before writing or accepting a response. Smoke RPC failures are not replayed into a replacement child. Synchronous launch throws poison the lifecycle. New mocked tests cover stop, lease loss, same-port replacement, and synchronous throw/retry refusal; they have NOT run since the Jest slot was handed to Lovelace.

D653/D660 source changes make engine selection constant core-only without reading the retired store setting, default the manager/active profile to core, refuse legacy starts/switches, and fail on missing core without legacy-engine fallback. Plain New and create_project use the existing core package route; creation no longer consults the legacy DB first. Legacy switch refusal now precedes its DB lookup. The old music-DB/sample-relocation bootstrap and trial backup gate are removed from startup. Remaining DB-dependent services/features are unfinished parity work, not claimed functional. Production copy conversion refuses before building live-DB dependencies; a separately reviewed isolated snapshot importer remains required.

The agreed next contract join uses SAS_PACKAGED_SMOKE, a direct 32-hex runtime root, nested guard paths, an independent 64-hex nonce, two-phase initialization, and separate control artifacts. The superseded SAS_RELEASE_SMOKE mode now explicitly refuses rather than entering ordinary startup or becoming an alias. Its earlier validator prototype is retained only in owned scratch, outside this source checkpoint. The early pending refusal stays intact. No ack, functional mutation admission, native confinement implementation, or passing receipt is claimed yet.

Validation before amendments/cutover: lifecycle 8 suites / 175 tests passed; cutover baseline 7 suites / 112 tests passed. Post-edit Jest is pending slot return. Latest project-wide typecheck reported the concurrent audioCapture capability type mismatch in core-sample-tracks.ts, outside this slice. Lint of changed files passed. Preserve the original release patch separately; none of its 21 files is changed by this source slice.


## Join-v2 source checkpoint (2026-11-23)

The dedicated `main-entry.ts` dispatcher validates the exact private launcher contract before importing
ordinary startup. `package.json` now selects this dispatcher; ordinary launches still load `index.ts`.
The smoke branch remains unconditionally refused pending joint native review. Mocked bootstrap tests
are not confinement evidence and never generate release receipts.

Concrete source now covers initialized-layout inspection, one-time claim, inherited-group core launch,
listener/process ownership, exact-byte socket HMAC authorization, bounded synthetic tool/RPC admission,
owned cleanup and a secret-free readiness ACK. Settings initialization is explicitly delayed until paths
are set. The MCP endpoint refuses all smoke requests, including direct/stdin transports; the functional
proof uses authenticated HTTP. No plugins, hardware playback or rendering are admitted.

**Known native blocker:** the parent observed `/bin/ps` fail with `EPERM` under inherited Seatbelt.
`packaged-smoke-owned-launch.ts` currently uses that command for authoritative process metadata, so the
adapter cannot be considered runnable under that profile. Inspection errors propagate; they are never
converted into an empty process table or permission to attach/kill. Hegel must first validate a private
non-setuid metadata helper on owned fixture PIDs. Any adopted helper needs a reviewed canonical path,
content hash and fixed arguments bound into the launcher contract; no fallback or policy broadening.
The pending entry refusal explicitly names this requirement.

Actual candidate launch, end-to-end functional proof, broad cutover regression and remaining parity
(including core-owned durable input latency) remain unverified. Session notice hooks were applied from
the parent-reviewed patch; adoption/resync sections were otherwise preserved.
