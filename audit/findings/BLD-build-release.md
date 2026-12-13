# Findings — build, release, repo topology

## W10 (completed S7 2026-06-09 — FINAL audit wave)

### Verdicts on earlier findings
- **BLD-004 CONFIRMED**: conversation-tracker.js is absent from build.files AND extraResources → packaged builds silently run the dummy fallback (handler try/catch). Conversation tracking has been dead in every production build. Fix (B-010): extraResources entry, or retire the feature (it pairs with the dead Conversation* renderer cluster in B-005 — likely RETIRE; decide with B-005 execution).
- **BLD-002 RESOLVED**: the un-arched binary is write-only waste — its only consumer is a defensive fallback in audio-engine-manager.ts:155-160 that can't trigger when arch builds exist. Fix (B-010): drop the build-native.sh:83 copy + the fallback branch; saves ~30MB per restage commit.

### P1 — contributor blockers (batch B-010: release/build portability)

### BLD-012 Apple signing identity hardcoded in package.json:311
- Severity: P1   Category: portability   Tier: B (B-010)   Status: open — contributors' dist builds abort on missing keychain identity. Env-drive (APPLE_SIGNING_IDENTITY) with null fallback for unsigned local builds. Companion: BLD-016/024 (team id + bundle id in notarize.js/build-dmg-alt.sh → APPLE_TEAM_ID/APPLE_BUNDLE_ID env).

### BLD-013 release.js GCP bucket falls back to 'docs-assets'
- Severity: P2 (P1-as-reported overstated: gsutil still needs the maintainer's GCP auth)   Category: security   Tier: B (B-010)   Status: open — require explicit GCP_RELEASE_BUCKET, no fallback; an OSS contributor's `npm run release` must fail fast before touching maintainer infra.

### BLD-019 release continues if one arch's engine build fails
- Severity: P2   Category: bug   Tier: B (B-010)   Status: open — assert both arm64+x86_64 binaries exist (and `lipo -archs`/file output matches) post-buildAudioEngine.

### BLD-011 normalize-drum-samples.ts hardcoded <home> path (the known one)
- Severity: P2   Category: portability   Tier: B (B-010)   Status: open — env-drive or move to notes-private (it's a maintainer one-off; W10 marks it effectively orphan).

### P2/P3 (selected)

- BLD-015 LFS coverage: only stem-splitter *.dylib is LFS'd; engine/tool binaries + ggml *.bin are plain objects (the 1.37GiB pack driver — superseded by BLD-001's binaries-out-of-git Phase 4 decision; if binaries STAY in git, extend LFS instead).
- BLD-017 release.js hard-requires ../signals-and-sorcery-docs sibling (env-drive DOCS_REPO_PATH; ties to the Phase 4 drop-docs-submodule decision).
- BLD-018 finish-release.js ↔ release.js export contract undocumented.
- BLD-020 **15 orphan scripts** (broker-dev-tools, check-instances, clear-app-data, clear-auth-token, clear-token-direct, create-installer-app, e2e-integration-test, ensure-bridge-running, get-clerk-token, install-broker-service, install-deps-prod, run-gateway-proxy-test, test-scanner +) → deletion-batch candidates (B-003 family) after string-grep; smoke-test-install.sh is doc-referenced, keep.
- BLD-026 six overlapping build/dmg script variants — consolidate + document the canonical one (release.js uses dist:mac:dmg).
- BLD-021 port-check TOCTOU in dev.js (minor); BLD-027 pre-start report written, never read; BLD-028 setup.sh said "the old DAW Chat" (FIXED S7).
- BLD-025 → superseded by SEC-003 (tracked .env.development WITH real GA4 secret — W10 right, S1 recon wrong).

### First-run friction map (feeds Phase 5 BUILDING.md)
Handled: node_modules, .env copy, python check, port checks (mostly). Unhandled: conversation-tracker silent failure (BLD-004), TIME_WAIT port edges, signing for dist builds (BLD-012).

### BLD-004 conversation-tracker.js loaded via resourcesPath but not in build.files
- Severity: P2   Category: bug (packaging)   Tier: C   Status: open (W10 verifies)
- Files: conversation-tracker.js (repo root, 1,136 LOC, live), src/main/conversation-tracker-handler.ts:24-25 (`path.join(process.resourcesPath, 'app', 'conversation-tracker.js')` in packaged mode)
- Evidence: package.json build.files lists only dist/** patterns — a root-level .js is not packaged, so the packaged-app path likely fails at require time (dev path `__dirname/../..` works, which is why nobody noticed).
- Proposed fix: W10 confirms packaged behavior, then either add to build.files/extraResources, compile it into dist/, or retire the tracker if its feature is vestigial.
- Decision:
- Fixed-in:

### BLD-001 2.5GB .git: binaries + ggml model weights tracked as plain objects
- Severity: P1   Category: smell (repo)
- Tier: C   Status: open (Phase 4 decision packet)
- Files: sas-app/resources/{audio-engine,audio-tool,stem-splitter}/**, model weights (htdemucs_ft *.bin); only *.dylib is LFS'd (.gitattributes)
- Evidence: pack ≈1.37GiB, .git dir 2.5GB. Makes history unshippable as-is; gates the fresh-history decision.
- Proposed fix: binaries/models → GitHub Release assets + `fetch:resources` script; verify-resources stays the gate. Phase 4.
- Decision:
- Fixed-in:

### BLD-002 Un-arched duplicate engine binary — RECALIBRATED S5b: actively maintained, not stray
- Severity: P3   Category: smell
- Tier: C   Status: open
- Files: sas-app/resources/audio-engine/sas-audio-engine (tracked; build:native:engine WRITES it alongside arm64/ — observed during the B-006 restage)
- Evidence: the build script intentionally maintains both copies → something consumes the un-arched path (likely a dev-mode/arch-agnostic spawn fallback). NOT deletable; W10 traces the consumer and either documents it or unifies the path, eliminating ~30MB of duplicate binary per commit.
- Decision:
- Fixed-in:

### BLD-003 .gitmodules broken: phantom gitlinks, dead entries, SSH URLs
- Severity: P0   Category: bug (clone-breaking)
- Tier: pre-authorized (plan approval)   Status: in-progress (P1 fix wave, S1)
- Files: .gitmodules
- Evidence: `Errantry` + `sas-sample-generator` are 160000 gitlinks in the index but absent from .gitmodules → fresh clones get empty dirs and `npm install` in sas-app fails (file:../Errantry/packages/* deps). `sas-m4l-server` + `m4llm-login` entries point at dirs that don't exist. 7 entries use SSH URLs (anonymous clone fails).
- Proposed fix: add the 2 missing entries (HTTPS), delete the 2 dead ones, convert SSH→HTTPS. Local .git/config left untouched (no `submodule sync`) so the user's push remotes don't change.
- Decision: pre-authorized (plan approval)
- Fixed-in:
