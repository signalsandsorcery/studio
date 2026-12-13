# v1 Transition Generator

> **Historical: this system no longer exists.** The six-stage generator described below was removed in 8c8b2a50
> (2026-06-23); its `transitions` table is orphaned (only importing an old archive still writes rows). Today a
> transition IS a scene (`loop_sections.scene_type='transition'`, Migration 073): created in the target scene's key by
> `src/main/services/transition-scene-service.ts` (+Transition / `create_transition_scene`), 2, 4, 8 or 16 bars like
> any scene, with content from each panel's Transition Designer. See the `transitions` skill
> (`.claude/skills/transitions/` at the monorepo root).
> Kept for the reasoning behind some code that remains, such as the bar-policy helpers in
> `src/music-engine/services/transition-bars.ts`.

## Overview

The v1 transition generator produces a transition between two scenes by
**chopping rendered layer stems** and **rearranging them** against an
LLM-planned chord bridge. The output is a single mixed WAV playable on the
performance deck (`loop-b`).

The transition's bar length matches the **destination scene B's `bars`**
(2, 4, or 8) — the transition lands on B's downbeat, so its grid sizes
to B. The source scene A may have a different bar length; its chord
material is referenced within its own bar range and sliced/looped to fit.

The generator is composed of six pipeline stages, each a separate module with
its own test suite. An orchestrator (`transition-generator.ts`) wires them
together; a service module (`transition-plan-service.ts`) exposes the
user-visible entry points and handles atomicity / stop-the-world / cleanup.

## Architecture

```
┌──────────────────────────────────────────────────────────────────────┐
│  regenerateTransitionPlan (transition-plan-service.ts)               │
│                                                                       │
│    ┌─ stop-the-world lock (transition-render-lock.ts) ──────────┐   │
│    │                                                              │   │
│    │  ┌─ runAtomicGeneration (transition-generation-transaction) ─┐│
│    │  │                                                            ││
│    │  │  [Stage 1] validateGeneratorInputs                         ││
│    │  │  [Stage 2] buildChordBridge (det. rules + LLM fallback)    ││
│    │  │  [Stage 3] renderSceneLayers (per-layer stems via C++     ││
│    │  │            SceneRenderer with trackIds filter)             ││
│    │  │            classifyLayers → buildSegmentCatalog            ││
│    │  │  [Stage 4] placeEventsWithLLM (retry loop)                 ││
│    │  │  [Stage 5] validateTransitionPlan                          ││
│    │  │  [Stage 6] renderTransitionPlan (chop → concat → mix)      ││
│    │  │            ——— commitFinal (atomic DB swap) ———            ││
│    │  └────────────────────────────────────────────────────────────┘│
│    └────────────────────────────────────────────────────────────────┘│
└──────────────────────────────────────────────────────────────────────┘
```

## Canonical rules (NEVER violate)

1. **Chord notation is `"Root:type"` strings** — `"C#:min"`, `"G:7"`, `"A:maj7"`,
   `"D#:dim"`. Always use `parseChordString` / `buildChordString` from
   `song-schema.ts`. Never invent a new format.
2. **Allowed chord types live in `CHORD_TYPES`** (`music-theory-constants.ts`). The
   validator rejects anything else.
3. **v1 chop lengths are `{1, 2, 4}` beats only.** Quarter-bar, half-bar,
   whole-bar. No arbitrary durations.
4. **A transition's bar count matches destination scene B's `bars`** —
   one of `{2, 4, 8}`. The grid is always `bar_count × 4` quarter-bar
   chord slots. Source scene A may have a different bar count; its
   chord progression is referenced within its own range
   (`source_bar ∈ [1, sceneA.bars]`).
5. **An event may not cross a chord change.** If `ab.chords[bar-1]` has two
   different entries in the event's destination span, the event is invalid.
6. **`conforms_to` must equal the active destination chord** after
   `parseChordString` normalization.
7. **Silence is legal.** Better a sparse transition than a harmonically wrong
   one.

