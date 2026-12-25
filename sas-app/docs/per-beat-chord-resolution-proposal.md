# Per-Beat Chord Resolution — Feasibility & Implementation Proposal

**Status:** IMPLEMENTED — merged to main `8d7def61` (kill switch `SAS_PER_BEAT_CHORDS=0`).
Remaining from the phase plan: the Phase 2b rhythmizer and the SDK npm publish.
Kept as the design reference (cited from `progression-grammar.ts`).
**Date:** 2026-07-10
**Decisions locked:** quarter-note (per-beat) resolution ceiling; implementation plan includes the full manual-editing UX (Phase 3)
**Related:** `contract-bars-proposal.md` (superseded doc, removed 2026-07-19 — in git history) · `src/main/services/chord-timing.ts` docblock · the 2026-07-06 chord-display/MIDI stretch fix (`5d776c9e`)

All `file:line` references were verified against the codebase on 2026-07-10 (three independent exploration passes + direct spot-reads). Paths are relative to `sas-app/` unless they name a sibling repo (`sas-plugin-sdk/…`, `sas-gateway/…`).

---

## 1. Executive summary

Today a scene's harmony changes at most once per bar. This proposal raises the ceiling to **once per beat (quarter-note)** — enough to express "one chord for two bars", "two chords in a bar", and "the dominant lands on beat 4".

**The headline finding: the hard part is already built.** Chord progressions are stored **one entry per beat** (`{root, quality, position}`, `position` = absolute beat index, array length = `bars × 4`). Every existing project simply happens to write runs of 4 identical beats. The per-bar limitation lives in three places only:

1. **Producers** — the contract LLM is told "ONE CHORD PER BAR"; the offline generator and every blank-scene insert expand one chord → 4 identical beats; the UI picker overwrites all 4 beats of a bar.
2. **Two display/audition surfaces** — the chord grid samples only beat 0 of each bar, and the chord previewer schedules one whole note per bar.
3. **Prompt language** — a handful of role-guidance sentences say "per bar" where they should say "per chord segment".

Everything else — the DB schema, the `.sas`/`.sasproj` format, the C++ audio engine (fully chord-agnostic; MIDI clips already take fractional beats), the plugin SDK's timing type (`{symbol, startQn, endQn}`), the segment-collapse read path used by track generation, and the gateway (opaque proxy) — **already handles sub-bar data natively**.

### Verdict

| Question (from the R&D brief) | Answer | Detail |
|---|---|---|
| What resolution? | **Quarter-note (per-beat).** It is the storage's native grid: zero schema change, zero data migration, integer positions. Eighth-note would be a real migration for marginal value in loop-based genres — documented as a future upgrade path only. | §3 |
| Are existing projects compatible? | **Yes, with literally no migration.** Bar-aligned data *is* valid per-beat data. Old builds opening new sub-bar data degrade gracefully (display shows the downbeat chord; generation still follows sub-bar correctly). The Desktop album is unaffected. | §8 |
| How does chord generation change? | The LLM emits a **bar-grouped grammar** (`i \| VI . . V7 \| …`) that preserves the load-bearing "count the bars" reliability trick; validator/repair become per-slot; transitions keep their deterministic target-tonic landing. | §5 |
| How does the LLM/algo decide when denser harmony is a *good idea*? | **Permission, not assignment**: default stays one chord per bar; subdivision is earned by genre idiom (jazz/funk/gospel yes; techno/house essentially never) or explicit user words, which always win. All taste lives in prose prompts, per the project's standing prompt-over-validator decision. | §6 |
| Will prompts with many tracks get too large? | **No.** The app-native MIDI prompt is *already* per-beat shaped (zero growth). Realistic sub-bar density adds ~+600 tokens (~+4%) to a full-context generation; the pathological worst case (+~1.7K) is triple-bounded. Single-digit % impact on daily token quota. | §7 |
| Database impact? | **No schema change.** The invariant `chords.length === bars × 4` is unchanged; only the implicit "runs of 4" alignment is relaxed. One latent writer bug (`set_musical_context` sparse positions) gets fixed in Phase 0. | §2, §8, Appendix A |
| Chord previewer? | Gains segment scheduling: attacks at exact beats, re-attacks per bar on long holds (existing projects sound identical to today). | §4, §5.7 |
| Do all plugins need updating? | **No — it is not a breaking SDK change.** `PluginChordTiming` already models arbitrary segments; bass/instrument prompts are already beat-phrased; the drum plugin is harmony-blind by design. One optional *additive* SDK field for panels that want to display sub-bar chords. | §4 |

**Feasibility: HIGH.** The work is a medium-sized, low-risk, independently-shippable 4-phase program (plus one optional phase), with a prompt-level kill-switch and only **two** existing test files that must be edited (both because they pin the exact behavior being removed).

---

## 2. Current state: how chords flow today

### 2.1 Storage is already per-beat

The canonical store is `chord_progressions.chords` (JSON, created in migration 002):

```json
[
  {"root": "G", "quality": "maj", "position": 0},
  {"root": "G", "quality": "maj", "position": 1},
  {"root": "G", "quality": "maj", "position": 2},
  {"root": "G", "quality": "maj", "position": 3},
  {"root": "D", "quality": "maj", "position": 4},
  ...
]
```

- `position` = **absolute beat index** (0-based quarter-notes); a 16-bar scene has 64 entries, positions 0..63.
- Invariant: **`chords.length === bars × 4`**, dense (no gaps). `bars ∈ {2, 4, 8, 16}` (`transition-bars.ts:18`, plus DB CHECK triggers from migrations 059/061).
- `StoredChordEntry` is defined in `src/main/services/chord-timing.ts:4-12`, whose docblock already warns against the historic bug of multiplying `position` by a beats-per-chord factor.
- `bars_per_chord` is **vestigial and inconsistent** (written as 1 by some paths, 4 by others) and is deliberately ignored by every timing computation. It must never be resurrected — it caused the "16 jamaicans" 4×-stretch bug fixed in `5d776c9e`.

There are **three copies** of the blob: `chord_progressions.chords` (canonical), `loop_sections.chord_progression` (migration 007; what the renderer loads), and `transitions.chord_progression` (migration 019). `saveChordProgression` (`src/music-engine/services/project-binding-service.ts:3454-3582`) writes the first two together, verbatim.

The renderer's in-memory model converts entries to `ChordSymbol` strings (`"G:maj"`) on load and back to objects (`position: index`) on save (`loop-project-mixins/scene-chord.ts:92, 368-378`).

