# Findings — music-engine + DB layer (W3, completed S2 2026-06-09)

W3a = migrations/schema (DB-010..023) · W3b = music-engine services (DB-040..054) · W3c = scoping sweep + src/services (DB-070..091).
"Verified: yes" = orchestrator re-checked the code directly.

## Positive verdicts (architecture confirmed sound — don't re-audit)

- **Migration runner is transactional**: per-migration BEGIN → up() → mark → COMMIT with ROLLBACK on throw (migration-runner.ts:543-561). Applied tracking by id in `migrations` table. Newer-DB-with-older-app fails safely (`assertNoSchemaFromNewerAppError`, :514-521).
- **Transition generation atomicity is real** (DB-054): snapshot → staged pipeline with LIFO rollback → single db.transaction() swap → exception-safe rollback → lock released in finally. Matches the documented contract.
- **src/services/ is a healthy hybrid layer** (DB-090): rfxchain-preset-service + macos-power-manager + project-context/ + midi/ all live with import evidence; no duplication against main/music-engine services EXCEPT DB-091.

### DB-001 track-id-cache @deprecated layer
- Status: deferred — RESOLVED by W2b trace (APPM-044): LIVE compat layer (callers: project-lifecycle.ts:1284, deck.ts, fx-toggle-tools.ts). Keep; full DB-column migration is a future Tier-C proposal.

## P1

### DB-070 plugin-host falls back to UNSCOPED track query when projectId is null (×3)
- Severity: P1   Category: bug   Tier: C (batch B-002)   Status: **fixed** (1fc3e9be: no-projectId now skips the DB read at all 3 sites; 4 tests updated to projectId-bound hosts in af2be775)   Verified: yes
- Files: src/main/services/plugin-host-impl.ts:1085-1090, ~1314, ~1492
- Evidence: `this.projectId ? …WHERE engine_track_id = ? AND project_id = ? : …WHERE engine_track_id = ?` — during init races/unbound windows the unscoped branch can return another project's row (engine_track_id is explicitly non-unique). Read-only blast radius (volume/pan/has_midi/role feed UI + generation defaults).
- Proposed fix: when projectId is null return a safe default instead of querying unscoped; never ship the fallback branch.

## P2

### DB-010 Two migrations numbered 020; the rename one is dead code
- Severity: P2   Category: dead-code   Tier: B   Status: open   Verified: yes
- Files: src/music-engine/migrations/020_performance_stacks.ts (imported, runner:91), 020_rename_OldDAW_to_engine.ts (NEVER imported; superseded by 033; knip agrees)
- Proposed fix: deletion batch (migrations are Tier-C-protected, but this one was never registered/run — evidence attached) or rename with .SUPERSEDED marker.

