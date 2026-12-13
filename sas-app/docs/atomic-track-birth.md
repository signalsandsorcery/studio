# Atomic Track Birth — eliminating audible orphan tracks

**Status: IMPLEMENTED (2026-08-14). Trigger: dark174 "MIDI Hit 1" ghost incident.**

Implementation map (what shipped vs the proposal below):
- `src/main/services/atomic-track-birth.ts` — the saga core (`birthTrack`),
  used by BOTH creation paths: `PluginHostImpl.createTrackReserved` and
  `track-service.ts` `createTrackWithEngine` (incl. pool claims, which now get
  `setTrackAppId`-stamped during acquire). Legacy engine-first bodies are kept
  verbatim behind `SAS_ATOMIC_TRACK_CREATE=0`.
- Scene-row-missing FK failures fail OPEN: the row is inserted scene-less
  (identity preserved; link heals on sync) instead of hard-blocking — keeps
  the meter-gate "engine owns scene errors" contract without minting ghosts.
- Pillar 4's "save scheduler" was NOT built — the existing
  `debounced-project-save` (deck-op deferral, rate limiting, shutdown flush)
  already is that scheduler; `birthTrack`, `dsl_track_delete`, and the host's
  `deleteTrack` now call `scheduleProjectSave` after structural mutations.
- Extra fix found during implementation: the reconciliation name-fallback now
  excludes rows already linked to a LIVE engine track — previously, once one
  of two same-named ghosts healed, its recovered row prefix-matched the other
  twin's name and misclassified it healthy forever.
- `sweepCreatingRows` (in the auto-heal tick) finishes pending finalizes
  (engine track stamped, row still 'creating') and GCs crash debris
  ('creating', no engine track, >10 min old).
- Tests: `atomic-track-birth.test.ts`, `track-service-atomic.test.ts`,
  `track-reconciliation-quarantine.test.ts` (all real in-memory SQLite);
  `track-service.test.ts` pinned to the legacy path it exercises.

## The incident, fully reconstructed

Two engine tracks named "MIDI Hit 1" (a mix-assets crossfade pair, dual Surge XT
presets) played a one-shot every 16 bars in scene `progress` while being
invisible everywhere: no DB row, no `sasTrackId`, parked directly under the
scene folder outside every PanelBus — unmutable from any panel, undeletable
from any UI, unaffected by "mute all". For an end user without the source
samples this permanently ruins the piece.

### Proven causal chain

1. **Birth** — `PluginHostImpl.createTrackReserved()` (plugin-host-impl.ts)
   runs engine-first: `engine.createTrack()` → `loadPlugin('Surge XT')` →
   ownership → *then* DB persist, with the persist explicitly labeled
   `(non-fatal — track still usable in engine if DB fails)`. When the persist
   fails the engine track lives on with a synth loaded and no identity.
   Fingerprint of the failure in the wild: `plugin_data` keys fall back to
   engine ids (`track:2078:presetName`) instead of UUIDs, because the returned
   handle's `dbId` silently degrades to the engine id.
2. **The persist cannot even signal failure** —
   `projectBindingService.saveTrackToDatabase()`:
   - `if (!this.currentProject) { console.error(...); return; }` — the known
     binding flap (`TRACK_PERSIST_DEBUG: Cache LOCKED — no project in engine`
     appears throughout output.log) turns into a silent no-op.
   - the whole body is wrapped in `catch { console.error }` — a UNIQUE
     violation is indistinguishable from success. The function returns `void`
     either way.
3. **A real constraint makes same-name pairs fail** —
   `idx_tracks_unique_name_per_scene` is `UNIQUE(project_id, scene_id,
   display_name, role) WHERE scene_id IS NOT NULL AND role IS NOT NULL`.
   Mix-assets crossfade pairs are *designed* to share a display name
   ("MIDI Hit 1" ×2, same scene). They only dodge the index while `role` is
   NULL — any caller that passes a role for both members hits it.