### 2.2 The pipeline

```
user prompt ──► generateContractFromPrompt (contract-prompt-service.ts)
                  └─ buildSystemPrompt + extractFromDescription        [contract-description-extractor.ts]
                       LLM (Gemini via sas-gateway) → Roman numerals, ONE PER BAR
                  └─ validateProgressionResult  (per-token vocab repair, tile/trim to bars)
                  └─ generateChordsFromProgression (:419-461)          each roman → 4 identical beats
                        ▼
             chord_progressions.chords  (dense per-beat)  +  loop_sections.chord_progression mirror
                        ▼
   ┌────────────────────┼──────────────────────────────┬─────────────────────────┐
   ▼                    ▼                              ▼                         ▼
ChordProgressionBar   getMusicalContext()          buildChordTiming()        .sasproj/.sas export
(grid: chords[bar*4]) (plugin-host-impl.ts:2433)   (generation-context-      (positions verbatim)
chord-preview-player  expand→collapse → segments    builder.ts:121, renderer
(1 whole note / bar)  {symbol,startQn,endQn}        string path)
                        ▼                              ▼
                 host "Musical Context:" prefix   llm-service.generateMIDI
                 + SDK formatConcurrentTracks     "Bar 1: C | C | C | C" (already per-beat!)
```

Two facts worth internalizing:

- **The read path is already segment-general.** `expandStoredChordsToTiming` (`chord-timing.ts:46-57`) emits `{symbol, startQn: position, endQn: position + 1}` per beat; `collapseChordTiming` (:79-93) run-length-merges adjacent equal chords. A mid-bar change is just a segment boundary at a non-multiple-of-4 — nothing downstream cares.
- **The app-native MIDI prompt already prints every beat.** `llm-service.ts:223-234` renders `Bar 1: C | C | C | C` from a per-beat array. Sub-bar harmony makes the slots *distinct*; it adds no lines and no tokens.

### 2.3 Where "4 beats per bar, aligned to bars" is hardcoded

Time signature is stored on projects (`time_signature_num/den`) but **inert** — every chord computation uses a literal 4. The bar-*alignment* assumption (as opposed to the grid itself) lives in a short list:

| Category | Sites |
|---|---|
| Producers (per-bar → ×4 expansion) | `contract-prompt-service.ts:419-461, 797`; blank-scene inserts `project-binding-service.ts:950-965, 1116-1131, 1931-1947, 2361-2374, 4013, 4134`; manual edit `LoopWorkstation.tsx:2398-2416` |
| Prompt language | `contract-description-extractor.ts:715-718, 749, 777-779` ("ONE CHORD PER BAR"); transition prompt `:1188-1226`; drum-role guidance `llm-service.ts:284-350` |
| Display / audition | `ChordProgressionBar.tsx:148-159, 441-459` (samples `chords[bar*4]`); `chord-preview-player.ts:109` (whole note per bar) |
| Validation | length checks are grid-based and stay (`validation.ts:116-125`, `LoopWorkstation.tsx:3091`, `contract-prompt-service.ts:638-644`); only `chord-progression-bars-matrix.integration.test.ts` pins *alignment* ("changes only on bar boundaries") |
| Consistency checker | `contract-midi-consistency.ts:173-196` samples the downbeat chord only (test-only consumer today) |
| Dead code | `midi-loop-generator.ts:97-262` treats chords as per-*bar* — verified dead on the live path (its only caller `coordinateTracks` has zero production call sites); `formatGenerationContext` (`generation-midi-tools.ts:461-531`) computed but never used |

### 2.4 Four collapse implementations

Per-beat → segment collapsing is implemented **four times**: `chord-timing.ts` (main, object entries), `generation-context-builder.ts:121-171` (renderer, string entries), `sibling-scene-context.ts:12-32` (prompt context), and the change-tracker dedup in `scene-chord.ts:429-430`. They agree today only because bar-aligned data makes them trivially equivalent — sub-bar data is exactly where off-by-ones would diverge. Phase 0 consolidates the first three; the fourth is equality-only and can stay.

### 2.5 Album data audit

The 14 `.sas` files under `~/Desktop/SignalsAndSorcery-Album/` were inspected read-only (`unzip -p`). Every progression is the dense per-beat shape (`len(chords) == bars*4`, e.g. 64 entries for 16 bars) and every one is bar-aligned runs-of-4 — e.g. e-house's `G G G G · D D D D · Em Em Em Em · C C C C`, and held chords spanning multiple bars as longer runs. The live DB (`sas-music-engine.db`, the system of record) was verified the same way during the July chord-repair work: **512/512 scenes dense per-beat**. In other words: *existing data is already valid input to everything this proposal builds.*

---

## 3. Proposed resolution model

### 3.1 Recommendation: quarter-note (per-beat), keeping the dense array

Sub-bar resolution = **distinct values inside the existing grid**. No new schema, no new storage shape, no migration. The formal invariant becomes:

> `chord_progressions.chords` (and its `loop_sections` / `transitions` mirrors) is a **dense** array of `{root, quality, position}` with `length === bars × 4`; entry `i` has `position === i` (absolute quarter-note index); each entry spans beats `[i, i+1)`. Harmonic changes occur only at **integer beat boundaries** — and *any* beat may differ from its neighbor (bar alignment is **no longer required**). `position` is never scaled; `bars_per_chord` stays write-only vestigial.

The only delta from today's de-facto invariant is deleting the implicit "runs of 4" clause.

Why quarter-note wins the user-named cases: "a chord every two bars" = 8 identical entries (already expressible today); "two chords in a bar" = a change at beat 2; "beat four has a different chord" = a change at beat 3 (0-based). The previewer, MIDI clips, and DAW grids all speak quarter-notes natively.

### 3.2 Alternatives considered

| Model | Verdict | Why |
|---|---|---|
| **Quarter-note in the existing dense array** | ✅ **Recommended** | Native grid; zero migration; integer positions; every reader already consumes it |
| Half-bar only (2 slots/bar) | ❌ | Same blast radius as quarter-note with strictly less expressiveness (no beat-4 push) |
| Segment list `[{chord, startBeat, durBeats}]` as the *stored* shape | ❌ | A real migration of 3 storage copies + every reader/writer, for zero functional gain — the collapse helpers already derive segments on demand |
| Eighth-note or finer | ❌ (future path) | A genuine migration: grid doubling (`length = bars × 8`) or fractional positions; every dense-indexed reader (`chords[beatIndex]`, `chords[bar*4]`) changes; the previewer and grammar grow a sub-beat concept. Musical payoff (anticipations on the "and of 4") is marginal in loop-based genres. |

