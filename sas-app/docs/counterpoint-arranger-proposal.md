# Counterpoint & Ensemble Arranging — Research + Proposal

> **STATUS: PHASES 0+1 IMPLEMENTED** (2026-07-10, same day as the research).
> Shipped: the §2.9 hygiene fixes (Path B de-blinded via a shared
> `generation-context-service`, chat skill handlers sighted, `postProcessMidi`
> scene-key fix, synth/drum counterpoint prompt lines, `name` on concurrent
> tracks), and reference pinning (`pinTrackDbIds` on `getGenerationContext`,
> `listSceneTracks()`, REFERENCE prompt blocks in both the SDK formatter and
> the Path B renderer `midi-prompt-context.ts`, and `referenceTracks`
> selectors on `dsl_generate_midi`). SDK 2.42.0.
>
> **PHASES 2+3 IMPLEMENTED** (same day): `sas-plugin-sdk/src/ensemble-core/`
> (voice-spec tables for 2-6 voices, hard per-voice enforcement, soft
> cross-voice analysis with style-gated violations, the `submit_ensemble`
> schema, the joint-composition prompt) and the **`sas-ensemble-plugin`**
> sibling repo — a panel-core voice-group plugin on the bass lifecycle whose
> brain is ONE schema-forced `generateWithLLMTools` call composing all voices
> together, mechanically validated with one guided retry. Registered as the
> 9th builtin (sortOrder 4, after Bass). Remaining: live in-app verification,
> the chat skill twin (Phase 4), vocals/brass style packs. File/line
> references are point-in-time and will drift.
>
> Driving question: *"I want N harmonic tracks (e.g. 5) that deeply consider
> counterpoint — the highest track is the highest-pitched and most complex
> line, complexity decreasing with register, down to an 808/sub playing only
> root notes. Can we achieve this today? Should it be a dedicated plugin? Or
> is the more powerful move letting the user reference specific tracks in the
> generation prompt context ('three cello lines against the synth lead')?"*

## TL;DR verdict

**Today: harmonically compatible layers, yes; deliberate counterpoint, no.**
The pieces are surprisingly close, but nothing coordinates voices:

1. **The sibling-context mechanism already exists and is good.** Every panel
   generate (synth/drum/instrument/bass) sends the LLM the *full notes* of up
   to 1000 notes of concurrently saved tracks, chord-bucketed, via
   `getGenerationContext()` + `formatConcurrentTracks()`. The raw material for
   counterpoint is already on the wire.
2. **But almost nothing tells the model what to do with it.** Only the
   instrument panel's system prompt has real "complement the mix" language;
   synth and drum say nothing. The words *counterpoint*, *contrary motion*,
   *register separation* appear in **zero** prompts platform-wide.
3. **The app-tool generation path (Path B) is blind.** Every caller of
   `generateMidi` — the layer-scoped tools `add_instrument` and
   `dsl_generate_midi`, and also `compose_scene` — generates with **no
   sibling notes and not even the chord progression**: the
   `generationContext` parameter that would carry both is never populated by
   any caller. The chat-agent skill handlers are equally blind. The
   counterpoint instructions that *do* exist in code
   (`formatGenerationContext`'s "complement and harmonize / avoid clashing")
   sit on this dead path and never execute.
4. **The user cannot steer references.** Concurrent context is
   budget-selected automatically (whole-track drops past 1000 notes), carries
   no track names, and offers no way to say "counterpoint against *these two*
   of my ten synths."
5. **A dedicated arranger plugin is very buildable.** Panel-core makes a new
   panel bass-plugin-sized (~250 lines + modules). The bass plugin already
   solved the entire multi-track group lifecycle (voice metas, reconcile,
   rollback, per-voice presets). The `strings` role, `Strings-hi/low` Surge
   preset categories, and register-driven preset selection are wired
   end-to-end. What does not exist anywhere: multi-voice *joint* generation,
   per-voice register windows (the only per-role range map in the repo is dead
   code), and any counterpoint/voice-leading validation.

**Recommendation (detail in §5):** do both of the user's ideas, in order —
(0) fix the blind paths, (1) add *reference-track pinning* as a platform
primitive, (2) build a shared *ensemble-core* (voice specs + validator), then
(3) a **String/Ensemble Arranger plugin** whose brain is one schema-forced LLM
call that composes all voices *together*, mechanically validated afterward.
Vocals later becomes a style pack on the same core.

---

## 1. The target, made concrete

**Product framing (load-bearing for everything below):** S&S is deliberately
a *layer/component* composer, not a song generator. "Write me a whole scene
in one shot" (`compose_scene`-style) is **not a supported product
direction** — findings about it are recorded for completeness, but every
proposal here targets layer-scoped surfaces: the panels, the per-track agent
tools, and the arranger. The arranger fits the philosophy because an ensemble
is a *component* — one coordinated multi-voice layer group — not a song.

The 5-voice example, restated as the spec an arranger must satisfy:

| Voice | Musical function | Register | Complexity |
|---|---|---|---|
| 1 (top) | Florid lead line | Highest | Most complex — fastest rhythm, most non-chord tones |
| 2 | Countermelody | High-mid | Slightly less |
| 3 | Inner voice | Mid | Slightly less again |
| 4 | "String bass" line | Low-mid | Standard bass complexity — quarters/halves, mostly chord tones |
| 5 | 808 / sub | Lowest | Sparse, **root notes only** |

Three product shapes were asked about:

- **A. Achievable today with prompting?** (§3)
- **B. Reference-track selection in prompt context** — "three cello lines that
  work against tracks X and Y" (§4, Option B)
- **C. A dedicated arranger plugin** — like `sas-bass-plugin` but for string
  (and later vocal) ensembles, with algorithmic guarantees that the voices
  talk to each other, and *not* locked to baroque style (§4, Option C)

---

## 2. What exists today (research findings)

### 2.1 Two generation stacks — who sees siblings, who is blind

There are two independent LLM MIDI paths with different prompts, note schemas,
and context wiring:

| | Path A — plugin panels | Path B — app tools / chat agent |
|---|---|---|
| Entry | `host.generateWithLLM({system, user})` | `LLMService.generateMIDI(request)` |
| System prompt | Plugin-authored | Built in `llm-service.ts` (role-based) |
| Note schema | `{pitch, startBeat, durationBeats, velocity}` | `{start_qn, dur_qn, pitch, vel, chan}` + `meta` |
| Sibling notes | **YES** — `getGenerationContext` + `formatConcurrentTracks` | **Dead** — `params.generationContext` never populated |
| Counterpoint text | Instrument (real), bass (weak) | Present but on the dead path |

Per-surface status:

| Surface | Sees sibling notes? | Notes |
|---|---|---|
| Synth panel (main generate) | ✅ | `sas-synth-plugin/SynthGeneratorPanel.tsx:91-113` — but system prompt has **no** counterpoint guidance |
| Instrument panel (main generate) | ✅ | Only surface with real complement language (`instrument-system-prompt.ts:53-56`) |
| Drum panel (main generate) | ✅ | No interlock guidance in `drum-system-prompt.ts` |
| Bass panel | ✅ | Filters its *own* voice group out of context (`bass-generation.ts:79-81`) — an important precedent |
| Panel secondary handlers (variations, extend, inpaint) | ❌ | `getMusicalContext` prefix only |
| Chat-agent skill handlers (`plugin-skill-handlers.ts:264, 542`) | ❌ | Bare `User request: "..."` + musical-context prefix |
| `compose_scene` / `add_instrument` / `dsl_generate_midi` | ❌ | See §2.9 — blind to siblings **and** to chords |

### 2.2 The concurrent-track context — mechanics and limits

`getGenerationContext(excludeTrackId?)`
(`src/main/services/plugin-host-impl.ts:2310-2431`) reads **every**
note-bearing track in the active scene from the DB — deliberately **not**
ownership-gated, no `plugin_id` filter — and returns per track:

- `trackId`, `role`, `prompt` (the track's original user prompt),
  `originalNoteCount`
- `notesByChord` — **full notes** `{pitch, startBeat, durationBeats,
  velocity}` bucketed per contract chord segment
- `presetCategory` — **hardcoded `null`** (never populated)
- **NOT included:** track name, plugin id

Budget (`generation-context-priority.ts`): 1000 notes total
(`GEN_CTX_MAX_TOTAL_NOTES`), admitting **whole tracks only** — anchor-first
(bass leads pitched, kick leads drums), interleaved 2 pitched : 1 drum;
overflow drops whole lower-priority tracks. The SDK's
`formatConcurrentTracks()` renders this as a prose block of
`role=… prompt="…"` + chord-bucketed note JSON.

Implications for counterpoint:

- The model distinguishes siblings only by `role` + free-text `prompt`. A
  scene with ten `lead` synths is indistinguishable mush; "the second cello"
  is unnameable.
- Which siblings survive the budget is automatic; the *reference the user
  cares about* can be silently dropped in a busy scene.
- Context reads **saved** MIDI only. Live/unsaved sibling state is invisible
  (the live `readMidiNotes` is ownership-gated; the DB-backed
  `readImportableTrackMidi(dbId)` is not — useful later).

### 2.3 What prompts actually instruct today

The complete inventory of "write against other parts" language:

- **Instrument** (`sas-instrument-plugin/src/instrument-system-prompt.ts:53-56`):
  *"If 'Concurrent tracks in scene' are listed, compose to COMPLEMENT them:
  lock to the bassline's root motion, avoid clashing with notes already
  sounding, and leave rhythmic space rather than doubling another part."*
- **Bass** (`sas-bass-plugin/src/bass-system-prompt.ts:33`): *"If drum tracks
  are listed in the context, lock to the kick and stay out of the snare's
  way."* Plus chord-tone anchoring and register contrast.
- **Path B, dead** (`generation-midi-tools.ts:522-527` and its duplicate in
  `llm-service.ts:263-268`): "Complement and harmonize with the concurrent
  tracks / avoid clashing with existing melodies" — only emitted when
  `concurrentTracks.length > 0`, which never happens (§2.9).
- **Synth, drum:** nothing.

Grep across all repos for *counterpoint / voice leading / contrary motion /
register separation / call and response* in prompts: **zero hits** (the only
"voice-leading" prompt line is Path B's KEYS role, `llm-service.ts:343`).

### 2.4 The bass plugin — the precedent, and where it stops

`sas-bass-plugin` is the closest existing thing to an arranger and the
reference implementation of a *group-shaped* panel on panel-core (253-line
panel + focused modules). What transfers wholesale:

- **Group lifecycle (solved problem, copy the shape):** per-member scene-data
  metas `track:<dbId>:bassVoice` `{groupId=anchorDbId, voiceIndex, partition,
  label}`; anchor (voice 0) carries the group prompt; positional
  `planReconcile` on regenerate (reused voices **keep user presets
  unconditionally**, extras created, surplus removed); clips written before
  presets; metas written last; LIFO rollback of created tracks on failure
  (`bass-generation.ts:146-217`, `bass-voice-meta.ts:83-98`).
- **Per-voice presets for free:** `host.shufflePreset` reads the clip's real
  pitches + the track role and picks a register-suffixed Surge category
  (`buildPresetCategory(role, pitches)` → `Basses-hi/low`) — the same
  mechanism already works for `Strings-hi/low` (§2.6).
- **Deep-copy voices, group mute/solo/delete, verbatim group fades into
  transitions** (`copy-voice.ts`, `bass-transition.ts`).

Where the bass *brain* cannot stretch to counterpoint — its three load-bearing
assumptions are each the opposite of what an ensemble needs:

1. **THE ONE-LINE RULE** (`bass-system-prompt.ts:24-25`) forbids overlap, and
   `enforceMonophony` sweeps it globally. Counterpoint is several
   *simultaneous, deliberately overlapping* lines — you cannot slice one
   non-overlapping line into N coordinated voices.
2. **Voices are consequences, not intentions.** `splitBassLine` *classifies
   existing notes* (register gaps, metric classes); it can never *invent* an
   inner voice. In the arranger, "5 voices, complexity decreasing with
   register" is a compositional **intent** the generator must act on
   per-voice.
3. **No coordinated-content precedent exists anywhere.** Every multi-track
   pattern in the platform is split-from-one (bass voices), copy-identical
   (transition crossfade pairs share ONE clip), or independent batch (synth
   bulk-compose). Jointly-composed independent lines would be a first.

What *should* carry over unchanged is the platform philosophy the bass plugin
encodes: **sound selection and enforcement are mechanical; the LLM only writes
notes.** The arranger keeps that split — it just moves voice count/hierarchy
from "mechanical consequence" to "user intent," and adds a mechanical
*validator* where bass has a mechanical *splitter*.

### 2.5 Panel-core — the cost of a new panel

Only synth (266 lines) and bass (253 lines) ride
`useGeneratorPanelCore` today; the core owns load/reconcile, prompt
persistence, mixer/FX, drawer + piano-roll, shuffle cycling, transition
machinery, and the render skeleton. A new panel implements the
`GeneratorPanelAdapter` (identity, features, `buildSystemPrompt`,
`parseNotesResponse`, sound adapter, `generation.generate`, optional
`groupExtensions` + `transitionGroup`) — the generic group seam
(`parseTrackGroups`/`resolveTrackGroups`, since SDK 2.35.0) was explicitly
designed for "voice 1..N of ensemble X" families. **An ensemble arranger is a
bass-sized codebase, not a monolith.**

### 2.6 Roles and sounds: strings/vocals are already wired end-to-end

- `InstrumentType` already includes `strings` ("orchestral strings, violin,
  cello, string sections"), `brass`, `winds`, `vocals` (choirs fold into
  `vocals`), `808s`, `pads` (`instrument-classification.ts:54-83`). **No new
  roles needed** for the 5-voice example (violin/viola/cello are all
  `strings`; voice 5 is `808s` or `bass`).
- Surge XT ships register-split preset categories mapped in
  `PRESET_CATEGORY_TO_INSTRUMENT`: `Strings-hi/low`, `Pads-hi/low`,
  `Vocals-hi/low` (`instrument-classification.ts:446-463`).
- `note-range-analyzer.ts` (`ROLE_CUTOFFS`, `buildPresetCategory`) already
  converts a voice's actual register into the right `-hi`/`-low` category — a
  track stamped `role='strings'` with high notes auto-shuffles into
  `Strings-hi`. **Zero preset infrastructure needed.**

### 2.7 Theory primitives: available vs missing

**Reusable now** (live, pure, mostly `src/music-engine/`):

- Pitch-class core: `CHORD_TYPES` (symbol → intervals), `SCALE_TYPES`
  (major + 7 modes + 3 minors), `buildScale`, `chordPitchClasses`,
  `diatonicChords`, `chordFitsScale` (`music-theory-constants.ts`).
- Per-bar harmonic ground truth: chords stored one-per-beat
  (`chords.length === bars*4`); `chords[bar*4]` → `{root, quality}` →
  chord-tone / scale-tone pitch-class sets. `QUALITY_ALIASES`
  (`contract-midi-consistency.ts:99-140`) normalizes LLM/DB spellings.
- A ready-made conformance scorer: `checkContractMidiConsistency`
  (`contract-midi-consistency.ts:167-240`) computes per-bar chord-tone
  fractions — the natural seed of a counterpoint validator.
- Mechanical enforcement templates: bass `foldToRegister` (octave-fold,
  pitch-class preserving) + `enforceMonophony` + `clampToClip`
  (`sas-bass-plugin/src/validate-bass-line.ts`); `MidiProcessor`
  overlap-removal / register clamp / scale snap.
- Root-motion voice-leading heuristics: `harmonic-rules-engine.ts:266-295`
  (parallel 5th/8ve between chord ROOTS, leap limits) — a seed, not per-voice.
- No-LLM progression grammar: `offline-progression-engine.ts` (T/S/D Markov,
  in production).

**Missing (must be built):**

- **Per-voice register windows.** The only per-role `[low, high]` map
  (`MusicTheory.getSuggestedRegister`, `src/services/midi/theory/music-theory.ts:187-203`)
  is **dead code** — no live callers. `ROLE_CUTOFFS` is a single hi/low split
  for preset picking, not a playable window.
- **Scale-degree utilities**: no pitch→degree, no degree→pitch-in-register, no
  chord-tone vs passing-tone classification.
- **Inversions / open voicings**: `chordSymbolToMidi` is root-position only.
- **Any actual counterpoint machinery**: no per-voice line model, no
  contrary/oblique/parallel motion analysis between real voices, no
  voice-crossing/spacing constraints, no strong-beat-consonance rules, no
  per-voice density/complexity model (the contract has no energy/density
  field).

### 2.8 SDK/host gaps for an arranger (capability audit)

| Need | Status |
|---|---|
| Read sibling MIDI cross-plugin | ✅ `getGenerationContext` (all scene tracks, ungated); `readImportableTrackMidi(dbId)` (any single track, ungated) |
| Structured contract (key/mode/BPM/bars + per-chord timing) | ✅ `getMusicalContext` → `PluginChordTiming{symbol, startQn, endQn}` (quality is a string — parse with existing tables) |
| Create/write/role/preset/automation per voice | ✅ `createTrack`, `writeMidiClip`, `setTrackRole`, `shufflePreset`, `setTrackVolumeAutomation`, `copyTrackFxFrom` (2.41.0) |
| Voice grouping | ✅ scene-data convention (`group-meta.ts`, `fade-meta.ts` with `memberIndex`/`memberLabel`) — no host-level groups needed |
| Schema-constrained LLM output | ⚠️ `generateWithLLM.responseFormat/maxTokens` are **dead fields** (impl forwards only `{system, user}`, `host-services.ts:184-187`). The reliable path is **`generateWithLLMTools`** — Gemini function-calling with JSON-Schema `parameters` + `mode:'ANY'` forced call. Gemini-only (fine: Gemini is the only provider) |
| Enumerate ALL scene tracks with names | ❌ nothing unfiltered exists (`getPluginTracks` = own only; `listSceneFamilyTracks` = family-gated; `getGenerationContext` = nameless) |
| User-directed reference selection | ❌ no picker affordance, no way to pin tracks past the 1000-note budget |
| Track ceiling | ⚠️ hard 16 tracks/plugin/scene (`plugin-registry.ts:74`), not manifest-overridable — fine for 5 voices, matters for divisi sections |
| Atomic multi-track write | ❌ loop of independent calls; bass's LIFO-rollback pattern is the mitigation |

(Housekeeping note: `PLUGIN_SDK_VERSION` reads 2.40.0 and `package.json`
2.35.4 while `@since 2.41.0` features are shipped — version constants lag.)

### 2.9 Bugs found during research (worth fixing regardless of direction)

Verified against the live tree 2026-07-10:

1. **Path B generates blind — even to chords.** `generateMidiImpl` reads
   `params.generationContext || undefined`
   (`generation-midi-tools.ts:945-946`), and no caller in `src/main` ever
   constructs a `GenerationContext`. So every Path B generate sees **neither
   sibling notes nor the chord progression**, while the tool description
   claims "chords are injected automatically" — and the counterpoint
   instructions in `formatGenerationContext` never fire. The callers that
   matter are the layer-scoped tools `add_instrument`
   (`generation-midi-tools.ts:1420-1430`) and `dsl_generate_midi`;
   `compose_scene` (`compose-scene.ts:330-343`) has the same blindness but is
   not a supported product direction — it inherits any chokepoint fix for
   free, and is otherwise out of scope.
2. **`postProcessMidi` hardcodes C major.** The host mixin builds its
   internal spec with `key: 'C', mode: 'major', bars: 4, role: 'lead'`
   (`plugin-host-mixins/midi.ts:314-323`), so any panel requesting
   `enforceScale` snaps to C major regardless of the scene key. (Panels
   currently only ask for quantize/overlap-removal, which is why nobody
   noticed.)
3. **Chat-agent generate handlers are still sibling-blind**
   (`plugin-skill-handlers.ts:264, 542`) — the known gap from the June audit,
   unchanged.
4. **`LLMGenerationRequest.responseFormat`/`maxTokens` are dead fields**
   (declared in the SDK types, silently dropped by the host).

---

## 3. Can the 5-voice hierarchy be achieved today, with zero code?

**Partially, one voice at a time, with discipline — and it will not reliably
be counterpoint.** The best available recipe:

1. Work bottom-up in the panels (context is saved-tracks-only, so order
   matters): bass panel first ("sparse sub, root notes only"), then
   instrument/synth generates per voice, each prompt encoding its register and
   complexity by hand ("cello register, quarter notes, mostly chord tones",
   …, "high florid line, sixteenth notes").
2. Each generate *will* see the previously saved voices' full notes
   (chord-bucketed) — on the instrument panel it will even be told to
   complement them.

Honest limits:

- No register windows are enforced — the LLM may ignore "cello register."
- The synth prompt gives no complement guidance at all; results interlock by
  luck.
- Nothing prevents rhythmic unison mush (every voice attacking the same
  beats), parallel octaves, or voice crossing — the failure modes that make
  "generated from the same chords concurrently" sound like pad soup instead
  of counterpoint.
- The chat agent and the per-track app tools cannot do even this much (blind
  paths).
- You cannot tell any surface *which* existing tracks are the reference.

So the direct answer to *"does the LLM not have a solid understanding of which
tracks to do counterpoint against?"* is: **the model is handed the notes but
no names, no priorities, and (outside the instrument panel) no instructions —
and the user has no way to point.** The understanding gap is plumbing and
prompting, not model capability.

---

## 4. Options

### Option A — Make every surface sighted + counterpoint-literate (prompt/context hardening)

Smallest change, benefits *all* generation immediately, no new product
surface:

1. **Thread real context through the Path B chokepoint**: build the
   `GenerationContext` (chords from the scene contract + saved siblings)
   inside `generateMidiImpl` itself when the caller passes none — one fix at
   the chokepoint rather than per caller, serving the layer-scoped tools
   `add_instrument` and `dsl_generate_midi`. This single-handedly activates
   the dead counterpoint instructions on Path B. (`compose_scene` inherits
   the fix incidentally; it is not the motivation.)
2. **Mirror the panel wiring in the chat skill handlers**
   (`plugin-skill-handlers.ts`) — the known remaining gap from the June
   audit.
3. **Add counterpoint guidance to the synth (and drum interlock to the drum)
   system prompts**, modeled on the instrument prompt's complement clause.
4. **Add `name` to `PluginConcurrentTrackInfo`** (display context only —
   never an identifier, per the Track Identity rule) so prompts can say
   "against 'Cello II'" meaningfully.

Effort: small (each item is hours, not days). Ceiling: better-behaved layers,
still no deliberate multi-voice architecture and no user steering.

### Option B — Reference-track pinning ("counterpoint against THESE")

The user's "more powerful approach," and it composes with everything else:

- **Host:** extend `getGenerationContext(excludeTrackId?, opts?)` with
  `opts.pinTrackDbIds: string[]` — pinned tracks are **always included whole**
  (exempt from the 1000-note budget selection); remaining budget fills as
  today. Additive, backward-compatible.
- **New enumeration accessor:** `listSceneTracks()` → `{dbId, name, role,
  prompt}` for the active scene, unfiltered by family (the missing accessor;
  must be classified in `plugin-host-coverage-ledger.ts`).
- **Prompt shape:** render pinned tracks in a distinct block — `REFERENCE
  TRACKS — write in counterpoint against these:` — separate from the ambient
  "concurrent tracks" block, so reference ≠ background.
- **Agent surface:** "add three cello lines against the synth lead" — the
  selector resolves via the existing `EntityResolver` (`findTrackBySelector`,
  ambiguous → clarification envelope, exactly like FX selectors today), then
  passes pinned dbIds into generation. This is what makes "10 synths, which
  ones?" tractable: the user names them, the resolver disambiguates.
- **Panel UI:** a small "reference tracks" picker on generate (multi-select of
  scene tracks). Can trail the agent surface.

Effort: small-medium. This primitive also becomes the arranger's per-voice
re-roll mechanism (regenerate voice 2 with voices 1/3/4/5 pinned), so it is
not a detour — it is a foundation.

### Option C — The Ensemble Arranger plugin (string arranger, style-agnostic)

A new sibling repo (`sas-strings-plugin` or better `sas-ensemble-plugin`)
riding panel-core, copying the bass plugin's group lifecycle wholesale, with a
new brain. **This is where "voices deeply consider each other" actually gets
guaranteed rather than hoped for.**

**Product shape.** One prompt + voice-count control (2–6, default 4–5) + style
selector on a group header; generates N tracks as one voice-group (anchor
carries the prompt; voice rows labeled "Voice 1 — high florid" etc., no
per-voice generate button except re-roll). Roles stamped per voice
(`strings`/`lead`/`808s`…) so `shufflePreset` auto-picks `Strings-hi/low` by
actual register — sound selection stays mechanical, honoring the platform
rule.

**Generation strategy — compose voices JOINTLY, one LLM call.** Two candidate
strategies were considered:

| | (a) One call, all voices | (b) Sequential, voice-by-voice with accumulated context |
|---|---|---|
| Coordination | True joint planning — imitation, staggered entrances, motion planned across voices | Later voices react to earlier; earlier can never react to later |
| Machinery | Needs schema-forced output + custom parser/validator | Reuses all existing single-track helpers today |
| Tokens (daily quota binds: 100K/150K) | Context sent once | Context re-sent N times, growing each pass |
| Failure mode | One malformed response loses the batch (retry once) | Partial ensembles on mid-sequence failure |

**Recommend (a)**, with (b) as the degraded fallback and as the per-voice
re-roll path (via Option B pinning). The mechanism exists today:
`generateWithLLMTools` with a single `submit_ensemble` tool, JSON-Schema
parameters, and `functionCallingConfig.mode: 'ANY'` — schema-constrained
multi-voice output without touching the dead `responseFormat` field. Schema
sketch in Appendix A.

**Voice spec — the register + complexity hierarchy, as data.** A tunable
constants table (the platform's first live per-voice register map;
illustrative defaults):

| Voice | Role | Window (MIDI) | Rhythm palette | Density cap | Harmonic discipline |
|---|---|---|---|---|---|
| 1 | `lead`/`strings` | 72–96 | 8ths–16ths, melisma | ≤8 notes/bar | Freest; non-chord tones as passing/neighbor on weak beats |
| 2 | `strings` | 65–86 | 8ths–quarters | ≤6 | Mostly chord tones; may imitate voice 1 motifs |
| 3 | `strings`/`keys` | 55–76 | quarters–halves | ≤4 | Chord tones, stepwise inner-voice motion |
| 4 | `strings` (cello) | 43–64 | quarters–halves | ≤3 | Root/fifth emphasis, brief walking figures |
| 5 | `808s`/`bass` | 24–43 | halves–wholes | ≤2 | **Root pitch class only** (the cantus-firmus anchor) |

**The validator (the algorithmic "voices talk to each other" guarantee).**
Split rules into *hard* (mechanically repaired, always on) and *soft*
(scored + reported; one guided retry with the violation report appended;
style-gated):

- Hard: per-voice monophony (each voice is one line — generalize
  `enforceMonophony` per voice, overlap **across** voices untouched); octave
  fold into the voice's window (generalize `foldToRegister`); in-key snap
  built from the contract key via `buildScale` (NOT `postProcessMidi`'s
  C-major path, §2.9); density-cap thinning (drop weak-beat/shortest notes
  first); voice-5 root-pitch-class enforcement per bar (`chords[bar*4]`);
  clip-bounds clamp.
- Soft (style-dependent): parallel 5ths/8ves between voice pairs; voice
  crossing / adjacent-voice spacing > an octave; strong-beat dissonance
  against the bar chord (extend `checkContractMidiConsistency`); **onset
  independence** — fraction of a voice's onsets not shared with its neighbor
  (the anti-"pad soup" metric); motion mix (contrary/oblique/similar/parallel
  percentages between adjacent voices).

Soft-rule scoring doubles as test oracle: fixtures with known-good/known-bad
ensembles pin the analyzer, no LLM needed.

**Styles (explicitly not just baroque).** A style = a soft-rule mask + voice
spec adjustments + a prompt paragraph: `counterpoint` (imitative, contrary
motion favored, parallels penalized), `chorale` (homorhythmic, voice-leading
smoothness), `interlock` (minimal/ostinato phasing — parallels fine, onset
independence weighted high), `call-response`, `pads` (sustained, spacing
rules only). Vocals later = the same core with `vocals` roles,
`Vocals-hi/low` presets, tighter windows, breath-length rests.

**Where the core lives.** The theory/validator core should be shared, not
buried in one plugin repo: `sas-plugin-sdk/src/ensemble-core/` (mirroring the
`panel-core` extraction precedent and the standing "extend the SDK, not a back
door" rule). Theory tables it needs from `music-engine` get copied and pinned
byte-identical with a parity test, exactly like
`src/shared/transition/__tests__/sdk-parity.test.ts` does for transition
logic. Bass can later adopt shared pieces (`foldToRegister` etc.) from it.

**Reuse checklist (all verbatim from bass):** group metas + anchor prompt +
`planReconcile` positional pairing (re-rolls keep user presets) + LIFO
rollback + clips-before-presets ordering + deep-copy voice + group
mute/solo/delete + fade-only `transitionGroup`.

Effort: medium-large — but the genuinely new code is the brain (prompt +
schema + validator ≈ the size of bass's `split-bass-line.ts` +
`validate-bass-line.ts`) and the ensemble-core module; the container is
solved.

### Option D — Agent parity for the arranger

Coverage-ledger discipline applies: the arranger's chat twin is a skill
handler (`getSkills`, like drum/instrument generate) so "give me a 4-voice
string arrangement over this scene" works from chat — Phase 4, after the
panel proves the brain. Any new host methods (`listSceneTracks`, pinning)
must be classified in the host coverage ledger when added.

---

## 5. Recommended phasing

| Phase | What | Size | Depends on |
|---|---|---|---|
| **0 — Hygiene** | Fix §2.9: thread context+chords through the `generateMidiImpl` chokepoint (serves `add_instrument`/`dsl_generate_midi`); sight the chat skill handlers; fix `postProcessMidi` key/mode/bars; add counterpoint lines to synth/drum prompts; add `name` to concurrent-track info | S | — |
| **1 — Reference pinning** | `pinTrackDbIds` on `getGenerationContext`; `listSceneTracks()`; distinct REFERENCE block in prompts; agent selector via `EntityResolver` ("three cellos against the synth lead") | S–M | 0 |
| **2 — ensemble-core (SDK)** | Voice-spec tables (first live per-role register windows), per-voice fold/monophony/density enforcement, chord/scale conformance, motion + onset-independence analyzers, violation report; pure + jest fixtures; parity-pin any copied theory tables | M | — (parallel to 1) |
| **3 — Ensemble Arranger plugin** | New sibling repo on panel-core; `submit_ensemble` forced-function generation; validator + one guided retry; bass-style group lifecycle; styles: counterpoint / chorale / interlock; per-voice re-roll via pinning | M–L | 1, 2 |
| **4 — Parity + vocals** | Chat skill handler for ensemble generate; `vocals` style pack; consider divisi (track-ceiling revisit) | M | 3 |

Phase 0 is worth doing even if nothing else proceeds — it activates existing
dead counterpoint code and fixes real bugs. Phases 0+1 alone make the user's
"three cello lines that work together, iteratively, against tracks I name"
workflow real on both panel and chat surfaces. Phase 3 is what makes the
5-voice hierarchy a one-button, algorithmically-guaranteed outcome.

---

## 6. Open questions

1. **Voice count UX** — explicit N (recommended: user intent, honoring the
   bass lesson in reverse) vs LLM-chosen within a cap?
2. **Default style strictness** — ship `counterpoint` defaults modern-lenient
   (parallels scored, not repaired) or strict? Proposal: lenient default,
   strictness as a per-style dial.
3. **Retry budget** — one guided retry on soft-rule failure costs real quota
   (100K/150K daily). Acceptable default? (Hard rules never retry — they
   repair.)
4. **Instrument source v1** — Surge `Strings-hi/low` only, or also
   instrument-plugin sampler libraries? (Surge-only keeps v1 mechanical and
   small.)
5. **Plugin name/scope** — `sas-ensemble-plugin` (styles include strings,
   vocals, brass) vs `sas-strings-plugin` first?

---

## Appendix A — `submit_ensemble` schema + prompt sketch

Forced function call via `generateWithLLMTools` (`mode:'ANY'`,
`allowedFunctionNames:['submit_ensemble']`):

```jsonc
{
  "name": "submit_ensemble",
  "parameters": {
    "type": "object",
    "properties": {
      "voices": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "voiceIndex": { "type": "integer" },   // 0 = top voice
            "label":      { "type": "string" },    // "high florid line"
            "notes": {
              "type": "array",
              "items": {
                "type": "object",
                "properties": {
                  "pitch":         { "type": "integer" }, // MIDI 0-127
                  "startBeat":     { "type": "number" },  // quarter-note beats
                  "durationBeats": { "type": "number" },
                  "velocity":      { "type": "integer" }
                },
                "required": ["pitch", "startBeat", "durationBeats", "velocity"]
              }
            }
          },
          "required": ["voiceIndex", "notes"]
        }
      }
    },
    "required": ["voices"]
  }
}
```

System-prompt skeleton (mirrors the bass prompt's rule style):

```
THE ENSEMBLE RULES (most important):
1. You are writing ONE piece for {N} voices, composed TOGETHER — not {N}
   independent parts. Voices must relate: imitate motifs, answer phrases,
   move in contrary or oblique motion against neighbors, stagger entrances.
2. Each voice is a SINGLE monophonic line (no chords within a voice).
   Voices MAY and SHOULD overlap each other in time.
3. Per-voice contract (register, rhythm palette, density cap, harmonic
   discipline): {voice spec table injected per style}
4. Voice {N-1} (lowest) plays ONLY the root pitch class of each bar's chord.
5. Follow the per-bar chords exactly: {collapsed chord timing}. Non-chord
   tones only as passing/neighbor tones on weak beats, resolving by step.
6. Not every voice plays always — rests are structural. Avoid all voices
   attacking the same beat except at phrase boundaries.
{style paragraph} {REFERENCE TRACKS block, if pinned} {concurrent tracks block}
```

## Appendix B — key files index

| Area | Files |
|---|---|
| Context prefix + LLM entry | `src/main/services/plugin-host-mixins/host-services.ts` (`generateWithLLM` :132, `generateWithLLMTools` :210) |
| Concurrent context + budget | `src/main/services/plugin-host-impl.ts` (`getGenerationContext` :2310, `getMusicalContext` :2433), `src/main/services/generation-context-priority.ts`, `sas-plugin-sdk/src/utils/format-concurrent-tracks.ts` |
| Blind Path B | `src/main/workflows/compose-scene.ts:330`, `src/main/tools/generation-midi-tools.ts:945`, `src/main/services/llm-service.ts` (`generateMIDI`), `src/main/services/plugin-skill-handlers.ts:264,542` |
| Bass precedent | `sas-bass-plugin/src/` (`bass-system-prompt.ts`, `bass-generation.ts`, `split-bass-line.ts`, `validate-bass-line.ts`, `bass-voice-meta.ts`, `copy-voice.ts`, `bass-transition.ts`) |
| Panel-core + groups | `sas-plugin-sdk/src/panel-core/` (`adapter.types.ts`, `useGeneratorPanelCore.tsx`, `group-meta.ts`, `fade-meta.ts`, `surge-sound-adapter.ts`) |
| Roles + presets | `src/music-engine/constants/instrument-classification.ts`, `src/music-engine/services/note-range-analyzer.ts` |
| Theory primitives | `src/music-engine/music-theory-constants.ts`, `src/music-engine/services/chord-progression-generator.ts`, `offline-progression-engine.ts`, `src/main/services/chord-timing.ts`, `src/music-engine/services/contract-midi-consistency.ts`, `harmonic-rules-engine.ts` |
| Dead register map (resurrect as data) | `src/services/midi/theory/music-theory.ts:187-203` |
| Validation | `src/main/tools/midi-validation.ts`, `src/services/midi/post-processing/midi-processor.ts`, `src/main/services/plugin-host-mixins/midi.ts` (`postProcessMidi` C-major bug :314) |