4. **No birth stamp** — `engine.createTrack()` has accepted an `appTrackId`
   4th param ("sets it at birth") since the track.ts mixin gained it, but
   `createTrackReserved` doesn't pass it; `setTrackAppId` runs only *after* a
   successful DB row lookup. DB persist fails ⇒ no stamp ⇒ nothing can ever
   re-link the track.
5. **The safety net inherits every hole** — the track-reconciliation auto-heal
   (track-reconciliation-service.ts) IS wired and running (registered via
   `setupIPC` → `registerReconcileHandlers`, default ON, verified live: the
   scan correctly classifies ghosts). But its repair primitive
   `surfaceGhostTrack()`:
   - persists via the same never-throws `saveTrackToDatabase` and then returns
     `{ surfaced: true }` **without verifying the row exists** — a failed heal
     reports success;
   - uses `role: 'unclassified'` (not even a taxonomy role), which makes the
     row eligible for the same UNIQUE index — for two same-named ghosts in one
     scene the second heal can never land;
   - `runAutoHealTick` swallows all failures silently and retries forever, so
     days of failed heals leave zero log evidence;
   - healing only *surfaces* — the ghost keeps playing before, during, and
     after.
6. **Resurrection** — `dsl_track_delete` deliberately skips `projectSave()`
   (audio-glitch avoidance) and no save action exists on the `:7655` API, so
   even a successful engine-side repair evaporates on the next project load
   unless the user happens to ⌘S.

Every layer that could have converted this into a visible, recoverable state
failed **silently**. That's the disease; the ghost is just the symptom.

## Design principle

Borrowed from database transactions, adapted for a two-system world
(SQLite + engine process) where a true atomic commit is impossible — so we use
a **saga**: order the steps so every partial-failure state is *silent and
recoverable*, compensate on failure, and back it with a reconciliation sweeper
that quarantines anything that slips through.

> **Invariant: an engine track that can make sound MUST have a DB row and a
> sasTrackId, or it gets muted by the sweeper.** The failure mode we accept is
> an invisible *silent* row (DB-only debris); the failure mode we eliminate is
> an audible *invisible* track.

## Pillar 1 — failures must propagate

- `saveTrackToDatabase()` gains a strict mode (new
  `saveTrackToDatabaseStrict()` used by all *create* paths):
  - throws on `!currentProject` (with the flap-window context in the message);
  - throws on DB error (UNIQUE violation surfaces as a typed
    `DUPLICATE_TRACK_NAME`);
  - returns the inserted/updated row id — callers stop guessing with a
    follow-up SELECT.
  - The lenient variant stays for sync/observe paths that legitimately
    tolerate absence, but logs at error level with a counter, not a whisper.
- `surfaceGhostTrack()` verifies the row landed (SELECT after save) and
  returns `surfaced: false, reason: 'db_write_failed'` otherwise.
- `runAutoHealTick()` logs heal failures (rate-limited once per ghost per
  session) — a retry loop must be visible in output.log.

## Pillar 2 — DB-first birth with compensation (the saga)

New `createTrackReserved` ordering:

```
1. uuid = uuidv4()                          // identity exists before anything
2. INSERT tracks row: id=uuid, binding_status='creating',
   engine_track_id=NULL                     // crash here ⇒ silent DB debris
3. engine.createTrack(name, -1, sceneId, appTrackId=uuid)
                                            // BIRTH-STAMPED — no later stamp step
4. loadSynth / configure
5. UPDATE row SET engine_track_id=?, binding_status='bound'
ON FAILURE at 3:  DELETE the 'creating' row; rethrow.
ON FAILURE at 4/5: compensate — engine.deleteTrack(trackId);
                  if compensation fails: engine.setTrackMute(trackId, true)
                  (best-effort) and leave the 'creating' row for the sweeper;
                  rethrow PluginError so the plugin sees the truth.
```