### 3.3 Eighth-note upgrade path (documented, not built)

If it's ever wanted: add a `resolution` column (`4 = quarter`, `8 = eighth`) to `chord_progressions`, define `position` as index-at-resolution, migrate by doubling runs, and version the grammar with 8-slot cells. Everything in this proposal is forward-compatible with that step; nothing here paints us into a corner.

---

## 4. Blast radius by subsystem

Severity legend: **must-change** (code changes required for the feature) · *read-through* (verified compatible; at most cosmetic/verify work) · none.

| Subsystem | Key files | Severity | What sub-bar means there |
|---|---|---|---|
| **DB schema / migrations** | migrations 002/007/019/059/061 | **none** | Shape and CHECK constraints unchanged; zero migration |
| **Contract generation (LLM)** | `contract-description-extractor.ts` (prompt :686-753, schema :353-363, validator :467-517, retry :946-1036), `contract-prompt-service.ts` (:419-461, 638-644) | **must-change** | Grammar, prompt language, per-slot repair, expansion (§5) |
| **Transition generation** | extractor `:1188-1226, 1305-1308`; `contract-prompt-service.ts:770, 797, 825` | **must-change** | Grammar twin; final-bar tonic anchor becomes final-*slot* anchor (§5.5) |
| **Offline engine / 🎲 / blank scenes** | `offline-progression-engine.ts`, `chord-progression-generator.ts:840/877`, 6 inserts in `project-binding-service.ts` | *read-through* (optional Phase 2b) | Per-bar output remains valid dense data forever; optional rhythmizer post-pass (§6.4) |
| **Read path (segments)** | `chord-timing.ts`, `plugin-host-impl.ts:2433-2524`, `transition-designer-service.ts:332-347`, `generation-context-builder.ts:121-171` | *read-through* | Already sub-bar native; Phase 0 consolidates the duplicate collapse impls |
| **App-native MIDI prompts** | `llm-service.ts:223-234` (chord block), `:284-350` (role guidance) | **must-change (language only)** | Block already per-beat; drum-role sentences reworded "per bar" → "per chord segment" (§5.6) |
| **Chord grid UI** | `ChordProgressionBar.tsx` | **must-change** | Render actual per-beat values (merged run cells); beat-level picker in Phase 3 |
| **Chord previewer** | `chord-preview-player.ts`, feed at `ChordProgressionBar.tsx:148-183` | **must-change** | Segment scheduling; re-attack per bar on holds (§5.7) |
| **Manual edit path** | `LoopWorkstation.tsx:2398-2416` (`handleChordChange`), `:607` (`synthSceneContext`) | **must-change** | Bar click stays "set whole bar"; subdivide gesture passes a beat range (Phase 3); scene-context chords get collapsed |
| **Agent tools** | `musical-context-tools.ts` (get/set), `compose-contract-tool.ts` | **must-change** | Fix sparse-write bug (Phase 0); speak the grammar for sub-bar I/O (Phase 3); `compose_contract` already dense-correct |
| **Plugin SDK** | `sas-plugin-sdk/src/types/plugin-sdk.types.ts` (`PluginChordTiming`, `PluginSceneContext`), `format-concurrent-tracks.ts` | *read-through + additive* | **Not a breaking change.** `{symbol,startQn,endQn}` already models segments; add optional `PluginSceneContext.chordTiming?`; minor version bump |
| **Live plugins** | bass, instrument, drum, texture, synth, loops, stems, chat | *read-through* | Bass & instrument prompts already beat-phrased; drum harmony-blind by design; texture/Lyria uses key+tempo only; chat preamble just needs the compact chord string (80-char cap) |
| **CLI / inspect / Errantry** | `sas-app/cli`, `inspect-tools.ts` | *read-through* | They print pre-formatted strings; strings get more interesting |
| **sas-gateway** | `gemini_proxy.py` (opaque), `lyria_proxy.py:53,104-114` | *read-through* | Chord-agnostic; caller should send Lyria a *collapsed* (and capped) symbol list |
| **C++ engine + audio tool** | `sas-audio-engine`, `sas-audio-tool` | **none** | Zero first-party chord code; `createMidiClip` already takes fractional `startBeat`/`durationBeats` (`TrackManager.cpp:957`, `IPCServer.cpp:2140`) |
| **Export/import** | `project-export-service.ts`, `project-import-service.ts`, `ableton-export-service.ts` | **none** | `.sasproj` preserves `position` verbatim both ways; Ableton/MIDI exports carry **no chords at all** (stems + note MIDI) |
| **Consistency checker** | `contract-midi-consistency.ts:173-196` | **must-change** (test-only consumer) | Downbeat sampling → per-segment comparison |
| **Tests** | see §9 | **2 files must change**, ~12 read-through | The two pin the exact behavior being removed |

---

## 5. Generation design

### 5.1 The grammar: bar-grouped pipe string

