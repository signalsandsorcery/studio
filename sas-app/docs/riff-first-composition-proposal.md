# Riff-First Composition — Proposal

**Status:** PROPOSAL — exploration complete, implementation not started
**Date:** 2026-07-11
**Decisions locked (with user, 2026-07-11):**
1. Entry fork = **two entry cards inside the Contract accordion's empty state** (no modal mode-picker).
2. v1 riff host = **synth panel only** (bass/arp generalization is future work).

**Related:** `per-beat-chord-resolution-proposal.md`, `counterpoint-arranger-proposal.md`
All `file:line` references verified against the tree on 2026-07-11.

---

## 1. Executive summary

S&S is contract-first: every scene starts from a chord contract (key / chords / BPM / genre) and every panel generates against it. That works beautifully for harmony-led music and neglects a massive chunk of music that is **riff-led** — funk, metal, techno, acid, berlin school — where the melodic cell comes first and the harmony is *implied by* the riff. Today you can generate a riff on top of a minimal progression, but you cannot pre-determine what the riff will be; the riff is downstream of chords, never upstream.

This proposal adds a second entry point: **prompt a riff first, iterate until happy, then derive the contract from the riff.** The scene then proceeds exactly as today — same contract view, same panels, same generation chokepoint.

**The headline finding: the architecture does not fight this.** The "contract required" rule is a renderer-side nudge, not an engine invariant, and nearly every primitive the flow needs already ships.

| Question | Answer | Detail |
|---|---|---|
| Is riff-first worth building? | **YES** | Fills a real genre gap; it is an *entry point* for a scene's harmonic frame, not a song generator (§8) |
| Does the architecture fight it? | **NO** | The contract gate is renderer-only; the engine tolerates empty/1-chord contexts today (§2.2) |
| Do we need to "move the riff into the synth panel"? | **NO** | The riff is born as a real synth track; there is nothing to port (§3.2) |
| Does the "silently generate against a single chord" idea work? | **YES** | A single chord is just a dense per-beat grid that collapses to one segment; zero downstream breakage (§3.3) |
| What is genuinely net-new? | **notes→chords harmonization** | No chord-detection-from-MIDI exists anywhere in app/SDK/plugins; for a monophonic riff this is *harmonization*, not extraction (§4) |
| Biggest UX collision? | **The contract lock** | The contract locks the moment ANY track exists; riff-first creates a track before the contract is final. Fix: reframe the lock as "dependent tracks exist" (§5) |
| Estimated blast radius | **Small** | One new service (harmonizer), one new empty-state UI, one gate carve-out, zero schema migrations for the core flow (§9) |

---

## 2. Current state

### 2.1 The contract-first funnel (renderer)

- `hasContract` is computed at `src/renderer/components/LoopWorkstation.tsx:614` as `!!(scene.genre || scene.contractPrompt) && !!(cp?.chords?.length)`. A fresh scene is seeded with **random chords but no genre/prompt** (`src/music-engine/models/LoopProject.ts:372` `createScene` → `:380-381` `generateIntelligentKeyAndChords` / `generateRandomKeyAndChords`), so `hasContract` starts **false**.
- The app funnels the user to the contract: new-scene / scene-switch handlers auto-open the Contract accordion and focus the description input; the scene tab pulses **"GENERATE A CONTRACT"** (`SceneTab.tsx:64-92`); every generator panel subtitle reads **"needs a contract"** (`LoopWorkstation.tsx:3970` et al.) and the SDK panel shell gates its compose UI on `needsContract = !sceneContext?.hasContract` (`sas-plugin-sdk/src/panel-core/useGeneratorPanelCore.tsx:756`).
- The prompt path: `handleContractPromptSubmit` (`LoopWorkstation.tsx:3329`) → IPC → `generateContractFromPrompt` (`src/music-engine/services/contract-prompt-service.ts:533`), which runs parallel LLM extraction of key/progression/BPM/genre (`extractFromDescription`, `:574`) and emits a **dense per-beat chord array**.
- Once any track exists, the contract is **immutable**: submit refuses with a "Contract Locked" toast (`LoopWorkstation.tsx:3340`, `:3835`) and the `ChordProgressionBar` per-beat grid renders `locked`.

### 2.2 The engine does NOT require a contract