## Data model (Migration 053)

**`transitions`** — existing table extended with:

| Column | Type | Notes |
|---|---|---|
| `plan_json` | TEXT | Full serialized `TransitionPlan` (≤10 KB). Null until a v1 plan is generated. |
| `plan_version` | INTEGER | Monotonic counter, bumped on every successful regeneration. Used for optimistic concurrency. |
| `plan_render_id` | TEXT | FK to `renders(id)`. ON DELETE SET NULL. |

**`layer_stems`** — new table. One row per cached per-layer bounce:

```sql
CREATE TABLE layer_stems (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  scene_id TEXT NOT NULL,
  track_id TEXT NOT NULL,
  track_kind TEXT CHECK (track_kind IN ('synth','audio','sample')),
  engine_track_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  file_path TEXT NOT NULL,
  sample_rate INTEGER DEFAULT 44100,
  bit_depth INTEGER DEFAULT 24,
  bars INTEGER NOT NULL,
  bpm REAL NOT NULL,
  file_size_bytes INTEGER DEFAULT 0,
  is_stale INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  UNIQUE (scene_id, track_id, content_hash)
);
```

Plan JSON is stored as a single blob rather than split tables because plans
are small, always loaded/saved as a unit, and split tables would force joins
with zero query benefit.

## Chord notation (boundary translation)

| Context | Form |
|---|---|
| Plan JSON (`plan_json.ab.chords`, `event.conforms_to`) | `"Root:type"` string |
| DB `TransitionChordProgression.chords[]` | `{ root, quality }` object form |
| Boundary | `buildChordString(root, quality)` → plan; `parseChordString(str)` → DB |
| Parse / validity / transposition | `parseChord`, `isChordInKey`, `getDiatonicChords` (`harmonic-rules-engine.ts`) |

## Layer classification

Every source layer gets one of three classifications (see `layer-classifier.ts`):

| Classification | Meaning | `valid_for` |
|---|---|---|
| `harmonic_neutral` | Drums, percussion, FX | Every chord (wildcard at catalog-build time) |
| `harmonic_typed` | MIDI content OR sample chord metadata | Computed per bar from content |
| `harmonic_unknown` | Opaque audio | Excluded with a warning |

Role → neutral inference supports drums, kick, snare, hihat, percussion, fx,
sfx. Typed inference uses `chordPitchClasses` from
`music-theory-constants.ts` — a bar is valid for a chord iff every pitch class
sounded in the bar is in the chord's tone set (strictest interpretation from
proposal §14).

## LLM prompts

System prompts carry a stage marker so canned-response helpers can dispatch
per-stage:

```
TRANSITION_STAGE: chord-bridge
TRANSITION_STAGE: event-placement
```

**Chord bridge prompt** expects a response shaped
`{ chords: { "1": [..], "2": [..], "3": [..], "4": [..] } }`. Temperature 0.2.

**Event placement prompt** expects a response shaped
`{ lanes: [ { id, source_layer_id, events: [...] } ] }`. The user prompt
includes:
- `ab.chords` (the frozen bridge)
- every layer's `{id, role, classification}`
- the full **segment catalog** per scene
- optional `style_hint` and `seed`
- `previous_attempt_error` when retrying

Each LLM call retries up to 3× with the validator's error fed back into the
prompt. The validator checks structural + harmonic + heuristic rules (see
`transition-plan-validator.ts`).

## Stop-the-world protocol

A transition render holds a **global lock**. No deck may start while the lock
is held (`transition-render-lock.ts`).

**Acquire sequence:**
1. Stop `loop-a` (cue) and `loop-b` (main).
2. Broadcast `transition:render-started`.
3. Run the critical section.
4. Broadcast `transition:render-progress` as the pipeline progresses.
5. Release the lock in `finally`. Broadcast `transition:render-finished`.