The `progression` field stays a single `z.string()` (`MusicalParametersSchema:353-363` — shape untouched; Gemini's `response_format` is broken, so JSON stays prompt-requested + post-hoc `safeParse`). Bars are separated by `|`; each **bar-cell** is either **one Roman token** (chord holds the whole bar) or **exactly four space-separated beat slots**, where `.` means "keep the previous chord sounding":

```
8 bars:   i | i | VI . . V7 | i | iv . v7 . | VI | V7 | i . . V7
```

```
progression = bar-cell , { " | " , bar-cell } ;         (* cell count == targetBars *)
bar-cell    = chord                                     (* whole bar *)
            | slot " " slot " " slot " " slot ;         (* exactly 4 beat slots *)
slot        = chord | "." ;
chord       = roman ;                                   (* existing romanPattern + mode vocab, unchanged *)
```

**Why this grammar wins** (the criterion that matters most is emission reliability *without* server-side schema enforcement):

- The entire current safety net hinges on bar count being a **top-level countable** — "count them before responding" works because tokens map 1:1 to bars. Pipe cells preserve that exactly (cells == bars) while making harmonic rhythm *orthogonal* to it: subdividing a bar doesn't change the count, so the `tooFewBars` retry logic survives with a one-line change (count `|`-cells instead of hyphens).
- It's lead-sheet notation Gemini has seen a million times, and it reads perfectly in logs.
- A legacy plain hyphen answer (`i-VI-V7-i`) is trivially detected (no `|`) and parses as one-per-bar **forever** — the parser is unconditionally dual-grammar.

Rejected alternatives: duration suffixes `i-VI(2)-V7(2)` (turns correctness into *sum arithmetic*, which LLMs fail without enforcement); JSON array-of-arrays (nested count constraints inside an unenforced envelope, 2-3× tokens, unreadable logs); event lists `[{roman, startBeat}]` (absolute-beat arithmetic invites off-by-one hallucinations; "bar count" stops being a count).

Constraints: the first slot of bar 1 must be a chord. 2- and 3-slot cells are **not taught** (one rule: "1 token or 4 slots") but are repaired sensibly (below). `/` and `%` are accepted as hold synonyms (chart-notation habits), normalized to `.`.

### 5.2 Parser & repair (successor to `validateProgressionResult`)

Repair stays **correctness-only** — vocabulary, grid, count. Taste is never repaired (see §6).

| Defect | Repair | Rationale |
|---|---|---|
| Slot fails pattern / out of vocab | **Hold previous** (not tonic) | Harmonically neutral — it's what the music was already doing; a mid-bar tonic injection can break function |
| Bar 1, slot 1 invalid or `.` | Tonic (`i`/`I`) | No previous chord exists; matches today's rule |
| Whole cell garbage | Whole-bar hold of previous (bar 1 → tonic) | Same neutrality at bar scale |
| 2 slots `A B` | `A . B .` (halves) | Overwhelmingly the intent; grid alignment, not taste |
| 3 slots `A B C` | `A B C .` | Grid alignment |
| 5+ slots | Keep first 4 | Grid alignment |
| Cell count ≠ bars | Tile/trim **cells** (as today); holds resolved *after* length repair, left-to-right | Preserves existing semantics |
| Zero valid chords anywhere | `null` → random in-key fallback | Unchanged |

The parser outputs bar-cell strings (`progression: string[]`, `length === bars` — every existing length invariant and log join survives) plus a shared **`expandBarCell()`** helper that `generateChordsFromProgression` uses to emit the dense per-beat array. One source of truth for expansion; the invariant assert at `contract-prompt-service.ts:638-644` is unchanged.

### 5.3 Retry loop

Triggers unchanged in kind (`:946-1036`): `tooFewBars` = **cell** count < `targetBars` (scenes ≥ 8 bars); `countOutOfKeyTokens` counts **sounding slots** (holds excluded), absolute threshold stays `> 2`. "Subdivided too much for the genre" is deliberately **not** a retry trigger — that's taste, owned by the prompt. The badness comparison (`|cells − target| + outOfKeySlots`) carries over 1:1.

One easy-to-miss supporting change: the reference-seeds line (`getAllProgressionStrings().slice(0,12)`, prompt `:746`) must be rendered **pipe-separated** — hyphen-joined examples would prime the model back into the legacy format.

### 5.4 Verbatim prompt changes (contract composition)

Replace `PROGRESSION LENGTH — CRITICAL` (`:715-718`) with:

```
PROGRESSION FORMAT & LENGTH — CRITICAL:
- The scene is ${targetBars} bars long. Write EXACTLY ${targetBars} bar-cells separated by " | " — one cell per bar. Count the cells before responding: ${targetBars} cells, ${targetBars - 1} pipe separators.
- Each bar-cell is EITHER one Roman numeral (that chord holds for the whole bar) OR exactly 4 space-separated beat slots, where "." means "keep the previous chord sounding on this beat".
- Example cell shapes: "i" (whole bar) · "VI . . V7" (VI on beats 1-3, V7 on beat 4) · "iv . V7 ." (half-bar each).
- Example 4-bar progression: "i | VI . . V7 | i | iv . V7 ."
- The first slot of bar 1 must be a chord, never ".". Use "|" ONLY between bars.
- Do NOT output a short loop and rely on it repeating. Compose all ${targetBars} bars with real harmonic movement.
```

Insert a new **HARMONIC RHYTHM** section after the vocabulary block (`:720-723`) — full text in §6.2. Extend HARMONIC MOVEMENT & TENSION point 3 with: *"A beat-4 push into the dominant in the final cell is a good way to do this."* Replace `buildProgressionRetryMessage` (`:774-779`) with:

```
Your previous "progression" did not meet the requirements. Re-output the SAME JSON object, but the "progression" field MUST contain EXACTLY ${targetBars} bar-cells separated by " | " — one cell per bar, in ${key.tonic} ${key.mode}. A cell is ONE Roman numeral (whole bar) or exactly 4 space-separated beat slots where "." holds the previous chord. Stay IN KEY: use ONLY the allowed in-key Roman numerals. A few borrowed colour chords (bVII, bVI, bII) are fine, but MOST chords must be diatonic. Do NOT return a short loop and rely on repetition. Compose all ${targetBars} bars with real harmonic movement. Count the cells before responding: ${targetBars} cells, ${targetBars - 1} pipes.
```

### 5.5 Transition twin

Transitions keep their working JSON envelope — `"chords": [...]` with exactly `bars` elements (the count invariant lives in array length). Each element becomes a bar-cell of concrete tokens: `"A:min"` or `"D:7 . G:7 ."`. Per-slot parsing goes through the existing `parseTransitionChordToken`; repairs mirror §5.2 (bar-1 fallback = *target* tonic).

**The landing guarantee is preserved and slightly enriched.** Today the final bar is deterministically overwritten with the target tonic (`perBar[bars-1] = toTonic`, `:1305-1308`). New rule: a whole-bar final element → replaced with `toTonic` exactly as today; a 4-slot final element → **slots 3 and 4 overwritten** with `toTonic`, slots 1-2 kept. Two lines of code, and it enables the one musical payoff subdivision buys a transition — an in-bar authentic cadence (`G:7 . C:maj C:maj`: dominant on beats 1-2, guaranteed ≥ half a bar of settled tonic before the handoff). The penultimate-dominant push stays prompt-guided, as today. Prompt addition (transition CHORD FORMAT):

```
Each array element is ONE BAR — normally a single chord. To change chords mid-bar, write 4 space-separated beat slots where "." holds the previous chord, e.g. "G:7 . D:7 ." (G:7 on beats 1-2, D:7 on beats 3-4). Save mid-bar changes for near the arrival: the second-to-last bar may push the dominant onto beat 3 or 4. The FINAL bar must land on the ${toStr} tonic — at minimum beats 3-4 (they will be enforced); a single whole-bar tonic is the safe choice.
```

The deterministic fallback (`buildFallbackTransitionPerBar`) and `expandPerBarToBeats` stay unchanged — per-bar output remains valid dense data.

### 5.6 MIDI-generation follow-through

The beat-by-beat chart (`llm-service.ts:223-234`) already renders mid-bar changes with zero format work (`Bar 3: F | F | Bb | Bb`). What changes is bar-oriented *language* in the role guidance (`:284-350`):

- **KICKS / SNARES / HATS** — replace "use pitch C during C bar, D during Dm bars…" with: *"Pitch follows the beat-by-beat chart: use the ROOT of whichever chord is active on each beat. If a bar reads `C | C | G | G`, play C roots on beats 1-2 and G roots on beats 3-4 of that bar."*
- **BASS** — append: *"When the chart shows a mid-bar chord change, land the new chord's root exactly on the beat it changes."*
- **808S** — *"favor chord root on strong beats and at every chord change."*
- **KEYS** — *"favor smooth voice-leading across chord changes (including mid-bar changes); re-voice at the exact beat the chart changes chord."*
- **Chord block** — one added line: *"A bar showing two different chords changes harmony mid-bar — align notes to the exact beat of each change."*
- **Concurrent IMPORTANT block** item 1 → *"Follow the beat-by-beat chord progression exactly, including mid-bar changes."*

Plugin prompts need **nothing**: `sas-bass-plugin` already says "land roots or fifths of the *current* chord (see the chord progression beats in the context) on strong beats" (plus approach notes into changes); `sas-instrument-plugin` already says "consistent with the chord progression *at each beat*"; the drum plugin is harmony-blind (fixed pitch 60) by design. The host prefix format `symbol (beat X-Y)` already expresses arbitrary boundaries.

There is deliberately **no structural note-vs-chord enforcement** (no chord-tone snapping exists today and none is added — `enforceScale` stays key-scale only). For observability, `contract-midi-consistency.ts` (test-only) upgrades from downbeat sampling to per-segment comparison so *tests* catch drift.

### 5.7 Chord previewer

`ChordPreviewPlayer.play()` input becomes collapsed segments `[{symbol, startQn, endQn}]` (additive API; the old one-per-bar signature keeps working). Scheduling operates on **slices = segments split at bar boundaries**: attack at `startQn × 60/bpm`, hold `(endQn − startQn) × 60/bpm`, existing envelope. Consequences: a sub-bar chord attacks at its exact beat, and a multi-bar hold **re-attacks at each barline** — which is exactly today's audible behavior for repeated chords, so **existing projects sound identical**, and the decaying piano sample never falls silent mid-hold. The `advance` event carries `{sliceIndex, startQn}` so the grid highlight can follow beat cells.

---

## 6. Harmonic-rhythm policy — "just because we can, should we?"

### 6.1 Principle: permission, not assignment

Per-beat resolution is capability, not a directive. The **default remains one chord per bar**; subdivision is *earned* by genre idiom or the user's explicit words. All of this lives in prose prompts — no validator ever rejects a progression for being too busy or too static. (This follows the project's standing decision: musical judgment belongs in prompts; structural validation is for correctness only. The same decision that rejected deterministic key-choice overrides.)

### 6.2 Genre defaults — the new HARMONIC RHYTHM prompt section (verbatim)

```
HARMONIC RHYTHM (how often chords change):
- DEFAULT: one chord per bar — a single Roman numeral per cell. When in doubt, stay at one chord per bar.
- Subdividing a bar is PERMISSION, not a requirement. Use it only where the genre idiom or the user's words call for it, and keep subdivided bars a MINORITY of the progression.
- Genre guidance:
  * Static electronic (techno, house, minimal, dubstep, psytrance, industrial): hold ONE chord for 1-2 bars (repeat the same numeral in consecutive cells). Mid-bar changes are rare here — usually none at all.
  * Pop / rock / punk / folk / country: one chord per bar; at most an occasional push — a new chord on beat 3 or 4 of a phrase-ending bar (e.g. "IV . . V").
  * Funk / R&B / neo-soul / jazz / gospel / bossa / soul / disco / lofi: two chords per bar is idiomatic and welcome ("IIm7 . V7 ."); use full 4-chords-in-a-bar cells sparingly — turnarounds and walk-ups only.
  * Drum & bass / ambient / cinematic / ballads: slow harmonic rhythm — hold chords for 1-2 bars.
- CADENCES: the tension in the final 1-2 bars may use a beat-4 push (e.g. final cell "iv . . V7") so the dominant lands just before the loop restarts.
- THE USER'S WORDS ALWAYS WIN: if the description says anything about chord-change speed or placement — "a chord change every two beats", "hits on beat 4", "one chord the whole time", "busy jazz changes" — follow it exactly, even against the genre guidance above.
```

The static-electronic line is the **no-regress guarantee** for the existing catalogue's genres: today's sparse vamps stay sparse.

### 6.3 User-text override: pass-through is enough for v1

**No explicit density parser ships in v1.** The user's prompt already flows verbatim to the LLM; the "user's words always win" paragraph is the whole mechanism. The `barsAuthority` precedent deliberately does *not* transfer: bar count sizes the grid, must be resolved deterministically *before* the LLM call, and has a competing caller-side authority (the bar selector UI). Harmonic rhythm lives entirely *inside* a fixed grid, has no caller-side control to conflict with, and no deterministic consumer that needs a pre-resolved value. (Regex density detection was considered and rejected — it's exactly the pattern-matching-heuristic style the project forbids, and a second source of truth for something the model already reads.) Reserve a `harmonicRhythmAuthority: 'prompt' | 'caller'` for the day a UI density selector exists.

### 6.4 Offline engine & 🎲 shuffle (optional Phase 2b)

The offline T/S/D Markov engine keeps emitting one roman per bar in the core plan — its output is valid dense data forever, and an untouched offline path is the strongest reliability backstop while the LLM grammar proves out. Once it has, an optional **anticipation-only rhythmizer** post-pass keeps offline output from sounding flatter than LLM output:

- Per **interior** bar, draw a split from a per-style weighted table — `[4]` (whole bar), `[2,2]`, or `[3,1]`; a subdivided bar plays its own chord then **anticipates the next bar's chord** in the final segment (skip when next == current). Zero new chord-choice logic; function-correct by construction.
- `cadencePush` adds `[3,1]` weight on bars entering each 4-bar period boundary — the classic push into the next downbeat chord.
- The final bar is never split (the "ends poised on the dominant" guarantee is preserved verbatim).
- **Static styles are absent from the table → bit-identical output to today.** Suggested weights: jazz/bossa `[4]×5 [2,2]×4 [3,1]×1`, soul/rnb/funk `6/3/1`, lofi `7/3/0`, pop/rock `9/0/1`, static genres none.

---

## 7. Prompt-size analysis (the "important" question)

Assumptions: 16-bar scene (worst supported), ~4 chars/token, symbols avg 3.5 chars. **Today** = 1 chord/bar (≤16 segments, typically ~4-6); **Realistic** = ≤2 changes/bar average (32 segments — well above what §6's policy produces in practice); **Worst** = all 64 beats distinct (pathological; the grammar's hard ceiling).

| Surface | Today | Realistic | Worst |
|---|---|---|---|
| (a) `llm-service` beat-by-beat block (`:223-234`) — shape is density-invariant | ~135 tok | ~135 tok | ~155 tok |
| (b) Host "Musical Context" chord line (`host-services.ts:144-158`; same block for transitions) | ≤70 (typ ~26) | ~135 | ~290 |
| (c) `formatConcurrentTracks` segment headers × 5 concurrent tracks (note JSON itself unchanged) | ≤480 (typ ~180) | ~960 | ~1,920 |
| (d) Sibling PROJECT CONTEXT × 4 siblings (RLE-collapsed) | ≤115 | ~225 | ~450 |
| (e) Contract response `progression` field | ~18 | ~45 | ~95 |
| (e′) Contract system-prompt delta (grammar + rhythm sections, once per contract call) | — | +~550 | +~550 |
| **Chord context per full-context MIDI generation (a+b+c)** | **~650 (typ ~340)** | **~1,230** | **~2,365** |

**Verdict: no architectural risk on either axis.**

- Against the **1M-token context window**: a worst-case full-context generation prompt lands around ~20K tokens total — 2% of the window.
- Against **daily quota** (free 100K/day, paid 150K/day): the realistic delta is ~+600 tokens per full-context generation on a subdivided scene (~+4% on a ~15K-token call) plus ~+550 per contract call. Since the policy keeps most scenes at one chord per bar (and static genres at one per 1-2 bars), the blended daily impact is single-digit percent.
- The progression appears **once** per prompt in (a)/(b)/(d); the only per-track multiplier is (c)'s segment headers, whose note JSON — the dominant cost — does not grow at all (same notes, more buckets), and which is already bounded by `GEN_CTX_MAX_TOTAL_NOTES = 1000` with empty-segment skipping.

Mitigations (mostly already in place — keep them): RLE collapse everywhere a chord list renders (only *actual* changes cost tokens); the grammar's ≤4-changes/bar ceiling; the 1000-note concurrent cap; the chat preamble's 80-char chord cap (Phase 1 feeds it the compact form so it truncates on segment boundaries, not mid-token). **Two new ones:** cap the Lyria `chords` list at ~16 collapsed segments (`lyria_proxy.py` receives a flat `List[str]` with no RLE of its own — a 64-symbol list would degrade the *audio prompt* long before it costs tokens), and cap sibling chord strings at ~24 labels + `…` (the "don't reuse this progression / stay key-compatible" rule survives truncation fully).

---

## 8. Backward compatibility — zero migration

### 8.1 Why no migration exists

The stored shape does not change. Bar-aligned runs-of-4 **are** valid per-beat data whose values happen to repeat. The `length === bars × 4` invariant and the DB CHECK constraints are untouched, so old and new builds' DB layers accept both old and new rows. Nothing re-derives positions on load; export/import copies the blobs verbatim.

### 8.2 Old build opening NEW (sub-bar) data — reader walk

| Reader (old build) | Behavior on sub-bar data |
|---|---|
| `ChordProgressionBar` (`chords[bar*4]`) | Shows the downbeat chord of each bar. Display simplification, no crash |
| `chord-preview-player` | Plays the downbeat chord per bar. Degraded, not broken |
| `handleChordChange` (writes all 4 beats) | Editing a bar **flattens that one bar** to a single chord — the only lossy path, localized, user-initiated, and still valid data |
| `chord-timing` expand/collapse → `getMusicalContext`, transition designer | Natively per-beat — **track generation follows sub-bar chords correctly even on old builds** |
| `generation-context-builder` (`chords[beatIndex]`) | Dense indexing — correct |
| `llm-service` chord block | Prints every beat slot — correct |
| Host context line / sibling context / SDK buckets | RLE — correct, just more segments |
| `handleBarsChange` guard, `setSceneBars` destroy-on-resize | Length-based — identical behavior |
| `contract-midi-consistency` | Weaker check (downbeat only); test-only |

### 8.3 New build opening OLD data

Runs of 4 collapse to whole-bar segments; the merged-cell grid renders one chord per bar; prompts are identical post-collapse; the previewer re-attacks per bar exactly as today. **Strict no-op** — old projects look, sound, and generate identically.

### 8.4 `.sas` / `.sasproj` round-trip, Ableton, MIDI export

Progressions live as JSON blobs mirrored verbatim by `saveChordProgression`; export (`project-export-service.ts:54-80,124-126`) preserves `position` values untouched and import (`:359-374`) re-inserts without normalization — sub-bar data round-trips byte-identically through old and new builds alike. **Ableton export and MIDI export carry no chord data at all** (rendered stems + note-level MIDI), so they have zero blast radius.

### 8.5 The album

All 14 projects in `~/Desktop/SignalsAndSorcery-Album/` (and all 512 scenes in the live DB) are verified dense bar-aligned data — they need nothing, and every phase of this plan leaves them rendering and regenerating exactly as today. (Reminder from the July repair: the live DB is the system of record; most album `.sas` files are stale skeletons until re-exported.)

---

## 9. Phased implementation plan

Phases are independently shippable, ordered so the app can faithfully **display and play** sub-bar data before anything **produces** it. Gates for every phase: `npm test` (one jest at a time, timeboxed) + `npx tsc --noEmit` + changed-files eslint. Only **two existing test files** are edited across the whole program — both pin the exact behavior being removed; everything else is net-new test files (per the prefer-new-tests policy).

### Phase 0 — Groundwork & bugfix (S)

Standalone correctness fix; no behavior change for well-formed data.