- The single read chokepoint is `src/main/services/generation-context-service.ts` — `loadSceneMusicalCore` (`:120`) + `buildPluginGenerationContext` (`:330`). Both Path A (panels via `PluginHost`) and Path B (agent tools) delegate to it.
- `getMusicalContext()` falls back to `{ key: 'C', chordProgression: [], … }` when no progression exists (`src/main/services/plugin-host-impl.ts:~2325`); `generateWithLLM` (`src/main/services/plugin-host-mixins/host-services.ts:132`) renders `Chord Progression: none` for the empty case and even has a `skipContextPrefix` escape hatch (`:141`); `segmentNotesByChords` (`generation-context-service.ts:286`) has an explicit zero-chord branch.
- The synth panel's own generation function (`sas-synth-plugin/SynthGeneratorPanel.tsx:82` `generateSynthTrack`) never checks `hasContract` — only the panel shell's CTA does.

**Conclusion: "contract required" is a UI nudge. Riff-first only needs to relax the nudge in a controlled way, not re-plumb generation.**

### 2.3 Primitives that already exist and get reused

| Need | Already shipped | Where |
|---|---|---|
| Store any chord shape incl. one chord for a whole loop | Dense per-beat grid + run-length collapse | `src/main/services/chord-timing.ts:42,75`; `chord_progressions` table (`{root, quality, position}[]`, one per beat) |
| Write derived chords into the contract | `updateChordProgression` | `src/music-engine/services/loop-project-mixins/scene-chord.ts:278` → `project-binding-service.ts` |
| Pull key/BPM/genre out of a free-text prompt | `extractFromDescription` | `contract-prompt-service.ts:574` |
| Read the riff's actual notes back (incl. manual piano-roll edits) | `readMidiNotes` (live engine state) | `src/main/services/plugin-host-mixins/midi.ts:94` |
| Hand MIDI between panels, if ever needed | Port-track flow (SDK 2.20.0): `readImportableTrackMidi` → `writeMidiClip` | `midi.ts:126,33`; `useGeneratorPanelCore.tsx:619-687` `handlePortTrack` |
| Make later layers write *against the riff*, not just the chords | Reference pinning: `pinTrackDbIds`, budget-exempt, rendered under "REFERENCE TRACKS (write in counterpoint against these…)" | `generation-context-service.ts:318,363`; `plugin-host-impl.ts:2290`; agent twin `referenceTracks` (`generation-midi-tools.ts:943`) |
| Audition a progression before committing | Web-Audio Preview button | `ChordProgressionBar.tsx` |
| Chord/scale math for validating a harmonization | `notePc`, `chordPitchClasses`, `CHORD_TYPES`, `detectKey(chords)` | `music-theory-constants.ts:80,100,28`; `harmonic-rules-engine.ts:199` |

### 2.4 The one thing that does NOT exist

**notes→chords.** Sweeps for `detectChord / extractChord / chordsFromMidi / notesToChord / inferChord` across app, SDK, and all sibling plugins return nothing. §4 designs it.

---

## 3. Proposed UX

### 3.1 Entry: two cards in the Contract accordion's empty state

The empty-scene contract accordion (which already auto-opens) replaces its single "describe a mood to begin" input with two side-by-side entry cards. **No modal, no committed mode** — typing in one card dims the other; the fork is expressed by which card you submit. This preserves the app's house pattern (there are no up-front mode-pickers anywhere today; flows branch by which surface the user touches first).

```
┌─ CONTRACT ────────────────────────────────────────────────┐
│   How do you want to start this scene?                    │
│                                                           │
│  ┌─ 🎼 VIBE FIRST ──────────┐  ┌─ 🎸 RIFF FIRST ─────────┐ │
│  │ Describe a mood; chords  │  │ Describe a riff; chords │ │
│  │ come first.              │  │ are derived from it.    │ │
│  │                          │  │                         │ │
│  │ [ "slow dark jazz…"    ] │  │ [ "gritty dorian synth  │ │
│  │                          │  │    riff, 16ths…"      ] │ │
│  │      [Generate contract] │  │         [Generate riff] │ │
│  └──────────────────────────┘  └─────────────────────────┘ │
└───────────────────────────────────────────────────────────┘
```

- **Vibe first** is byte-for-byte today's flow (`handleContractPromptSubmit`).
- Scenes that already have a contract, and all existing projects, render exactly as today — the cards exist only in the `!hasContract && no tracks` state.
- The Bars selector (2/4/8/16) stays above the cards and applies to both paths.