Properties:

- A crash at any point leaves either (a) a `creating` row with no engine track
  — invisible, silent, GC-able by the existing dbOrphans sweep — or (b) a
  birth-stamped engine track whose row exists. **No state plays sound while
  being invisible.**
- The UNIQUE name collision now fails at step 2, *before* any engine side
  effect, as a typed error the plugin can react to (rename, suffix, abort).
- `dsl_track_create` and every other `engine.createTrack` caller (audit:
  `grep -rn "engine.createTrack\|\.createTrack(" src/main src/audio-engine`)
  migrate to the same ordering. The `appTrackId` param becomes mandatory in
  review: **no track is ever created unstamped.**
- Kill switch `SAS_ATOMIC_TRACK_CREATE=0` reverts to the legacy ordering for
  one release in case the DB-first flow trips an unforeseen consumer.

### Mix-assets pair naming

Crossfade pairs sharing a display name stay legal only because their role is
NULL. Decide explicitly: either (a) keep role NULL for MIDI family members as
a documented invariant, or (b) suffix member names (" A"/" B") and drop the
accidental dependence. (a) is zero-churn; (b) is honest. Either way the strict
persist turns violation into a loud error instead of a ghost.

## Pillar 3 — the sweeper quarantines (mute-first heal)

`runAutoHealTick` on a stable ghost (existing 2-scan + 60s gate, unchanged):

1. **Mute it in the engine immediately** — audibility is the harm; mute is
   reversible and the stability gate already filters the create-race
   transient.
2. Surface the row — with `role: NULL` (exempt from the unique index; also
   'unclassified' is not a taxonomy role) and a collision-proof name:
   `"<name> (recovered <engineId>)"`.
3. Verify; on success toast as today (message gains "it has been muted —
   unmute to keep it"). On failure: leave muted, toast a persistent warning,
   log loudly. A muted ghost is an annoyance; an audible one is a ruined song.

Additional sweep trigger: immediately after project-load completes — that is
the resurrection moment; waiting up to 60s leaves a window where the ghost
plays.

`__pool_*` and PanelBus containers remain excluded *structurally* (no scene
membership / container classification) — no name-pattern heuristics.

## Pillar 4 — symmetry on delete, and persistence

- Delete saga ordering (audit `dsl_track_delete` + panel delete paths): engine
  delete first; only on engine success delete the DB row. An engine-delete
  failure must NEVER orphan the engine track by removing its row — that
  *manufactures* a ghost.
- Structural mutations (track create/delete, scene create/delete) mark the
  edit dirty and schedule a `projectSave()` at the next transport-stop (or
  after N idle seconds) — the "repair evaporated on reload" trap closes
  without risking audio glitches mid-playback.

## Test plan (per Test Discipline)

- Baseline full `npm test` + `tsc` + `eslint` BEFORE any change (needs a
  coordination window — one jest at a time on this machine).
- New suites (real in-memory SQLite + seed data, engine mocked at the
  EngineClient boundary only):
  - saga ordering: DB-row-first, birth stamp param passed, compensation on
    engine failure, compensation-failure fallback mutes;
  - strict persist: throws on no-project, throws on UNIQUE, returns row id;
  - `surfaceGhostTrack` verification + collision-proof naming + role NULL;
  - mute-first heal: stable ghost is muted even when the row write fails;
  - delete symmetry: engine-delete failure preserves the DB row.
- Existing canonical suites re-run: plugin-host, track-reconciliation,
  track-operations, project-binding, tool-surface parity.

## Explicit non-goals (v1)

- True two-phase commit with the engine process — the engine has no
  journal/rollback surface; the saga + sweeper is the honest version.
- Auto-deleting anything. Quarantine mutes; humans delete.
- Rewriting the panel-bus re-parenting flow (its DB-driven nature is why the
  ghosts escaped panel mutes, but fixing birth atomicity makes that moot).