**IPC guards** refuse to start decks while the lock is held. Wired in:
- `deck:play` (`ipc.ts`)
- `deck-assignment:load-scene-to-deck`, `deck-assignment:load-transition-to-deck`
- `transition:load-to-engine`
- `performanceDeck:queueSceneWithRender`, `performanceDeck:queueTransitionWithRender`

Each returns `{ success: false, error: 'Transition render in progress', code: 'TRANSITION_RENDER_IN_PROGRESS' }`.

The UI subscribes via `useTransitionRenderState()` — the hook disables play
controls the moment the lock is held.

## Atomicity (all-or-nothing)

A generation either produces a complete new plan + WAV and atomically swaps
it in, **or the prior state remains fully intact**. See
`transition-generation-transaction.ts`.

Protocol:
1. Snapshot prior `transitions` row (`plan_json`, `plan_version`, `plan_render_id`).
2. Acquire stop-the-world lock.
3. Create staging dir `$TMPDIR/sas-transition-<id>-<run>`.
4. Run the pipeline — every new file / DB row registers on the `AtomicContext`
   rollback stack.
5. **Commit final** inside one `db.transaction()`:
   - UPDATE `transitions` (with optimistic concurrency on `plan_version`).
   - DELETE prior `renders` row.
   - `fs.rename()` staging WAV → final path.
   - INSERT new `renders` row.
   - UPDATE `transitions.plan_render_id` to point at the new row.
6. Post-commit: delete prior WAV file + staging dir.

Any failure before step 5 → LIFO rollback of the stack. Prior state untouched.

Concurrency guard: the optimistic version check on the `UPDATE transitions`
clause raises `AtomicCommitConcurrencyError` if two runs race.

## Re-render lifecycle

Regenerating a transition:
1. Snapshots prior state.
2. Runs the pipeline to produce a NEW plan + WAV.
3. Atomically swaps in the new artifact and deletes the old WAV + renders row.
4. Bumps `plan_version`.