1. **Fix `set_musical_context` sparse write** (`musical-context-tools.ts:287-304`): tile/trim tokens to the scene's bars, expand to dense per-beat entries (`position: 0..bars*4-1`), assert the invariant before `saveChordProgression`. (Today it writes `position: i*4` with length = token count — gaps read as `undefined` downstream. Pre-existing latent bug.)
2. **Collapse `get_musical_context` output** (`:271-274`) so it prints `Am - F - C - G` instead of every beat.
3. **Consolidate 3 of the 4 collapse impls** onto the `chord-timing.ts` pair, relocated/mirrored into a pure shared module importable by both processes: `generation-context-builder.buildChordTiming`, `sibling-scene-context.collapseChordProgression`, `musical-context-tools.formatChords`. The shared helper must handle the string-vs-object entry duality (`"Am"` vs `{root,quality,position}` both legitimately occur in `loop_sections.chord_progression`). Defer the `scene-chord.ts` change-tracker dedup (equality-only, not display).
4. **New `assertDenseChordGrid(chords, bars)`** helper, wired at the write seams: `saveChordProgression`, `compose-contract-tool`, fixed `set_musical_context`, `generateChordsFromProgression`/transition expansion, `updateChordProgression`.

New tests: dense-write regression (set → read back via generation-context → no `undefined`, length = bars×4); cross-impl collapse-parity on bar-aligned / sub-bar / string / object / mixed fixtures. **Rollback:** plain revert.

### Phase 1 — Read-path: faithful display + playback (M)

After this phase the app renders and auditions sub-bar data correctly; nothing produces it yet.