### 3.2 Riff draft state — the riff is a real synth track from birth

Submitting the riff card immediately creates a **normal synth track** through the existing synth generation path (`generateSynthTrack`: preset classification, `generateWithLLM`, `postProcessMidi`, `writeMidiClip`, preset shuffle). There is **no scratch track, no hidden buffer, no "move it to the synth panel later"** — the awkward hand-off in the original sketch dissolves because the riff never lives anywhere else.

The Contract accordion flips into a *riff draft* state:

```
┌─ CONTRACT · riff draft ───────────────────────────────────┐
│  🎸 "gritty dorian synth riff, 16ths…"        [Regenerate]│
│                                                           │
│  Riff track: ▸ Synth 1   🎲 new sound   ✎ edit notes      │
│                                                           │
│  When it sounds right:      [✓ Use this riff → derive     │
│                                 chords]                   │
└───────────────────────────────────────────────────────────┘
```

- **Regenerate** re-runs generation onto the *same* track (`writeMidiClip` already has replace semantics — full clear + rewrite). Prompt edits between regenerations are the iteration loop, mirroring how contract shuffle (🎲) works today.
- **🎲 new sound** = the existing preset shuffle. **✎ edit notes** jumps to the synth panel's piano-roll Edit tab.
- The synth panel itself is unlocked for this scene (the `needsContract` gate gets a `riffDraft` carve-out), so power users can iterate there directly; the accordion card is a convenience remote, not a second engine.
- Normal loop playback auditions the riff; nothing special needed.

### 3.3 The silent harmonic context (the user's "single A-minor chord" instinct — adopted)

Riff generation needs *some* tonal anchor or the LLM wanders. Proposal:

- Seed the draft scene's progression with **one chord repeated on every beat** of the dense grid (it run-length-collapses to a single `[0, bars*4)` segment — `collapseChordTiming`, `chord-timing.ts:75` — so prompts render as e.g. `Chord Progression: A min (beat 0-16)`).
- **Tonic selection:** if the riff prompt names a key ("…in E dorian"), take it via `extractFromDescription`; otherwise pick a **random** tonic/mode (reusing the `generateRandomKeyAndChords` idiom, `LoopProject.ts:278`) rather than hard-coding A minor — a fixed default would audibly bias every riff-first scene to the same tonal center.
- The seeded chord is **draft scaffolding only**: it is overwritten at commit and never shown as "the contract" in the draft UI.
- Alternative considered: `skipContextPrefix` + a dedicated riff system prompt with no chords at all. Viable, but the single-chord anchor keeps riffs tonally coherent across regenerations *and* exercises zero new prompt plumbing. Revisit only if riffs come out too static.

### 3.4 Commit: "Use this riff → derive chords"

On commit the app:

1. Reads the riff's **actual current notes** via `readMidiNotes` (live engine state — manual piano-roll edits are honored, not just the last LLM output).
2. Runs the **harmonizer** (§4) → per-beat `{root, quality, position}[]` + key.
3. Writes through the existing paths: `updateChordProgression` (chords + key) → `chord_progressions`; stores the riff prompt as `contract_prompt` and the extracted/derived genre — so **`hasContract` flips true with zero schema change** and every downstream consumer (panels, agent tools, bulk compose) works untouched.
4. Records the riff-source track id in scene-scoped `plugin_data` (for §3.5's lock rule and §3.6's auto-pin). No migration.

The accordion returns to the normal contract view, showing the derived progression with a provenance hint:

```
┌─ CONTRACT ────────────────────────────────────────────────┐
│  E dorian · 124 BPM · 4 bars     derived from riff 🎸     │
│  ┌────┬────┬────┬────┐                                    │
│  │Em  │Em  │A   │A   │   🎲 re-harmonize                  │
│  │G   │G   │D   │Em  │   ▶ preview                        │
│  └────┴────┴────┴────┘                                    │
└───────────────────────────────────────────────────────────┘
```

### 3.5 After commit: the chords stay correctable until the first *dependent* track

- **🎲 re-harmonize** re-runs §4 for a different valid reading of the same riff — reroll-until-happy is already the app's core idiom (key shuffle, chord shuffle, preset shuffle).
- **Per-beat edits stay enabled** — framed as *correcting the analysis*. The riff remains the ground truth; the contract is its description.
- Both close off once the first *dependent* track is generated (see §5's lock reframe), at which point today's normal lock semantics take over.

### 3.6 Later layers write against the riff, not just the derived chords

When any subsequent track generates in a riff-first scene, the riff track is **auto-pinned** via the shipped reference-pinning machinery (`pinTrackDbIds` → budget-exempt, listed first under the "REFERENCE TRACKS (write in counterpoint against these…)" prompt header). Bass, pads, and drums then interlock with the actual riff — contrary/oblique motion, rhythmic complementarity — rather than merely sharing its chord skeleton. No reference-picker UI is needed for this (none exists today; pinning is currently agent-only via `dsl_generate_midi referenceTracks`); auto-pin is the whole UX.

---

## 4. The net-new piece: harmonizing a riff

"Chord extraction" is the wrong frame for a mostly monophonic riff: a single melodic line does not uniquely determine harmony — E–G–B–E over a bar supports Em, C maj7, G6, … This is **harmonization** (one-to-many, taste-dependent), which is exactly the shape of problem the app already solves with LLM-proposes / deterministic-validates.

**Recommended design** (new service, e.g. `src/music-engine/services/riff-harmonization-service.ts`, mirroring `contract-prompt-service.ts`):

1. **LLM proposes.** Prompt = the riff's notes (pitch/beat/duration, bar-bucketed) + bar count + any key hint from the riff prompt. Ask for a per-bar (optionally per-beat, where the riff clearly moves) progression as `Root:quality` strings from the `CHORD_TYPES` vocabulary, plus a key. Runs on the existing `generateWithLLM` plumbing (Gemini).
2. **Deterministic guardrails** (all built on existing primitives):
   - *Grammar:* every chord parses via `parseChordString` and its quality ∈ `CHORD_TYPES` (`music-theory-constants.ts:28`).
   - *Coverage:* per bar, the riff's duration-and-downbeat-weighted pitch classes (`notePc`, `:80`) must be substantially contained in the proposed chord's pitch classes (`chordPitchClasses`, `:100`) ∪ its scale — reject readings that contradict the notes.
   - *Key sanity:* `detectKey(chords)` (`harmonic-rules-engine.ts:199`) must agree with the proposed key (or the proposal is re-keyed).
3. **Fallback tier:** on repeated validation failure, a purely deterministic pass — best-scoring diatonic triad per bar by weighted pitch-class overlap. Always terminates, never blocks commit.
4. **Output:** dense per-beat `{root, quality, position}[]` through the existing grid invariant — indistinguishable downstream from a prompt-generated contract.

The 🎲 re-harmonize button simply re-runs step 1 with a "propose a different valid reading" nudge.

---

## 5. The contract-lock reframe

Today: **lock = any track exists** (`LoopWorkstation.tsx:3340`, `:3835`; `ChordProgressionBar` `locked` prop). Riff-first structurally violates this — the riff track exists before the contract does.

Proposal: **lock = a track generated *against* the contract exists.**

- The riff-source track (recorded at commit, §3.4) was not generated against the contract — it *produced* the contract — so it does not lock it.
- Concretely: `locked = activeSceneTracks.some(t => t.id !== riffSourceTrackId)`.
- Chord-first scenes have no riff-source track, so every track is dependent → **behavior is byte-identical to today**. The reframe is a strict generalization, not a semantics change for existing flows.
- This also gives the post-commit correct/re-harmonize window (§3.5) its principled boundary instead of an ad-hoc flag.

---

## 6. Agent parity

Per the tool-surface discipline (single `ToolRegistry` surface, coverage ledgers), the flow implies two agent twins, registered normally so CLI + chat get them atomically:

| Tool | Mirrors | Notes |
|---|---|---|
| `compose_riff` | The riff card (§3.1–3.3) | Creates the synth track + silent context; returns track id + `nextSteps` → `derive_contract_from_riff` |
| `derive_contract_from_riff` | Commit (§3.4) | Runs §4, writes the contract; `mkRemediation` categories: `no_project_bound`, `track_not_found`, `unsupported_value` (no notes on track) |

Both take the standard gate stack (`requireProjectAsync`, `findTrackBySelector`) so the AST prerequisite graph picks them up. Watch the Errantry friction baselines when promoting them to the default surface.

---

## 7. Alternatives considered

| Alternative | Verdict | Why |
|---|---|---|
| **Hard modal fork** on opening the contract view (original sketch) | Rejected (with user) | Adds a gate before any creative input; the app deliberately has no up-front mode-pickers. The two-card empty state expresses the same fork without commitment. |
| **Riff entry hosted in the synth panel** ("…or start with a riff here" under the needs-a-contract CTA) | Runner-up | Most powerful iteration surface, zero duplicated UI — but splits the scene-start story across two accordions. Keep as fallback if the accordion card feels cramped. |
| **Scratch-track + port** (generate riff somewhere hidden, then copy into the synth panel on commit) | Rejected | Pure ceremony; the port primitive exists (`handlePortTrack`) but there is nothing to gain from a hand-off when the riff can be a real synth track from birth. |
| **No chords at all during draft** (`skipContextPrefix` + riff system prompt) | Deferred | Works today, but the single-chord anchor (§3.3) keeps regenerations tonally coherent with zero new prompt plumbing. |
| **Deterministic-only chord extraction** (no LLM) | Demoted to fallback tier | Monophonic riffs underdetermine harmony; template matching alone produces bland, sometimes wrong readings. It remains the always-terminates fallback (§4.3). |
| **LLM-as-extractor with no validation** | Rejected | House rule: LLM proposes, deterministic code validates (same posture as contract generation and the entity resolver). |

---

## 8. Product framing

S&S is deliberately a **layer/component composer, not a song generator**. Riff-first fits that rule: it is an alternative *entry point* for a scene's harmonic frame — one layer (the riff) seeds the contract instead of the contract seeding the layers. Nothing here generates an arrangement, and the existing "Compose" bulk flow remains contract-gated and unchanged.

---

## 9. Phased plan (each phase independently shippable)

**Phase 1 — the happy path.**
Two-card empty state; riff draft state (prompt + regenerate on one synth track); silent single-chord context; harmonization service (LLM + guardrails + deterministic fallback); commit path (`readMidiNotes` → harmonize → `updateChordProgression` + `contract_prompt` + riff-source id in `plugin_data`); minimal lock carve-out (§5). Kill switch: `SAS_RIFF_FIRST=0` (house pattern, cf. `SAS_PER_BEAT_CHORDS`).

**Phase 2 — refinement + parity.**
🎲 re-harmonize; post-commit per-beat correction window; "derived from riff 🎸" provenance hint; auto-pin the riff for subsequent layers (§3.6); agent twins (§6) + Errantry baseline diff.

**Phase 3 — generalization.**
Bass panel as an alternate riff host (funk/metal are bass-riff genres; backend identical, UI wiring only); "re-derive" affordance after piano-roll edits to the riff; smarter per-beat (vs per-bar) harmonization where the riff clearly implies movement.

---

## 10. Risks & open questions

**Risks**
- *Harmonization quality on chromatic/atonal riffs.* Guardrails reject contradictions but can't make an acid line diatonic; the fallback tier may produce a dull reading. Mitigation: 🎲 re-harmonize + per-beat correction keep the user in control.
- *Tonic bias.* If the silent-context tonic is fixed, every riff-first scene gravitates to it — hence random/prompt-derived tonic (§3.3).
- *Lock carve-out regressions.* The `locked` computation is load-bearing; the reframe needs tests asserting chord-first scenes behave byte-identically (no riff-source id ⇒ current behavior).
- *Regenerate destroys manual edits.* `writeMidiClip` is clear-and-rewrite; the draft UI should warn (or snapshot via the existing sound-history pattern) when regenerating over a piano-roll-edited riff.
- *`hasContract` consumers.* Storing the riff prompt as `contract_prompt` flips the flag exactly once at commit — audit the handful of `hasContract` call sites (`LoopWorkstation.tsx:614` et al.) for draft-state assumptions.

**Open questions**
- Genre when the riff prompt doesn't state one — extract what's extractable, else leave null (genre is display + prompt seasoning, not load-bearing)?
- Deleting the riff track after commit — proposal: contract stays (it's just data); the scene silently becomes a normal chord-first scene; auto-pin no-ops.
- Should commit also offer "riff implies a different bar count" (e.g. an obviously 2-bar cell in a 4-bar scene), or is Bars strictly user-owned? (Leaning: user-owned; the Bars selector already exists in the empty state.)
