> Superseded interface: see release-smoke-join-v2.md for the parent-agreed mode/layout and authenticated session. This document preserves the original review context.

# Packaged smoke interface v1 — parent review required

Implementation: release-headless-smoke.js + release-smoke-sandbox.js. No default-Rust, packaged-bootstrap, or native-confinement success is claimed by these source files. Readiness remains pending. No bundle ID, signature, candidate bytes, lifecycle source, or readiness file is edited by this adapter.

## Before Electron

The external launcher uses /usr/bin/sandbox-exec -f <owned profile> <mounted executable>, shell:false, a fresh environment, explicit --user-data-dir/--disk-cache-dir paths inside runtime, and an owned process session. The profile inherits into descendants. Baseline evidence is /private/tmp/sas-gate-sandbox-proof-20261122/results.json: owned sentinel read/list/write denied with SIGKILL; metadata was permitted by that older profile. The expanded profile has NOT yet been exercised on macOS.

Expanded policy: deny all real-account HOME reads/writes, deny system installed-plugin reads/writes (also Data-volume aliases), deny writes outside a fresh adapter-* runtime (except /dev/null), restrict outbound/inbound/bind to explicit IPv4 loopback proof ports, and deny com.apple.cfprefsd.agent / com.apple.cfprefsd.daemon Mach lookups with SIGKILL. These Mach denials matter: client file-write denial alone cannot prevent a daemon from writing real preferences. The existing bundle ID stays intact; no ad-hoc re-signing or plist modification is permissible.

The external parent is not sandboxed; it reads only candidate/source metadata, owned scratch files, and process/socket ownership. It never fingerprints or opens album/live-profile/plugin files. Port reservation checks both IPv4 and IPv6 for API + MCP + the whole engine fallback span. Reservations are released immediately before launch; the app MUST bind exclusively, never evict an occupant or fall back. The adapter checks app/core listener PIDs before every tool call. This is refusal on a race, not an atomic socket handoff.

## Mencius: bootstrap integration (new protocol, not an existing API)

When SAS_RELEASE_SMOKE=1, read SAS_RELEASE_SMOKE_CONTRACT before Electron readiness, store construction, engine start, scans, updater/telemetry/network startup, or any userData consumer. No smoke flag means ordinary behavior. Invalid/incomplete contract means fatal startup refusal, never fallback to the real profile.

Contract JSON: schema:1, kind:sas-packaged-smoke, nonce (64 hex), app/executable, runtime, paths:{home,appData,userData,logs,cache,tmp,projects}, ports:{api,engine,mcp}, ack, engine:{kind:core,selection:default,executable}, policy:{noInstalledPlugins:true,noLegacyEngine:true,dummyDevice:true,loopbackOnly:true,noPortFallback:true}.

Validate canonical paths, no symlinks, fresh owned runtime, isolated HOME/CFFIXED_USER_HOME/TMPDIR, and protected-port exclusions. Configure Electron home/appData/userData/logs/cache paths before consumers; explicitly configure Chromium disk/media caches, crash output and temporary directories inside runtime. Propagate these paths/policy to every child, including core/host-child. Do not detach descendants into new sessions. App sandbox policy enforcement is independent of the legacy dev-only SAS_TRIAL guards: disable scans, preload pools, plugin loading, and real devices in this explicit packaged smoke mode. No installed plugin may be instantiated. Do not call OS credential/preferences/open-url brokers. Disable background external senders; core/API/MCP bind to the exact 127.0.0.1 ports. Avoid all engine-manager orphan-kill/fallback behavior in this mode.

Do NOT set SAS_ENGINE_IMPL, inject experimental.engineImpl, or choose the engine because smoke mode is on. The normal packaged default must already resolve to core. A legacy-engine default or fallback is fatal. Ordinary create_project must create/open a .sasproject under paths.projects using this default.

After initialization, atomically rename a JSON acknowledgement to contract.ack (never publish partially). Echo schema, nonce, paths, ports, policy and engine; add status:ready, packaged:true, pid (Electron main), corePid (owned packaged core). Emit it only after these policies are installed and the API/core are listening. Do not claim default selection if environment/store selected it. The adapter validates every field, executable/process lineage, socket owners, and core system.version. HTTP uses existing /api/v1/execute; no new tools are invented. Bootstrap should keep the scratch API's existing compat auth usable, or coordinate an explicit scratch token protocol before strict auth is enabled.

## Functional receipt

create_project + wait_for_job → scene_create/activate → context and notes writes/readback → second project → project_switch back/readback → project_close (saved) → project_open/readback → final saved close. Job terminal failure/cancellation, stale IDs, unsaved closes, missing bootstrap, wrong identity, readback mismatch or teardown failure cannot pass. Bind the receipt to staged core/child commits, source readiness hash, DMG hash and bundle inventory, rechecked after cleanup. No source readiness mutation. Coverage excludes installed plugins, playback/render, album migration, and engine parity.

## Native review/control gate before any production bundle launch

Run release-smoke-native-controls.js ONLY after parent safety review. It uses disposable owned sentinel files and harmless Mach bootstrap lookups (no preference values/domains are read or written). Positive controls must succeed unsandboxed; the sandboxed blocked operations must fail, with SIGKILL for filesystem and cfprefsd lookup denials. A native control failure is a blocker, not permission to remove the rule. Record OS version, profile bytes/hash, commands, statuses, and unchanged owned sentinel bytes.

Controls must cover own scratch writes, outside-scratch writes/Chromium-style scoped_dir creation, protected-sentinel reads/writes/listing, descendant inheritance, and cfprefsd agent/daemon lookup. Network rules require separate reviewed local fixture listeners proving permitted loopback and refused unreserved endpoints; no external service is needed. The control helper does not exercise networking or launch Electron.

A successful lookup denial proves that lookup path only: Electron may use a cached/inherited broker port or a different service. Before candidate rehearsal, an owned disposable Electron fixture with an owned preference domain must exercise CFPreferences, child helpers, crash/cache/temp paths, and relevant broker paths, checking only that owned domain/files. Do not use/read the real S&S domain as a control. If these controls cannot establish containment, revise the profile/bootstrap and re-review; never label syscall sandboxing alone sufficient. Expanded profile compatibility with Electron remains an explicit prerequisite.

## Enforced release safety receipt (separate from implementation)

The runner will not launch without ready.evidence.smokeSandbox = {file:"release-evidence/<name>.json",sha256:<receipt hash>}. The referenced reviewed JSON must have schema:1, kind:"smoke-sandbox-review", status:"passed", appSourceSha256, inventorySha256 (this candidate), osRelease (os.release()), and controls keyed by protected-files, scratch-writes, descendant-inheritance, cfprefsd-mach, loopback-network, electron-owned-preferences, electron-temp-cache. Each entry is {status:"passed",file:"release-evidence/<control>.json",sha256:<actual native evidence hash>}. This adapter verifies hashes and bindings but NEVER creates this receipt or marks readiness ready. Parent supplies it only after actual controls and review. Mock tests inject the review dependency; that is not executable CLI approval.