### DB-011 Stale type: TrackRow.plugin_preset survives Migration 055 column drop
- Severity: P2   Category: smell   Tier: B   Status: **fixed** (1fc3e9be, with DB-012's LoopSectionRow.chord_progression addition; mechanical literal updates in project-export-service.test.ts)   Verified: yes
- Files: src/music-engine/types/database.ts:87 (only other ref is a comment in transition-service.ts:89; schema-validation test asserts column absent)
- Proposed fix: delete the interface field; tsc gates regressions.

### DB-012 LoopSectionRow missing `chord_progression` JSON column (Migration 007)
- Severity: P2   Category: smell   Tier: B   Status: open   Verified: no
- Files: src/music-engine/types/database.ts (LoopSectionRow), migrations/007, migration-schema-validation.test.ts:194

### DB-013 No index on loop_sections.project_id
- Severity: P2   Category: perf   Tier: C (new migration)   Status: open
- Evidence: scene-list loads scan the table; 8+ query sites. Companion: DB-014 (composite tracks(project_id, scene_id), P3).

### DB-016 No busy_timeout pragma
- Severity: P2   Category: bug   Tier: C (new pragma = behavioral)   Status: open
- Files: src/music-engine/database.ts:142-146 (WAL/synchronous/foreign_keys/temp_store set; busy_timeout absent) — collisions throw SQLITE_BUSY immediately.

### DB-017 Migration ROLLBACK failure is swallowed
- Severity: P2   Category: bug   Tier: B   Status: open
- Files: src/music-engine/migrations/migration-runner.ts:556-560

### DB-018 Schema tests don't assert FK constraints survive table rebuilds
- Severity: P2   Category: test-gap   Tier: A (pure test)   Status: open
- Files: migrations/__tests__/migration-schema-validation.test.ts; Migration 040 rebuilds tracks with FKs.

### DB-040/041 Hand-rolled chord `split(':')` parsing at 10+ sites
- Severity: P2   Category: smell   Tier: B   Status: open   Verified: spot-checked
- Files: project-binding-service.ts:945,1111,1905,2334,4019,4127; validation.ts:39 (full local reimplementation of parseChordString); midi-loop-generator.ts:81; loop-project-mixins/scene-chord.ts:307; sample-library-service.ts:135 (DB-049 merged)
- Proposed fix: one batch — route all through parseChordString (song-schema.ts); validation.ts drops its local copy. Canonical-rule violation (CLAUDE.md chord notation).

### DB-042 readTransitionSnapshot reads transitions/renders without project scope
- Severity: P2   Category: bug   Tier: B   Status: open   Verified: no — transitions.id is likely UUID PK (allowed exception); confirm PK-ness, then either close as OK-id-PK or scope.
- Files: src/music-engine/services/transition-generation-transaction.ts:299,306

### DB-044 Malformed LLM JSON in transition pipeline → silent empty fallback
- Severity: P2   Category: bug   Tier: C   Status: open   Verified: no — "silence is legal" is a design rule; confirm validator distinguishes intended-sparse from parse-failure; if not, retry/error path needed.
- Files: src/music-engine/services/transition-generator.ts:495-511, 597-623

### DB-046 cleanupEmptyScenes permanently "TEMPORARILY DISABLED"
- Severity: P2   Category: smell   Tier: C   Status: open   Verified: yes
- Files: project-binding-service.ts:2658-2660 (sole call site commented; TODO with no ticket). Direct consequence: APPM-011's unscoped UPDATEs are DORMANT today.
- Proposed fix: decide fate when fixing APPM-011 — either re-enable with scoped queries + tests, or delete the dead method via the deletion bar.

### DB-050 Regen inherits prior-plan fields without shape validation
- Severity: P2   Category: bug   Tier: B   Status: open
- Files: transition-plan-adapter.ts:302-359 (trackFxOverrides/programmedFillOverrides accepted as opaque objects from stored JSON)

### DB-053 sample-library-service scoping unverified
- Severity: P2   Category: bug?   Tier: —   Status: open (verification task for W5/W9 or fix-time)
- Files: src/main/services/sample-library-service.ts — note: sample LIBRARY is documented project-independent (no project_id); sample_tracks queries are the ones to check.

## P3 / minor

- DB-014 composite index tracks(project_id, scene_id) — perf nice-to-have.
- DB-015 migration 018 nonstandard nested export (`migration_018_unique_track_guid.{up,down}`) — normalize.
- DB-019 cluster: stale 002 comment; backup-failure-non-fatal undocumented (database.ts:164-168); getDatabaseStats 3 queries; Migration 054 json_extract silently NULLs corrupt rows.
- DB-043 hardcoded `[2,4,8,16]` in transition-generator.ts:289 + transition-plan-adapter.ts:817 + prompt files — import ALLOWED_SCENE_BARS / ALLOWED_TRANSITION_BARS (DB-048).
- DB-047 lock-release field ordering window (held=false before lastReleasedAt) — document or reorder.
- DB-051 add commit-time assertion: rendered snapshot ≥ current edit_version.
- DB-052 verify buildChordString export; ban local chord parsers via lint rule later.
- DB-072 fill-track cleanup is global by DESIGN (verified: `__fill-` rows are transient-by-contract in every project; DELETE is by id PK; header comment documents the contract). Action: add one sentence to the header noting deliberate cross-project scope. RECLASSIFIED from W3c's P1.
- DB-073 dev-tool global COUNT queries — acceptable.

### DB-091 Duplicate rfxchain-preset-service: music-engine copy is dead
- Severity: P2   Category: dead-code   Tier: B   Status: open   Verified: knip + W3c import trace
- Files: src/music-engine/services/rfxchain-preset-service.ts (knip: unused) vs src/services/rfxchain-preset-service.ts (live, 10+ call sites from fx-tools + plugin-host)
- Proposed fix: deletion batch after the 6-point bar (grep string-form imports first).

## Dupes/corrections vs other waves
- W3c "DB-071" = APPM-011 (already filed; now downgraded to dormant-P2 — see APPM file).
- W3b "DB-045" = APPM-013 (already filed).