1. `ChordProgressionBar.tsx`: keep one row per bar and the 4-cell grid, render **actual per-beat values** with consecutive identical cells merged (flex-grow run cells); derive the preview feed from collapsed segments instead of `chords[bar*4]`; badge bars containing sub-bar changes (so later bar-flattening edits aren't invisible). Keep `data-testid`s stable.
2. `chord-preview-player.ts`: additive segments API per §5.7 (old signature keeps working — existing tests untouched).
3. `LoopWorkstation.tsx:607`: collapse before populating `PluginSceneContext.chords` (makes the SDK's "deduped" doc claim true; no plugin reads it structurally today).
4. Chat preamble (`panel-tools.ts:1279-1288`): feed the compact collapsed form so the 80-char cap truncates cleanly.
5. Lyria callers: send collapsed symbols, capped ~16 segments.

New tests: sub-bar render fixture (merged cells) + bar-aligned fixture (pixel-equivalent to today); segment scheduling with fake timers. **Existing-test edit (flagged): `ChordProgressionBar.test.tsx`** — only if the merged-cell markup breaks render assertions. Manual verify: inject a sub-bar progression into a scratch project (dev SQLite edit, valid dense shape) → grid shows the split bar, preview audibly changes mid-bar, generated MIDI follows it (the read path is already correct); open an album project → identical to today. **Rollback:** pure read path, revert.

### Phase 2 — Generation: producers emit sub-bar (L)

Ships behind a **prompt-level kill-switch**: one flag (e.g. `SAS_PER_BEAT_CHORDS`) selects the prompt variant only. The parser is *unconditionally* dual-grammar and both variants produce dense bars×4 output, so flipping the flag is always safe — including against already-written sub-bar data.

1. **New `progression-grammar.ts`** (music-engine/services): `parse` / `format` / `validate` + `expandBarCell`; token-agnostic (Roman for contracts, concrete `root:quality` for transitions and agent tools); always accepts the legacy hyphen list.
2. `contract-description-extractor.ts`: prompt rewrite (§5.4), pipe-formatted seeds, per-slot `validateProgressionResult` (§5.2), retry adaptation (§5.3).
3. `contract-prompt-service.ts`: `generateChordsFromProgression` accepts per-slot input via `expandBarCell`; transition twin + final-slot anchor (§5.5).
4. `llm-service.ts`: role-language edits (§5.6).
5. `offline-progression-engine.ts`: **deliberately unchanged** in this phase.

New tests: grammar round-trip/holds/repairs for both vocabularies; extractor with mocked LLM returning old-style, new-style, mixed, garbage (dense invariant + repair + retry adoption); transition sub-bar (mid-bars free, final slots anchored). **Existing-test edit (flagged): `chord-progression-bars-matrix.integration.test.ts`** — its "changes only on bar boundaries" assertion *is* the removed behavior; replace with the §3.1 invariant. Manual verify: contract creation at bars {2,4,8,16}; 🎲 online shuffle; transition creation; `handleBarsChange` resize-regen; flag OFF must produce byte-identical prompts to today; watch extractor retry-rate logs ON vs OFF. **Rollback:** flip the flag (no deploy); full revert also safe.

### Phase 2b — Offline rhythmizer (S, optional)

The §6.4 anticipation post-pass + `STYLE_RHYTHM` tables. Static styles bit-identical by construction (guarded by a regression test). Ship only after Phase 2's retry-rate data looks healthy.

### Phase 3 — Authoring: editing UX, agent I/O, consistency, SDK (M–L)

1. **Beat-level editing** — *(as built, revised by user decision 2026-07-10)*: clicking a beat cell opens the picker scoped to THAT BEAT and fires `onChordChange(barIndex, chord, [beat, beat+1])`; there is **no whole-bar gesture** — a full-bar change is four clicks. (The originally-planned bar-click default + ⌥-click subdivide shipped first and was replaced the same day at the user's direction.) `handleChordChange` writes only the targeted beats; the no-range whole-bar form remains for programmatic callers. One gesture = one `updateChordProgression` call (undo atomicity — `undo-service` snapshots whole rows, shape-agnostic).
2. **Agent I/O**: `set_musical_context` accepts the bar-grouped concrete grammar; `get_musical_context` emits it when data is sub-bar, plain collapsed otherwise.
3. **`contract-midi-consistency.ts`**: downbeat sampling → per-segment comparison.
4. **SDK** (via sas-plugin-sdk properly — build after editing; minor bump from the current host gate, 2.41.0 → 2.42.0 as of writing; reconcile the SDK repo's stale version constants while there — see Appendix A #6): additive `PluginSceneContext.chordTiming?: PluginChordTiming[]`; update the SDK docs.
5. Docs: update this proposal to as-built; refresh the `chord-timing.ts` docblock.

New tests: beat-range edit + bar-flatten round-trip; get/set grammar round-trip; per-segment consistency cases. Existing picker tests edited only where they pin "picker writes all 4 beats" (flagged). Manual verify: subdivide a bar → hear it → generate against it → chat-agent round-trip → .sas export/import preserves it byte-identically.

---

## 10. Risks & out of scope

### 10.1 Risk register

| # | Risk | Mitigation |
|---|---|---|
| R1 | **Collapse-impl divergence** — 4 RLE impls agree today only because bar-aligned data makes them trivially equivalent; the string-vs-object duality doubles the hazard | Phase 0 consolidates *before* any producer exists; cross-impl parity tests on sub-bar + mixed fixtures |
| R2 | **Grammar lowers LLM compliance** (miscounted cells, dot misuse) → higher retry/fallback rates | Count invariant preserved by design; forgiving per-slot repair; parser always accepts legacy answers; offline fallback untouched; kill-switch reverts the prompt without deploy; monitor retry logs |
| R3 | **Chat 80-char truncation** garbles per-beat strings mid-token | Phase 1 feeds the compact collapsed form; worst-case fixture test |
| R4 | **Token bloat** | §7: bounded and small — RLE everywhere, ≤4 changes/bar ceiling, 1000-note cap, new Lyria/sibling caps; policy keeps typical output sparse |
| R5 | **Silent flattening by bar-level editors** until Phase 3 (and by old builds forever) | Localized to the edited bar, user-initiated, still-valid data; Phase 1 badges mixed bars so it isn't invisible; Phase 3 makes flatten an explicit gesture |
| R6 | **Transition landing weakened** by sub-bar freedom | Deterministic anchor keeps ≥ beats 3-4 of the final bar on the target tonic; only mid-transition bars gain freedom |
| R7 | **Triple-storage drift** | No new write paths — everything still funnels through `saveChordProgression`/`updateChordProgression`; `assertDenseChordGrid` at those seams |
| R8 | **Undo / history granularity** with per-beat edits | One gesture = one update call; verified during Phase 3 |
| R9 | **Existing-test edits vs prefer-new-tests policy** | Only 2 files must change, both pinning the removed behavior; called out per phase for explicit sign-off |

### 10.2 Out of scope

- **Time signatures** — `beatsPerBar = 4` stays hardcoded; `projects.time_signature` remains inert.
- **Eighth-note or finer** — future upgrade path only (§3.3); it is a real migration, which is exactly why the quarter-note ceiling is cheap now.
- **Piano-roll chord overlay** — natural future consumer of `PluginSceneContext.chordTiming`; not built here.
- **Chord-tone snapping / LLM-as-resolver / structural taste validators** — previously rejected pattern; validation stays vocab/grid/count.
- **`bars_per_chord` resurrection** — forbidden (historic 4×-stretch bug).
- **Drum-plugin harmony awareness**; synth/loops submodule changes; gateway schema changes.
- **Deleting dead code** (`formatGenerationContext`, `midi-loop-generator`) — separate hygiene, noted in Appendix A.

---

## Appendix A — Latent issues found during this R&D

Found while mapping the blast radius; all pre-exist this proposal:

1. **`set_musical_context` writes invariant-violating sparse data** (`musical-context-tools.ts:287-304`): `position: i*4`, `bars_per_chord: 4`, length = token count. Downstream dense readers (`buildChordTiming`'s `chords[beatIndex]`) hit `undefined` gaps → broken generation timing for agent-set contracts. **Fixed in Phase 0.**
2. **`get_musical_context` never collapses** (`:271-274`) — prints `Am - Am - Am - Am - …` for every dense progression, contradicting its own doc example. **Fixed in Phase 0.**
3. **SDK doc/runtime mismatch**: `PluginSceneContext.chords` is documented as deduped (`["Cm","Fm","G"]`) but receives the raw dense 64-entry array (`LoopWorkstation.tsx:607`). No plugin reads it structurally today. **Fixed in Phase 1.**
4. **`formatGenerationContext` is dead code** (`generation-midi-tools.ts:461-531`) — computed into `contextPrompt` and never used; easy to mistake for the real chord formatter (`llm-service.ts`).
5. **`midi-loop-generator.ts` treats chords as per-bar** (`:97-262`) — opposite of the store — but is dead on the live path (only caller `coordinateTracks` has zero production call sites).
6. **SDK version drift (three-way)**: the sas-app host gate says `PLUGIN_SDK_VERSION = '2.41.0'` (`src/shared/constants/sdk-version.ts`), while the sas-plugin-sdk repo's own constant says `2.40.0` and its `package.json` says `2.35.4`. Reconciled in Phase 3's bump.
7. **`bars_per_chord` values disagree across writers** (1 vs 4) — harmless because nothing reads it; keep it that way.

## Appendix B — Key file index

| Role | File |
|---|---|
| Stored entry type + expand/collapse (canonical) | `src/main/services/chord-timing.ts` |
| Contract prompt / schema / validator / retry / transition prompt | `src/music-engine/services/contract-description-extractor.ts` |
| Orchestrator + roman→dense expansion + transition fallback | `src/music-engine/services/contract-prompt-service.ts` |
| Offline progression engine (T/S/D Markov) | `src/music-engine/services/offline-progression-engine.ts` |
| App-native MIDI prompt (beat-by-beat chart + role guidance) | `src/main/services/llm-service.ts` |
| Plugin musical context (expand→collapse → segments) | `src/main/services/plugin-host-impl.ts`, `src/main/services/plugin-host-mixins/host-services.ts` |
| Renderer segment builder (2nd impl → consolidate) | `src/music-engine/services/generation-context-builder.ts` |
| Sibling prompt context (3rd impl → consolidate) | `src/main/services/sibling-scene-context.ts` |
| Chord grid + previewer feed | `src/renderer/components/ChordProgressionBar.tsx` |
| Chord previewer (Web Audio) | `src/renderer/services/chord-preview-player.ts` |
| Manual edit writer + plugin scene context | `src/renderer/components/LoopWorkstation.tsx` |
| Agent get/set tools (sparse-write bug) | `src/main/tools/musical-context-tools.ts` |
| Transition MIDI/context assembly | `src/main/services/transition-designer-service.ts` |
| Consistency checker (test-only) | `src/music-engine/services/contract-midi-consistency.ts` |
| SDK timing types + concurrent formatter | `sas-plugin-sdk/src/types/plugin-sdk.types.ts`, `sas-plugin-sdk/src/utils/format-concurrent-tracks.ts` |
| Gateway chord surface (Lyria only) | `sas-gateway/app/routes/lyria_proxy.py` |