Layer stems are keyed by content hash — a stem whose track hasn't mutated is
reused across regenerations. An orphan cleanup job at startup
(`transition-orphan-cleanup.ts`) reconciles:
- `layer_stems` rows with missing file_path → deleted.
- `layer_stems` rows whose scene_id is gone → deleted + WAV unlinked.
- Transition `renders` rows not referenced by any transition.plan_render_id
  (and where the transition's plan_json is null) → deleted + WAV unlinked.
- Staging dirs named `sas-transition-*` older than 1h → removed.

## Debug surfaces

### UI debug pane (`TransitionPlanDebugPane.tsx`)

- Chord row above a 16-slot grid per lane.
- Scene A cells tinted purple; scene B cells tinted teal; silence stays
  transparent.
- Clicking a cell opens an event-detail drawer with the JSON.
- Warnings surface at the bottom.

### ASCII grid (logs)

The renderer prints a per-lane ASCII grid to
`~/Library/Application Support/signals-and-sorcery/logs/renderer-logs.ndjson`
when a plan is rendered:

```
bar:    1        2        3        4
beats:  1 2 3 4  1 2 3 4  1 2 3 4  1 2 3 4
--------------------------------------------
lane01: A A A A  A A A A  -  -  -  -  -  -  -  -
lane02: -  -  -  -  -  -  -  -  B B B B  B B B B
```

### Per-attempt LLM markdown log

Every LLM call lands in `~/.signals-and-sorcery/llm-logs/transitions/<id>-attempt<N>.md`
with system prompt, user prompt, raw response, and validation result.
(Bootstrap wiring is a Phase 7 TODO — log directory is created on first write.)

## Editor surface

The transition editor (`TransitionEditor.tsx`) lets a user tweak a generated
plan without re-running the LLM. Edits commit to `plan_json` + bump
`edit_version`; the user clicks **Re-render** to actually re-bounce audio
(routes through `renderFromDb` — mix-only, stem-cache-aware, never the LLM).

Per-event controls (`TransitionEditorEventPanel`):
- `duration_beats` (1/2/4 beats), `volume`, `fade_in_beats`, `fade_out_beats`,
  `source_reverse`, `stutter_repeat_count` (1..8), `user_pinned`.

Plan-level controls (`TransitionEditorAdvancedPanel`):
- `style_hint` (`build` / `blend` / `wind-down`) — applied on the next AI
  regenerate. Mix-only re-renders ignore it.
- `drum_crossfade.{a_fade_out_beats,b_fade_in_beats}` — overrides the
  scaffolder's default 4-beat fades. Mirrored onto events tagged
  `scaffold_kind: 'drum_a' | 'drum_b'` at edit time so mix-only re-render
  reflects the change without needing a regenerate.
- `programmed_fill_overrides.{a,b}` — per-source-scene overrides:
  - `enabled: false` — silences fill events for that scene (sets `volume: 0`
    on every event tagged `scaffold_kind: 'fill'` for that source).
  - `family` / `density` — replace the auto-decided values; take effect on
    the next regenerate (need to re-synthesize fill MIDI).
  - `fade_in_beats` / `fade_out_beats` — mirrored onto fill events for
    immediate mix-only effect.
- `master_gain_db` — post-mix dB trim, applied on every render.
- `track_fx_overrides` — per-track FX state; invalidates the matching stem
  cache so the next render picks up the override.

All inherited fields survive AI regeneration: `regenerateFromDb` (in
`transition-plan-adapter.ts`) reads them off the prior `plan_json`, threads
them into `regenerateTransitionPlan` as `inherited*` args, and the service
splices them onto the freshly-generated plan before atomic commit.

**Legacy plans:** Plans generated before the `scaffold_kind` field existed
get backfilled on every load. `loadPlanRow` in
`transition-plan-edit-service.ts` walks every lane and infers the tag from
the lane's id prefix (`drum-a-` / `drum-b-` / `fill-`) so existing
scaffolded events get tagged the same as freshly-emitted ones. The
backfill is idempotent — already-tagged events are left alone. Without
this, drum-crossfade and programmed-fill overrides on legacy plans would
silently no-op (the mirror loops filter on `scaffold_kind`).

**Slider debouncing:** Every range slider in the editor (event-level
volume / fades / stutter, drum crossfade, fill fades) routes through
`DebouncedRangeInput.tsx`'s `useDebouncedRangeValue` hook. Local state
provides instant readout feedback during drag; IPCs are coalesced with a
50ms window and flushed immediately on pointer-up / blur so the final
commit isn't delayed. Without debouncing a fast drag would fire
~60 IPCs/sec, each round-tripping a DB write + edit_version bump +
broadcast + refresh.

The IPC handlers — `transition:setStyleHint`, `transition:setDrumCrossfade`,
`transition:setProgrammedFillOverride`, plus the existing `setMasterGain`,
`setTrackFxOverride`, `updateEvent`, `addEvent`, `removeEvent` — all share
the same shape: load row, mutate plan, validate, write back, bump
`edit_version`, broadcast `transition:plan-edited`.

Tests:
- `src/music-engine/services/__tests__/transition-plan-edit-service.test.ts`
  covers every edit function (real SQLite, real validator, real DB writes).
- `src/__tests__/integration/transition/edit-rerender-persist.integration.test.ts`
  covers the full edit → re-render → atomic-swap → persist cycle for every
  editable feature with a stubbed audio path.
- `src/__tests__/integration/transition/edit-rerender-wav.integration.test.ts`
  uses the real audio processor binary to prove `volume` and
  `source_reverse` actually change the rendered WAV (skipped when the
  binary is not staged).

## Extension hooks (v1.1+)

Not in scope today but the data model supports:
- **Manual chord tagging** — add `manual_valid_for: string[]` nullable column
  to `tracks` / `audio_tracks` / `sample_tracks` to rescue `harmonic_unknown`
  layers.
- **Chord detection on audio** — drive a chroma-based chord-recognition pass
  (the `sas-audio-tool detect-key` command already computes Krumhansl–Schmuckler
  chromas). Populate `manual_valid_for` automatically.
- **Drum-fill intelligence** — special-case `build` / `wind-down` style hints
  to prefer specific subsegments of neutral drum layers (fill regions at bar
  boundaries).

## File index

| Path | Purpose |
|---|---|
| `sas-audio-engine/src/SceneRenderer.{h,cpp}` | C++ renderer. `RenderOptions.trackIds` filter added for per-layer stems. |
| `src/audio-engine/engine-client.ts` | TS bridge. `PerformanceDeckRenderOptions.trackIds` threads through to the JSON-RPC. |
| `src/music-engine/migrations/053_transition_plan_and_stems.ts` | Schema: `plan_json`, `plan_version`, `plan_render_id`, `layer_stems` table. |
| `src/shared/types/transition-plan.types.ts` | `TransitionPlan`, `TransitionLane`, `TransitionEvent`, `CandidateSegment`, `LayerStem`, `ValidationResult`. |
| `src/main/services/layer-render-service.ts` | Per-layer stem rendering + content-hash cache. |
| `src/main/services/audio-chop-service.ts` | TS wrapper around the `sas-audio-tool trim-range` CLI. |
| `sas-audio-tool/src/cmd_trim_range.cpp` | C++ implementation of `trim-range --bpm --meter --start-beat --duration-beats`. |
| `src/music-engine/services/layer-classifier.ts` | Neutral / typed / unknown classification + per-bar `valid_for`. |
| `src/music-engine/services/segment-catalog-builder.ts` | Enumerate candidate segments per scene × layer × length. |
| `src/music-engine/services/chord-bridge-builder.ts` | Deterministic 4-bar bridge + LLM fallback trigger. |
| `src/music-engine/services/transition-plan-validator.ts` | Structural + harmonic + heuristic validation. |
| `src/music-engine/services/transition-generator.ts` | Orchestrator (Stages 1–6) with LLM retry loop. |
| `src/main/utils/wav-mix.ts` | Streaming PCM averaging mix of N WAVs. |
| `src/main/services/transition-render-service.ts` | Chop events → concat per lane → mix → final WAV. |
| `src/main/services/transition-render-lock.ts` | Stop-the-world singleton with broadcast + IPC-guard helper. |
| `src/music-engine/services/transition-generation-transaction.ts` | `runAtomicGeneration` + `performStandardAtomicSwap`. |
| `src/music-engine/services/transition-plan-service.ts` | User-facing entry points — `getTransitionPlan`, `deleteTransitionPlan`, `regenerateTransitionPlan`, `renderTransitionPlanOnly`. |
| `src/music-engine/services/transition-orphan-cleanup.ts` | Startup reconciliation job. |
| `src/renderer/hooks/useTransitionRenderState.ts` | React hook for render-lock broadcasts. |
| `src/renderer/components/TransitionPlanDebugPane.tsx` | Plan visualization (chord row + colored grid + event detail). |

## Testing quickstart

All integration tests live under `src/__tests__/integration/transition/`
(TypeScript). Audio-tool parity is covered by `sas-audio-tool/tests/parity_smoke.sh`.

```
# TS suite
cd sas-app && npm test

# Audio-tool parity (C++ CLI)
cd sas-audio-tool && cmake -B build && cmake --build build && ./tests/parity_smoke.sh

# C++ engine tests (for Phase 0 trackIds changes)
cd sas-audio-engine/build && cmake --build . --target sas-audio-engine-tests && ctest
```

Shared harness: `src/__tests__/integration/transition/harness.ts`. It seeds
a temp DB with the proposal's Latin jazz example + 6 per-layer fixture WAVs
and provides a `FakeAudioEngine` whose `sceneRenderOnly({trackIds})` returns
deterministic marker WAVs keyed by the filter. Tests that need real chopping
use the mocked `AudioToolInstallerService.getBinaryPath()` + the bundled
Python binary.
