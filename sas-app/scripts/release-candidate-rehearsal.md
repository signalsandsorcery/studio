# Candidate rehearsal: explicitly not release acceptance

`release-candidate-rehearsal.js` is a separate, opt-in observation entry for an exactly reviewed candidate while publication/cutover audits may remain pending. It never builds, copies, mounts, signs, uploads, deploys, edits readiness or unlocks main-entry. The current unconditional main-entry refusal still prevents a real candidate run until separately authorized and implemented. There is no environment skip or publication option.

## Reviewed input and command

Proposed command, only after native-slot, capacity, confinement and bootstrap approval:

```
HOME=<scratch>/home CFFIXED_USER_HOME=<scratch>/home SAS_REQUIRE_ISOLATED_HOME=1 \
  <reviewed-existing-node> scripts/release-candidate-rehearsal.js \
  --review <absolute-reviewed-json> --review-sha256 <exact-file-sha256>
```

Input is a strict object with exactly these fields:

- schema:1, kind:`candidate-rehearsal-review`, scope:`synthetic-project-only`.
- scratch: `/private/tmp/sas-candidate-rehearsal-<32lowerhex>`; app exactly `<scratch>/image/Signals & Sorcery.app`, artifact exactly `<scratch>/candidate.dmg`.
- appSourceSha256, coreCommit/childCommit (full40hex), artifactSha256, inventorySha256.
- metadataHelper: existing strict join-v3 descriptor, including signed-byte and stage-receipt hashes.
- importerArtifact:`present` or `absent`: resource inventory only, never an importer delivery/retirement approval.
- releaseReadinessSha256: exact bytes of the producer's existing readiness record, even when pending. Treat that record as read-only. No cutover/provenance/importer receipt is invented.
- smokeSandbox:{file:`release-evidence/<name>.json`,sha256}: existing reviewed safety aggregate. All seven existing native control requirements, current source/bundle/OS bindings and control-file hashes remain enforced.

Parent must review a genuinely prepared candidate and extraction: the script does not establish that a DMG contains the selected app, nor production signing equivalence. Both app inventory and DMG bytes are independently hash-bound and rechecked. These exclusions are explicit in output; the production release verifier remains responsible for mounted-artifact identity and signing/notarization. No fabricated sample hashes or passing review are supplied here.

Scratch and home must be fresh owned0700 canonical directories. Home must be empty. Output is exclusively `<scratch>/report.json`, created with wx0600. The unchanged sandbox.prepare further validates scratch ancestry/candidate paths and generates its own fresh runtime/control roots. No installed application, album, plugin directory or user data is a valid test target.

## What is reused and what is deliberately distinct

The entry calls the existing release-headless-smoke.run with its production supervisor, port reservations, contract, helper, authenticated socket, syntheticProof sequence, production HTTP tools, post-run identity checks and owned cleanup. There is no replacement project model or alternate process lifecycle in this script. The only supplied adapter dependencies are env, identity-only readiness view, exact native stage validation, and an in-memory report sink. The identity view has no status=ready and no passing cutover/provenance/importer evidence. Native stage checks retain production markers, exact core/child dependency pins, required files/architecture and post-sign bytes; converter presence is checked independently of importer audit disposition. Retired engine resources are rejected.

Preflight and post-cleanup checks pin review bytes, source, unchanged release-readiness snapshot, core/child, metadata helper, artifact, bundle and all seven safety controls. The adapter's passing `headless` object is intercepted in memory; it is never written to disk by this entry. Missing/duplicate/mismatched adapter reports, cleanup errors and late byte/source changes fail.

The only persisted result has kind:`candidate-rehearsal-observation`, status:`observed` or `failed`, releaseEligible:false, publicationReady:false, auditDisposition:`not-assessed`. Original pending blockers and importer state are recorded. Cutover, static/derived provenance, importer disposition, full parity and publication readiness remain explicitly unsatisfied by this observation. Existing production validators require different kinds/status/evidence, so this output cannot substitute for a headless/rehearsal release receipt. Errors propagate after writing failed observation where a validated output path exists.

The actual sequence remains create → async job completion → scene creation/activation → context/notes write and readback → second project → switch/readback → saved close/open/readback → saved final close. Installed plugins, playback/render, live albums and full parity remain outside scope.

## Read-only real-tool import audit; separate implementation brief required

The bounded smoke runtime currently imports register-all-tools.ts and invokes registerAllTools. A syntactic relative-import traversal found489 possible module dependencies (an over-approximation, not an emitted-bundle or runtime trace). Confirmed eager work:

| Import chain | Concrete eager operation |
| --- | --- |
| register-all-tools → sample-scan-tools → audio-tool-installer | module-level `new Store()` (line23) |
| register-all-tools → stem-tools → stem-splitter-installer | module-level `new Store()` (line20) |
| register-all-tools → compose-contract-tool → scene-service → analytics | module-level `new Store()` (line39), before analytics' DISABLE_ANALYTICS runtime predicate |
| analytics → auth/funnel-id | module-level `new Store()` (line20) |
| register-all-tools → generation-midi-tools → llm-service → gateway-client → clerk-oauth → token-storage | module-level `new Store()` (line8); importing safeStorage is not proof its encryption methods run |

No installed-plugin scan was established merely by constructing plugin-scan-cache; its getters trigger scanning. ProjectBindingService's constructor only calls super(), and its DB acquisition is in initialize(), not the constructor. MidiGenerationTracker construction is in-memory. Do not turn these names into false native-access claims. Ordinary main initialization is not invoked by the smoke entry.

Real production routing matters: ToolRegistry.execute checks the core classification, imports CORE_TOOL_HANDLERS for core-routed operations, and runs those handlers with the core operation/write guards. create_project itself already calls newCoreProject through runExclusiveProjectTransition without a legacy DB. Project open/switch/close reuse the existing core project-session transitions. The old-looking scene/musical-context/notes handlers are not sufficient evidence of legacy execution: the registry's core route must remain in place.

Smallest next registration proposal, not implemented in this patch: extract existing registration policy/category application into a side-effect-free shared utility, and add a smoke-only registrar selecting the existing definitions for create_project, wait_for_job, scene_create/activate/get_all, set/get_musical_context, notes read/write, project_switch/open/close. Preserve ToolRegistry, its metadata/scopes/events and core routing; do not call handlers directly or author smoke equivalents. Selecting exports from the current large definition modules alone does not eliminate their eager imports. Scene-service still reaches analytics/funnel Store constructors, and the lazy core-handler barrel imports unrelated families. Trace those residual paths and defer only unrelated initializers or split existing definitions/handler exports without changing semantics, in a separately reviewed app-src slice. No such production changes occur here.

The real candidate still needs an approved main-entry unlock, actual compiled source/native/helper binding, seven-control evidence, and native grant. This patch is executable orchestration source with pure tests, not evidence that candidate startup or persistence works.

## Validation and graph

Relevant existing pure baseline68/68 passed. New tests exercise input/environment/schema rejection, pending-audit preservation, concrete stage/safety delegation, no lifecycle substitutions, candidate drift, missing reports, cleanup failure and exclusive output failure. They mock subprocess/network boundaries and never start Electron/core or access native plugins. They do not introduce a mock project model. Existing adapter tests retain their previously disclosed mocks.

Production release, main-entry and app tool registrations are unchanged. No app:tools interface change or graph stamp. A future real registration/routing change must reconcile app:tools consumers (chat plugin, CLI, Errantry and automation docs) rather than stamping this source-only rehearsal entry as parity.
