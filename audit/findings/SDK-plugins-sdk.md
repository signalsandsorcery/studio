# Findings — plugin SDK + plugin fleet (W8, completed S6 2026-06-09)

W8a = SDK + chat-plugin (SDK-010..049) · W8b = 8 plugins + template (SDK-050..089). ALL fixes here touch SUBMODULES → batched as **B-008**, needs explicit OK before any submodule commit.

## Positive verdicts

- **No back doors anywhere**: zero plugin/SDK imports reaching sas-app internals or raw electron/node APIs; semantic-match helpers properly centralized in the SDK (no copy-paste drift); **no hardcoded role lists in any plugin** (all use host.getValidRoles()) — the one violation is in the chat-plugin PROMPT (SDK-020).
- Chat-plugin agent loop verified robust: iteration cap intact (25), envelope-aware truncation with parity tests, defensive LLM-response normalization, scene-change race guards.
- Version note: SDK package.json says 2.17.0 while plugin repos carry v3.0.0 tags — confirm which is truth at B-008 time (CHANGELOG absence makes this exactly the kind of drift nobody can answer today).

## P1

### SDK-010 useSceneState returns unstable setter identities when initialValue is inline
- Severity: P1 (the SDK's third render-loop-class bug risk; two prior real incidents)   Category: bug   Tier: B (B-008)   Status: open
- Files: ../sas-plugin-sdk/src/hooks/useSceneState.ts:40-60 (setters depend on `initialValue`; inline `{}`/`[]` defaults regenerate them every render)
- Proposed fix: capture initialValue in a ref (read-once semantics), drop it from deps — setters become permanently stable; JSDoc updated; unit test pins identity stability.

### SDK-050 Template pins SDK ^2.11.0 — third parties npm-install a stale SDK
- Severity: P1 (THE onboarding path)   Category: bug   Tier: B (B-008)   Status: open
- Files: ../sas-plugin-template/package.json:30,35
- Proposed fix: pin to the current SDK major; README note for monorepo devs (file: dep swap).

### SDK-001 (seed) SDK has zero tests — confirmed; plan refined
- Severity: P2→P1-for-release   Category: test-gap   Tier: B (B-008, new tests only)   Status: open
- First suite: useSceneState setter stability (pins SDK-010), useSoundHistory ref-stability + cap/favorites, useTrackReorder, ConfirmDialog/TrackRow props. jsdom PointerEvent shim gotcha applies.

## P2

### SDK-020 Chat-plugin system prompt hardcodes the role list
- Severity: P2   Category: smell (single-source violation)   Tier: B (B-008)   Status: open
- Files: ../sas-chat-plugin/src/plugin.tsx:114
- Proposed fix: inject roles from host.getValidRoles() into the ambient-context preamble at runtime; drop the literal list. (Errantry-PI run pre-authorized to verify no friction regression — agent-surface text change.)

### SDK-051 plugin.json `main: index.js` vs actual dist/index.js build output (all built-ins)
- Severity: P2 (trap for anyone using a built-in as an example; built-ins themselves bypass manifests)   Category: bug   Tier: B (B-008)   Status: open
- Proposed fix: `"main": "dist/index.js"` across the fleet (template already correct).

### SDK-024 Chat-plugin peer-dep on SDK is `*` while minHostVersion says 2.4.0
- Severity: P2   Category: smell   Tier: B (B-008)   Status: open → pin `>=` the real minimum.

### SDK-021 Truncation-parity suite silently skips when the sas-app fixture is absent
- Severity: P2   Category: test-gap   Tier: B (B-008)   Status: open → bundle the fixture or fail loudly.

### SDK-022 Deferred-tool lookup in panel-tools has no timeout
- Severity: P2   Category: smell   Tier: B (B-008)   Status: open → Promise.race 5s.

### SDK-053 Missing LICENSE files: synth, loops, stems (+texture per W8b re-verify)
- Severity: P2 (release-blocking with LIC-001)   Category: licensing   Tier: B (B-008/Phase 4)   Status: open — copy drum-plugin's MIT text.

### SDK-055 sas-texture-plugin is orphaned (v0.2.0, not consumed by sas-app, roadmap deferred)
- Severity: P2   Category: decision   Tier: —   Status: **needs-decision (USER)**: ship as experimental / finish v0.2 roadmap / archive with an honest README header. Recommendation: archive-with-header now, revisit post-release.

### SDK-056 No READMEs: drum + instrument plugins (= DOC-006)
- Severity: P2   Category: docs   Tier: B (B-008 or Phase 5)   Status: open.

### SDK-057 dist/ strategy undocumented for source-install third parties
- Severity: P2→P3   Category: docs   Tier: B   Status: open — template README gets the "build before symlink" note + a load-path smoke (SDK-054).

## P3 / minors

- SDK-012 no CHANGELOG (version history invisible — ties to the 2.17.0-vs-3.0.0 confusion).
- SDK-013 useSceneState JSDoc explains the hoist-rule but not the blast radius.
- SDK-023 agent-loop comment says cap=10, code says 25.
- SDK-005 PianoRollEditorProps lack interface-level JSDoc.

## B-008 packet sketch (awaiting OK — all submodule commits)

1. SDK: useSceneState stability fix + first test suite + CHANGELOG bootstrap + JSDoc.
2. Template: SDK pin + README build-note + (later) load-path smoke.
3. Fleet: plugin.json main fix ×7, 4 MIT LICENSE files, drum/instrument READMEs.
4. Chat-plugin: dynamic role injection (then Errantry-PI diff), peer-dep pin, parity-fixture bundling, deferred-lookup timeout, comment fix.
5. Texture: per user decision.
Each repo: own commit(s), its own test run, sas-app full suite after (file: deps rebuild), verify:plugin-dists.
