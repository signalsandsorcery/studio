# Local Arranger — plan (decision draft)

> **Historical (S-591C, 2026-12-04):** the legacy music-DB implementation of this plan (runtime, planner, playback service, mix sync, prep, exporter, cloud sync) is removed from the app; the arrangement now lives in the engine core (skill `arranger` §3). Cloud sync for Core projects is unavailable. See the [arranger guide](../../.claude/skills/arranger/SKILL.md) for the current desktop and gateway boundaries. This document describes the historical design.

Status: **PROPOSAL, not started.** Written 2026-09-29 from a read-only study of sas-app, sas-audio-engine, sas-arranger (contract + brain + web) and sas-gateway. No code has been changed.

This doc also records:
- the **mental model**: conceptually every scene plays at once and arranging is muting and unmuting channels, each processed only by its own panel bus (§1.1, D19);
- the **arrangement data model**: scene *instances* on the timeline pointing at arranged *variants*, with drag, drop, reorder, copy and linked copy (§1.3, D17), and **cross-scene guest layers** (scene a's kick under b and c, on its own lane and through its own bus, D18);
- the decision **not to embed the remote cloud arranger web view** for arranging (§9.1);
- the decision that **the desktop is the arrangement truth, with automatic background sync** to the cloud (§5);
- the decision that **arranging is manual** and literal: what you place is what plays. The cloud's algorithmic arranger isn't good enough yet, so it is not a dependency (D15, §1.2);
- the **future of sas-arranger** as an optional mobile/web companion (§5.5);
- the **Ableton export findings** that started this discussion (Appendix A);
- related **shipped work and the plan's evolution** (Appendix B), and **other findings** from the research (Appendix C).

---

## 0. The decision in one page

**Question.** Should S&S grow a horizontal arrangement view, or stay a "sections of songs" tool that hands off to Ableton?

**Short answer: yes, it is buildable, and most of the pieces exist.** The one genuinely new engine capability is a second, non-looping *arrangement Edit* that plays frozen audio through the live panel buses. Everything else is reuse or a port.

**Why a local arranger, and not just the cloud one.** It is the only place the *real* mix can exist:

| | Cloud arranger (today) | Local arranger (this plan) |
|---|---|---|
| Stems | bit-honest per layer, fader- and pan-neutral | the same stems (the same files, the same content hash) |
| Pan | metadata only (`mix.stem_pan`, balance law) | the track's real pan, applied live in the engine |
| Panel-bus FX (compressor, Duck, WOB) | **absent** (third-party VSTs can't run on the server) | **live, on the actual summed arrangement**, so glue behaves correctly |
| Fader / bus fader | folded into `stem_gain_db` | the real fader and the real bus fader |
| Playback | a server-rendered AAC mixdown in an `<audio>` element | the local engine, non-looping timeline |
| Final mix | −14 LUFS + limiter, normalized | an offline render of the local graph (deterministic, glitch-proof) |

The desktop is the **truth**, and the place for **manual** arranging, listening and mastering (D15). The cloud becomes a **synced replica** (a later phase): automatic, in the background, and never able to overwrite local work. It serves an optional mobile/web companion, and later, once it's good, AI suggestions as proposals. Both speak **one shared arrangement record** and one op language (§5).

**What the user gets at each stop** (you can stop after any phase):

| Stop after | You get |
|---|---|
| Phase 0 (spike) | Hard proof: frozen stems + live bus FX + pan, playing non-looped and rendering offline, with measured CPU. A clean go/no-go. |
| Phase 3 | Local playback of a **seeded** arrangement (your scenes in order, every layer on) with pan, faders and live bus FX. It stays in sync while you keep composing: mix changes are instant, sound changes re-render one stem. This proves the pipeline end to end; editing lands in Phase 4. |
| Phase 4 | **The first real release:** manual horizontal arranging on the desktop (top/bottom layout). You drop, drag, reorder and copy scene instances, paint layers on and off (including guests from other scenes), and set fades and gains. Local-only; **no cloud account or AI needed**. |
| Phase 5 | Final mixes, plus song-length **bus stems for Ableton that need no remix** (see §8). |
| Phase 6 | Manual extras: user-placed fills and effects from a palette, exit tails, loop-this-instance. |
| Phase 7 | Background cloud sync plus the phone/web companion (§5). AI arranging joins only as optional *proposals*, and only once it's good. |

**If you decide "no".** The fallback is still worthwhile: keep S&S section-focused, and fix the Ableton scene export (bake pan, print bus stems, stop per-stem normalization, fix fader scaling). That is roughly Phase 5's export work on its own, and none of it is wasted if you later say yes. Details are in Appendix A.

### Decisions and requirements captured so far

| # | Decision / requirement | Why | Where |
|---|---|---|---|
| D1 | Arranging is **local**: the desktop engine plays and renders the arrangement. | Panel-bus FX (third-party VSTs), real pan and faders only exist locally. | §0, §2 |
| D2 | The **local mix is the truth**; the cloud render is labelled a preview. | Cloud stems are centred with no bus FX, by necessity. | §2 |
| D3 | **Final mix = offline render** of the Arrangement Edit, never a live capture. | Deterministic, glitch-proof; playback CPU only affects auditioning. | §2, §8 |
| D4 | **No soft synths in arrange mode**, and nothing loads between sections. | Performance is critical for final mixes. | §2 |
| D5 | Stems are **pre-fader, pre-pan, pre-bus** (bit-honest); fader, pan and bus apply live. | Mixing iterations stay instant; bus glue is computed on the real sum. | §3, §4.2 |
| D6 | **Iteration is the core workflow** (compose 60% → arrange → tweak → re-arrange…). The arrangement is *derived*, so it cannot drift; only sound changes re-render, and only the affected stems. | "Must perfectly sync and update quickly." | §4 |
| D7 | **One shared arrangement record** (`ArrangementDoc`, §1.3), changed only through id-based ops, applied and lowered to contract `blocks` by the **same shared contract-package code** on desktop and cloud. Layers are keyed by stable track id. | 100% shared data with the cloud arranger. | §1.3, §4.3, §5 |
| D8 | **No embedded remote web view for arranging.** Native desktop UI; the cloud is a *service* (sync and storage in Phase 7, optional AI proposals later); the web app stays a standalone browser/phone product. | Rapid compose ⇄ arrange interaction, local engine playback, offline, version drift. | §9.1 |
| D9 | **Tracks never leave their lane.** Only horizontal edits: instances, layer on/off, masks, fades, gains. A layer may play under any scene's instance (D18), but always in its own lane. | Keeps the model simple; avoids becoming a general DAW. | §1, R10 |
| D10 | **Top/bottom layout:** composition on top, arranger at the bottom. | Arranging is horizontal. | §9 |
| D11 | **The desktop is the arrangement truth;** the cloud is a synced replica. | The composition, the real mix and instant edits are all local; cloud-as-truth wouldn't remove the sync problem. | §5.1 |
| D12 | **Ops only, never snapshots; compare-and-swap pushes; merge by replaying ops; the desktop wins collisions; AI output is a proposal.** | A stale remote can never overwrite local work. | §5.2 |
| D13 | **sas-arranger becomes an optional mobile/web companion** (listen, light manual edits, sharing; AI only later and as proposals), in Phase 7. | Its gateway and contract remain the shared backbone; the brain stays cloud-side and optional. | §5.5 |
| D14 | **Sync is automatic, in the background:** debounced checkpoint pushes, periodic pulls, worker-thread hashing and upload, durable queue. The master upload only happens when idle and stopped. | Asking the user to sync isn't realistic. | §5.3 |
| D15 | **Arranging is manual and literal.** What you place is what plays: no automatic blends, seam fills or crashes, mid-section fades, or alt rotation. The desktop never calls the algorithmic brain. | The algorithmic arranger isn't good yet; start with what works. | §1.2 |
| D16 | **Local-only first.** v1 (Phases 0-6) needs no cloud account; background sync and the companion app are Phase 7. | Ship the working core without waiting on sync and gateway work. | §10 |
| D17 | **Instances + variants data model.** The timeline is a list of *instances* (stable ids, fractional order keys) pointing at *variants* (scene, length, sparse per-layer overrides, `newLayers` default). A fresh drop is all tracks on; copy-paste clones the arranged variant; a linked copy shares it. Multiple arrangements per project. The matrix is only legacy/interchange. | Fast drag, drop and reorder of scene instances; edit-once linked sections; robust undo and sync; new tracks behave correctly. | §1.3 |
| D18 | **Layers are song-length lanes and can be arranged across instances of *other* scenes** (guest layers: scene a's kick under b and c). A guest keeps its own lane, stem, fader and pan, **and its home scene's mix bus**. It's run-anchored so it never restarts at a boundary, and Duck follows the kicks that are actually audible. | Musical need (a groove carried across sections); it still conforms to the scene's mix bus. | §1.3, §6, §7, §9 |
| D19 | **Mental model (conceptual): every scene plays at once and arranging is muting.** Every layer is a channel for the whole song, feeding its own scene's panel bus; a fade is a ramped mute; each bus's FX only hear that bus's unmuted channels, and tails ring naturally. Refinement: each instance cues its scene from loop bar 1, while guests keep running. The implementation is free if audibly equivalent. | One simple way to understand the arranger; it pins down bus behaviour. | §1.1 |

---

## 1. Your model → the arrangement data model

Your description:
- Drop **instances** of scenes onto a horizontal timeline and reorder them quickly: with scenes a, b, c → `a b b a c b b c`.
- **A new instance plays all of its scene's tracks**, unless it is a **copy-paste of an arranged instance**, in which case it carries that arrangement.
- Inside an instance, switch layers on and off, fade them, set gains.
- **Any layer can be arranged across instances of *other* scenes.** Scene a's kick can play under instances of b and c, staying in its own horizontal lane and **still going through scene a's mix bus** (D18).
- Tracks never leave their lane.
- Everything is manual (D15).

### 1.1 The mental model: every scene plays at once; arranging is muting (D19)

**This is the conceptual model, not an implementation.** It is how a user should understand the arranger, and it is the set of rules every implementation must sound identical to.

**Picture a big mixing desk.**
- **Every layer of every scene is a channel that plays for the whole song**, all of them at the same time, each in its own horizontal lane.
- **Each channel feeds its panel's bus for its scene.** Scene a's drums go into scene a's drum bus, and scene b's synths into scene b's synth bus.
- **Arranging is muting and unmuting channels over time.** An instance of b is a stretch of the song where b's layers are unmuted by default. A guest layer (scene a's kick under b) is simply a's kick channel left unmuted there.
- **A fade is a ramped mute. A gain is the channel's level for that stretch.**
- **Each bus's FX only ever hear the unmuted channels of that bus**, nothing else. A bus compressor reacts to exactly what is audible in it at that moment. When everything in a bus is muted, its FX receive silence: the compressor releases, and reverb and delay tails ring out naturally, just like a real desk.

**Invariants the implementation must honour** (because they follow from the model):
1. **Routing never changes.** A layer is always processed by its home (scene, panel) bus, never by another scene's bus, whoever's instance it is playing under (D18).
2. **Muting affects the input, not the bus.** Bus FX keep running across mutes. Bus tails continue after their members are muted, and bus compressors react only to what is audible.
3. **Mute edges don't click.** Every on/off edge gets a tiny declick ramp of a few milliseconds. This is separate from musical fades, which are the user's.
4. **The composition's mix applies on top.** A track muted, soloed, faded or panned in the composition behaves that way throughout the arrangement (live, §4.2).
5. **Track insert FX tails are the one deviation.** A track's insert FX are baked into its stem (§3, §4.2), so a mute cuts that track's reverb or delay tail at the edge; a real desk would let it ring. Handled by exit tails (§3) or live inserts (open question 6).

**The one place the model is refined: timing.**
- Taken literally, "everything plays at once" means every loop runs from the song's start. With mixed loop lengths (2/4/8/16) that would start scenes mid-loop; e.g. a 4-bar a followed by an 8-bar b would enter b at its bar 5.
- So **each instance cues its scene's layers from loop bar 1** at the instance start, and sections always land on their downbeat. A **guest layer keeps running** from where its run began and never restarts at a boundary.
- Whenever instances are whole loops of equal-length scenes, this is identical to the literal "everything from song start" picture (open question 10).

**Implementation freedom** (anything audibly equivalent is allowed):
- clips only where a layer is on (instead of muted, always-running clips);
- fades as volume automation;
- suspending a bus whose members are all silent and whose tails have decayed, resumed with pre-roll before its next use;
- offline rendering for the final mix.
- The Phase 0 spike must check the model's CPU cost. Every (scene, panel) bus is conceptually always running, so measure a realistic count (e.g. 10 scenes × 5 panels).

### 1.2 Manual and literal, not algorithmic (D15)

The cloud's `lowerMatrix()` (in the brain) turns its matrix into the timeline, but it **adds material nobody placed**:
- automatic 4-bar blend blocks between different scenes;
- 4-beat mid-tile fades;
- automatic seam fills, crash washes and impact hits (`planSeamHits`);
- implicit alt-group rotation;
- peak fills.

That algorithmic approach isn't good yet. A manual arranger must be **literal**: what you place is what plays.
- **Literal lowering:**
  - instances in your order;
  - each layer on or off exactly as set;
  - fades only where you put them;
  - hard cuts between instances unless you add a fade.
- **Where it lives.** A small, pure ops engine (`applyOps` + `lowerLiteral`) in the shared **contract package**, not the brain. The desktop, the gateway's ops endpoint and the phone app all run the same code.
- **The brain stays in the cloud as an optional generator.** Its output can later be offered as a *proposal* (D12), but it is never on the manual path.
- **Alt tracks and fill layers** are plain layers you switch on per instance. Rotation is never implicit.

### 1.3 The arrangement document: instances and variants (D17)

**Why not the cloud's matrix.** `plan.matrix` is one on/off string per layer across the *whole song*, plus a section list. It was designed for LLM editing and doesn't fit drag-and-drop:
- **No identity.** Instances are positions, and layers are positional `Lnn` rows. Every insert, delete or reorder shifts everything.
- **Reorder and copy are string surgery.** Moving an instance means cutting and splicing every layer's string.
- **No shared content.** Nothing says "these three choruses are the same arrangement", so edit-once-apply-to-all isn't possible.
- **Absence means off.** A track added to the scene later is silently off everywhere, which contradicts "a new instance is all tracks".

**Glossary.**
- **Scene:** what you compose (a, b, c).
- **Instance:** one placement of a scene on the timeline, what a DAW would call a section or clip ("the 3rd b").
- **Variant:** the arranged content an instance plays: which layers are on, masks, fades, gains, length.
- **Layer:** one track, a fixed horizontal lane that runs the length of the song. Every layer of every scene has a lane.
- **Home / host / guest.** A layer's *home* scene is the scene it was composed in. An instance's *host* scene is the scene the instance was dropped from. A layer playing inside an instance whose host scene differs from its home scene is a **guest** (scene a's kick inside a b instance).

**The model.** Separate *where things play* (instances) from *what plays* (variants):

```ts
/** One arrangement of a project. A project can have several ("Album mix", "Radio edit", "Extended"). */
interface ArrangementDoc {
  schema: 'sas-arrangement/1';
  id: ArrangementId;                       // uuid
  projectId: string;                       // local DB scoping (+ documentId for sync)
  name: string;
  instances: Record<InstanceId, Instance>; // the timeline (ordered by orderKey)
  variants: Record<VariantId, Variant>;    // the arranged scene contents
}

/** A placement on the timeline — "the 3rd b". Cheap to move, copy, delete. */
interface Instance {
  id: InstanceId;               // uuid — stable across moves, the handle for every op
  orderKey: string;             // fractional index ("a0", "a0V", "a1") — reorder = one key change,
                                //   concurrent moves (desktop + phone) merge deterministically
  variantId: VariantId;         // WHAT plays here; shared by linked copies
  label?: string;               // "Chorus 2" (defaults to scene name + ordinal)
  color?: string;
}

/** What an instance plays: a scene plus its arrangement. Several instances may share one (linked). */
interface Variant {
  id: VariantId;
  sceneId: SceneId;             // the HOST scene (a / b / c, loop_sections.id): supplies the default
                                //   layer set, the label/colour and the meter of this stretch of timeline
  name?: string;                // "b · breakdown" — shown in the variant library
  lengthBars: number;           // default = the scene's loop length; any length ≥ 1 bar —
                                //   the loop plays IN PHASE (bar n → loop bar ((n-1) % loopBars)+1),
                                //   so 16 bars of a 4-bar scene = 4 passes, 6 bars = 1½ passes
  newLayers: 'on' | 'off';      // how a HOME layer (from sceneId) WITHOUT an override behaves — 'on'
                                //   for a fresh drop, so tracks added to the scene later appear automatically
  layers: Record<TrackId, LayerLane>;   // SPARSE overrides keyed by stable track id (DB uuid).
                                //   Keys may be ANY track in the project: home layers AND guest layers
                                //   from other scenes (D18). Guest layers without an entry are off.
}

/** A layer's behaviour inside a variant. Absent entry = home layer → `newLayers`; guest layer → off. */
interface LayerLane {
  play: 'on' | 'off' | { mask: string };  // mask: one char per bar of the variant ('1'/'0'),
                                          //   e.g. "00001111" = enters at bar 5
  fadeInBeats?: number;         // at the start of each on-run (quarter notes)
  fadeOutBeats?: number;        // at the end of each on-run
  gainDb?: number;              // per-variant level offset on top of the track fader (±24)
  phase?: 'host' | 'run';       // loop-phase anchor. Default: home layers 'host' (bar n of the instance →
                                //   loop bar n, in step with its scene siblings); guest layers 'run'
                                //   (phase continues from where the layer's continuous run started, so a
                                //   kick painted across a→b→c never restarts at a boundary)
  treatments?: Treatment[];     // Phase 6: user-placed fills, stutters, sweeps, hits, risers
}
```

**Semantics:**

| Action | What happens in the data |
|---|---|
| **Drop scene b** from the scene palette | A new `Variant {sceneId: b, lengthBars: loop, newLayers: 'on', layers: {}}` plus a new `Instance` pointing at it. **All tracks play**, because there are no overrides. |
| **Copy-paste an arranged instance** | Clone its variant (new id, same layers, masks, fades and gains), plus a new instance: an **independent copy**. Editing either won't touch the other. |
| **Paste linked** (Alt/Option-drag) | A new instance pointing at the **same** variant: a **linked copy** (link badge). Edit one chorus and all linked choruses change. "Make unique" clones the variant. |
| **Reorder** | Change one instance's `orderKey`. Variants are untouched, so there's no string surgery. |
| **Delete an instance** | Remove the instance. The variant is dropped when nothing references it, unless it's saved in the library. |
| **Resize** | Change `variant.lengthBars` (the loop repeats in phase). Masks longer than the new length are truncated; shorter ones are padded with the lane's last state. |
| **Variant library** | Named variants ("b · full", "b · breakdown") can be dragged in again, as a copy or linked. |
| **Track added to the scene** | No data change: variants with `newLayers: 'on'` play it at once, and `'off'` variants don't. The default for a *fresh* drop is `'on'`. Whether an already-carved variant should flip to `'off'` is open question 5. |
| **Track deleted** | Its overrides are ignored (kept until the next save for undo, then garbage-collected). |
| **Scene deleted** | Its instances stay, marked *missing* and silent, and so do its layers wherever they were guests. Nothing is auto-deleted, in keeping with S&S's non-destructive orphan rule. Delete them explicitly, or they come back if the scene is restored. |
| **Guest layer** (scene a's kick under b and c) | Paint the kick's lane inside the b and c instances. That writes `set_layer_play` overrides into those variants. The kick keeps its own lane, its own stem, fader and pan, and **its home scene's mix bus** (D18). A copy-paste or linked copy of the instance carries its guests along. |
| **A continuous run across boundaries** | A layer that is on at the end of one instance and at the start of the next plays **continuously**: no fade, no tail cut, one run. This covers adjacent same-scene instances (`b b`) and guest runs (a's kick across `a b c`). |
| **Loop phase** | *Home* layers are anchored to the instance start, so a bass entering at bar 5 plays loop bar 5 in step with its drums. *Guest* layers are anchored to the start of their run, so they never restart at an instance boundary. The per-lane `phase` field overrides either default. If a home run crosses into the next instance and the first instance isn't a whole number of loops, the UI shows a small "phase jump" marker. |
| **Instance boundaries** | Hard cuts by default. Smoothness comes from per-layer fades. A UI shortcut ("fade out all layers over 2 beats") simply writes per-layer fades. |
| **Time signature and tempo** | Each variant inherits its *host* scene's meter, which sets the bar grid for that stretch; the tempo is the project's. A guest from a scene in a different meter loops by its own length in quarter notes. That's allowed, and the UI flags it. |

**Ops** (the only way the document changes; every op carries ids, never positions):

| Op | Payload |
|---|---|
| `insert_instance` | `{instanceId, orderKey, variantId}` or `{…, newVariant: {variantId, sceneId}}` |
| `move_instance` | `{instanceId, orderKey}` |
| `delete_instance` | `{instanceId}` |
| `duplicate_instance` | `{sourceInstanceId, newInstanceId, orderKey, linked, newVariantId?}` |
| `make_unique` | `{instanceId, newVariantId}` |
| `set_instance_label` / `set_instance_color` | `{instanceId, …}` |
| `set_variant_length` | `{variantId, lengthBars}` |
| `set_variant_new_layers` | `{variantId, 'on'\|'off'}` |
| `save_variant_to_library` / `rename_variant` | `{variantId, name}` |
| `set_layer_play` | `{variantId, trackId, play}` (on / off / mask) |
| `set_layer_fade` | `{variantId, trackId, fadeInBeats?, fadeOutBeats?}` |
| `set_layer_gain` | `{variantId, trackId, gainDb}` |
| `clear_layer` | `{variantId, trackId}` (back to the `newLayers` default) |
| `set_treatment` / `clear_treatment` | Phase 6 |
| `create_arrangement` / `rename_arrangement` / `delete_arrangement` | multiple arrangements per project |

**Why ops matter:**
- **Undo and redo** are the op log.
- **Sync (Phase 7)** replays ops; id-based ops plus fractional order keys merge cleanly between desktop and phone.
- **Engine updates** are diffs: an op names exactly which instance or variant changed, so only the affected tracks are re-planned (§4.1).

**Gestures → ops:**

| Gesture | Op(s) |
|---|---|
| Drag a scene from the palette onto the timeline | `insert_instance` (new variant, all on) |
| Drag an instance header left or right | `move_instance` |
| Cmd-C / Cmd-V an instance (or Cmd-drag) | `duplicate_instance {linked: false}` |
| Alt-drag an instance | `duplicate_instance {linked: true}` |
| Drag an instance's right edge | `set_variant_length` |
| Click or paint a layer cell (home or guest) | `set_layer_play` |
| Paint one lane across several instances in a single drag (a's kick across b and c) | one `set_layer_play` per variant it crosses, as a single undoable batch |
| Drag a lane-edge fade handle | `set_layer_fade` |
| Lane gain knob | `set_layer_gain` |
| Delete / Backspace on an instance | `delete_instance` |
| Multi-select instances, then act | one op per instance, applied as one undoable batch |

**Lowering (`lowerLiteral`)** turns the document into the contract's existing `blocks` (`SectionBlock` plus lanes with `enter_bar`, `exit_bar` and fades).
- Instances are walked in `orderKey` order. Each on-run of a layer becomes a lane, whatever the layer's home scene, and gains become `mix` entries.
- **Contract addition (backward-compatible):** an optional `source_offset_beats` on a lane. That's how a guest run, or any run that continues across a block boundary, keeps its phase instead of restarting at the block's start. Existing drafts omit it and behave as today.
- Every existing consumer keeps working unchanged: the engine planner (§7), the cloud compiler (a Phase 7 preview), the Ableton exporter and the web app's read-only grid.
- The cloud's `plan.matrix` becomes a **legacy/interchange** format. A converter matrix ↔ document lets old cloud drafts be imported as a starting point. Each matrix section becomes an instance with its own variant, and grid slices become masks.

**Storage (local truth, D11).** New SQLite tables. Every row carries `project_id`, per the scoping rule.
- `arrangements {id, project_id, document_id, name, schema_version, created_at, updated_at}`
- `arrangement_instances {id, arrangement_id, project_id, order_key, variant_id, label, color}`
- `arrangement_variants {id, arrangement_id, project_id, scene_id, name, length_bars, new_layers, in_library}`
- `arrangement_variant_layers {variant_id, project_id, track_id, play, mask, fade_in_beats, fade_out_beats, gain_db, treatments_json}`, with primary key `(variant_id, track_id)`
- `arrangement_ops {seq, arrangement_id, project_id, op_json, created_at, synced}`: the undo log now, and the sync queue in Phase 7

Relational tables give cheap partial updates and queries ("which variants use track X?"). The document form (`ArrangementDoc`) is what the ops engine, the lowering and sync exchange.

**Starting an arrangement is deterministic, not AI.** "Start arrangement" inserts one instance per scene, in scene-list order (or the old `performance_nodes` order if one exists), each a fresh all-on variant. You rearrange from there.

**100% shared data** therefore means the desktop and the cloud both store `ArrangementDoc`, change it only through these ops, and apply and lower it with **the same contract-package code**. The contract's `blocks` are the rendering interchange.

## 2. Target architecture

```
                 ┌──────────── gateway (source of truth: drafts) ───────────┐
                 │  drafts[] (immutable, parent_draft_id)  ArrangementDoc    │
                 │  NEW: POST drafts/{id}/ops (compare-and-swap) → child    │
                 │  REPLICA of the desktop truth · serves phone + AI         │
                 └───────────────▲───────────────────────────┬──────────────┘
      background: push ops+stems │                           │ poll head / pull ops
┌────────────────────────────────┴───────────────────────────▼─────────────────┐
│ sas-app main                                                                  │
│  ArrangementWorkspace (NEW, SQLite): THE TRUTH — head contract, synced id,    │
│    durable pending-op queue; ArrangementSyncService (background, worker)      │
│  ops engine (shared contract pkg) → applyOps + lowerLiteral (manual, D15)     │
│  TimelinePlanner (NEW, TS port of compiler geometry) → EngineTimelinePlan     │
│  StemResolver (NEW) stem_ref → {scene_id, track_id} → local bit-honest WAV    │
│  ArrangementPrep (NEW) renders missing/stale stems (render lock)              │
└────────────────────────────────┬─────────────────────────────────────────────┘
                                 │ arrangement.* RPC (NEW, batch)
┌────────────────────────────────▼─────────────────────────────────────────────┐
│ sas-audio-engine (one process)                                                │
│  Composition Edit (today, untouched)   ──┐                                    │
│  Arrangement Edit (NEW, never saved)   ──┴─► DeviceManager sums contexts ─► out │
│    per scene × panel: bus FolderTrack + FX chain (state from panelBus blob)   │
│    per layer: AudioTrack, looped WaveAudioClips (in-phase), fader, pan,       │
│               volume automation for lane fades; NO instruments                │
│  Offline render of the Arrangement Edit → master.wav / bus stems              │
└───────────────────────────────────────────────────────────────────────────────┘
```

### Why a second Edit, and not tracks inside the composition Edit

- **The composition Edit can't hold them.** Arrangement tracks there would be classified as ghost tracks, saved into the `.sas`/`.sasproj`, dragged into scene renders, and would fight the looping transport. `track.create` also refuses tracks that aren't in a scene.
- **The engine supports a second Edit natively.** `DeviceManager` keeps `activeContexts` and sums every context into the output. `TrackManager` and `Transport` already take any `Edit*`.
- **It gets its own transport.** It can be non-looping with its own position, and it is never saved: it is rebuilt from the database and stems on demand.
- **A second engine process would be far heavier.** It needs spawn and port infrastructure and device sharing, and the master monitor chain would be lost.

### Performance guarantees (hard requirements)

1. **No soft synths in arrangement mode.** Every layer is audio: bit-honest stems of one loop, placed as looped clips. The only live DSP is Volume & Pan per track plus the panel-bus FX.
2. **No loading between instances.**
   - The whole arrangement is built, meaning clips placed and bus plugins instantiated with their state restored, **before** play is enabled.
   - Nothing is activated, swapped or loaded while the transport runs.
   - Edits rebuild only the tracks and automation that changed, while stopped or between passes.
   - Clip placement is **batched**: one `restartPlayback`, not one per clip (today `addAudioClip` restarts playback on every add).
3. **The final mix is an offline render of the Arrangement Edit**, never a capture of live playback. Offline renders are deterministic and cannot glitch, so live-playback performance only affects auditioning.
4. **Budget to measure in Phase 0.** CPU at 32 layers × 5 min, bus plugins hosted in the out-of-process sandbox, time to build the Edit, and RAM. **Every (scene, panel) bus is conceptually always running** (D19), so also measure a realistic bus count (e.g. 10 scenes × 5 panels) and the gain from suspending silent buses.

### Two mixes of one arrangement, by design

- **The local mix is the truth:** buses, pan and faders.
- **The cloud preview stays an approximation:** centered, no bus FX.
- The UI should say so plainly, e.g. a "Cloud preview" badge versus a "Local mix" badge.
- Optional later: upload the local master as the draft's shareable audio.

---

## 3. Audio sources ("frozen tracks") — what plays

**Use the arranger push's bit-honest per-layer stems** (`layer_stems`, `LayerRenderService` with `{neutralizePan, bitHonest}`):
- Each is exactly one scene loop long, at the device rate, with the fader at unity, pan centered and **pre panel-bus**.
- They are the same files the cloud receives, and `stem_refs[*].content_hash` equals `layer_stems.file_sha256`. That shared file identity is how the local stem is found for a contract stem_ref.
- In the Arrangement Edit, the track's real fader, pan and bus apply live on top of the stem.
- Clip gain undoes the stem's `applied_trim_db`, the same arithmetic as the push's `artistGainDb`.

**Stem prep ("Prepare for arranging").** Render any stem that is missing or stale, under the render lock. This is the same cache as the push, so a push after arranging costs nothing, and vice versa. Staleness is already computed: `recipe_hash` / `mix_hash` feeding `arranger_status` freshness.

**Two quality fixes, needed for final mixes.** Both also improve the cloud:
- **Cyclic, steady-state stems.** Render the loop twice and keep the second pass. Today stems start cold at time 0, so a reverb or delay tail doesn't wrap into bar 1 when the loop repeats. In S&S live looping it does, so tiled stems sound different at every loop seam.
- **Exit tails.** When a lane ends, let the layer's tail ring out (a short release clip, or a stem rendered with an end allowance) instead of cutting at the barline. Design choice: tail length and whether it passes through the bus.

**Sources that are out of scope for v1:**
- `audio_tracks` (the stems plugin), which are not rendered per layer today;
- user-authored transition scenes, which the push excludes. Manual arranging uses your fades at the seams instead; placing a transition scene as a section is a later option.

---

## 4. Compose ⇄ arrange iteration — perfect sync, fast updates (core requirement)

Nobody composes 100% and then arranges. The real loop is:
1. compose about 60%;
2. arrange;
3. fix levels and FX, add and delete tracks;
4. re-arrange, and repeat many times.

The arrangement must therefore **track the composition perfectly and update quickly**. That drives four rules.

### 4.1 One truth per parameter — the arrangement can never drift

Every value lives in exactly one place. The Arrangement Edit is **derived, never authored**:

```
arrangement playback = f( composition DB (tracks, faders, pans, buses, scenes)
                        + arrangement record (ArrangementDoc: instances → variants → lanes)
                        + stems keyed by recipe hash )
```

- Any change to any input recomputes the plan. The engine is then patched with the **diff** only.
- Nothing is copied by hand and nothing is saved inside the Arrangement Edit, so there is nothing to fall out of sync.
- The final mix render **refuses stale inputs**: it renders any stale stems first, or blocks with a list. A delivered mix therefore always equals the current composition plus the current arrangement.

### 4.2 Split every parameter into LIVE or BAKED

This split is the whole performance story.

| Kind | Examples | Where it lives in arrangement playback | Update cost |
|---|---|---|---|
| **Live (mix)** | track fader, pan, mute/solo; panel-bus FX *parameters* and state; bus volume and mute; Duck and WOB settings | applied live in the Arrangement Edit | **instant, no render** |
| **Live (arrangement)** | lane on/off (home and guest), fades, per-layer gain, instance order, variant length, copies and links | clip placement plus volume automation | **instant, no render** (engine patch of the affected tracks) |
| **Baked (sound)** | MIDI notes, instrument / preset / sample, track insert FX, track-level Animate (duck, motion, fades), scene loop length, scene meter | inside the stem | **re-render that one stem** (seconds) |
| **Baked (global)** | project tempo, device sample rate | inside every stem | re-render all stems (batch, with progress) |

**Mixing becomes most naturally done in arrange mode.** Moving a fader or tweaking the bus compressor while hearing the whole song is instant.
- It writes to the **same** DB fields and bus blob that compose mode uses, so both modes always agree.
- **One mix, two players:** both Edits apply the same shared mix state live.

**Bus FX run as two plugin instances** (one in each Edit) **with one truth**:
- The persisted `panelBus` blob is authoritative.
- A parameter change or editor close in either Edit writes the blob, and the other instance is re-synced. That is instant for parameters, and a short reload when a plugin is added or removed.
- Only one editor window per bus is open at a time: the instance that is currently playing.

**Choice to confirm in Phase 0: track insert FX live or baked?**
- **v1: baked.** Lowest CPU; an insert-FX tweak re-renders one stem.
- **Alternative: stems = instrument output only, with inserts live.** Every insert tweak becomes instant, at the cost of duplicated plugin instances (CPU, RAM, state sync per insert).
- Decide from the Phase 0 CPU numbers.

### 4.3 Structural composition changes keep the arrangement intact

Rows are keyed by **stable identity** `scene_id|track_id` (DB UUIDs), never by position.

| Composition change | Arrangement behaviour |
|---|---|
| Track **added** to a scene | A new row appears. It plays in every instance whose variant has `newLayers: 'on'` (every fresh drop), with no data change, and is highlighted "new" so you review it. Carved variants can be set to `'off'` (open question 5). |
| Track **deleted** | The row disappears. Its overrides in every variant are ignored, and garbage-collected after save. A notice says "used in N instances". Undo is the composition's undo. |
| Track sound changed | Same row; the stem is marked stale and re-rendered (§4.4). Nothing in the arrangement changes. |
| Track fader, pan or bus change | Live, instant (§4.2). |
| Scene added | It appears in the scene palette, ready to drop. |
| Scene deleted | Its instances stay but are marked *missing* and play silence. Nothing is auto-deleted (S&S's orphan rule). Delete them explicitly, or they recover if the scene comes back. |
| Scene loop length changed | Stems re-render. Variant lengths stay as they are, because the loop plays in phase, so any length still works. You're offered "fit variants of this scene to the new loop length". |
| Tempo changed | Every stem is stale, so a batch re-render runs with progress. Bars stay put and the timeline rescales in seconds. |
| Alt tracks, fill layers, mix assets added | Manual (D15). Alt members and fill layers are plain rows you switch on per instance; mix assets (hits and risers) are placed by you from the Phase 6 palette. Nothing is rotated or placed automatically. |

**Identity is built into the model (D17).**
- Variants key layers by stable track id (DB UUID).
- Instances and variants have their own uuids.
- Nothing is positional, so adding or deleting tracks and reordering instances never breaks references.
- The cloud's positional `Lnn` / `stem_ref` only appear in the legacy matrix converter. The cloud's `refresh` already remaps by `scene_id|track_id` (`refresh.ts:62-68`), which confirms the approach.

### 4.4 Fast stem updates (the only thing that costs time)

- **Only what changed renders.** The trigger is a recipe-hash diff per track, and rendering is one track and one loop (the existing `trackIds` filter).
- **Short renders.** An 8-bar loop at 120 BPM is 16 s of audio, rendered faster than real time.
- **Cache by recipe hash.** Flipping a preset back, or undoing, is a cache hit and instant.
- **The old stem keeps playing until the new one is ready.** Each row shows a badge (fresh / stale / rendering), and a global indicator shows "arrangement up to date".
- **When renders run:**
  - automatically when you switch compose → arrange, when you press play in arrange, and when idle and stopped (debounced);
  - on demand with "Render stale (N)".
- **Known constraint.**
  - Offline renders today take the live composition Edit and **pause the audio device callback** (to avoid clicks), under the render lock.
  - So stems can only re-render while playback is stopped.
- **Phase 0 investigates render isolation.** Can a single-track stem render run without pausing the device, e.g. by rendering from a detached copy of the track and its plugins, or in the sandbox child? That would let re-renders happen *during* arrangement playback.
  - If the answer is no, the stopped-only model still meets "quick": typical edits touch 1-3 stems.
- **Budget to verify in Phase 0:**
  - a single stem re-render and hot-swap in under 3 s for typical synths;
  - live-parameter propagation under 50 ms;
  - an arrangement patch (lane or fade edit) applied while playing without a dropout.

### 4.5 Switching modes is instant

- Both Edits stay loaded: the composition Edit with its synths, and the Arrangement Edit with stems and buses.
- Compose ⇄ arrange only changes **which transport plays**, under the rule engine's single-owner rule. Nothing is loaded or unloaded.
- **Round trip:**
  - Double-click an instance in the timeline to jump to its scene in compose mode, with the layers that are on in that instance highlighted.
  - Return to arrange: stale stems render (§4.4), then play resumes at the same timeline position.

### 4.6 The cloud under iteration

- The local arrangement is the truth (D11), and it syncs to the cloud **automatically in the background** (D14, §5.3).
- The user never presses "sync" and never waits on the network while editing.
- The cloud copy lags by seconds and is labelled with its sync state. Cloud AI results come back as *proposals* (§5.2).

---

## 5. Shared data and sync — local truth, automatic background sync

**Timing (D16).** Everything in §5.2-§5.5 is **Phase 7**. v1 is local-only. The data rules (§5.1 local truth, §5.4 plumbing, stable identity, the op log) are built in Phase 1, so sync can be added later without changing the model.

### 5.1 Where the truth lives (D11)

**The desktop is the truth** for the arrangement. The cloud holds a **synced replica** that serves the phone/web companion and the AI.

Why local, not cloud:
- **The composition is local.** Every row refers to a local scene and track and plays local audio. Only the desktop knows when a track was added, deleted or re-rendered.
- **Desktop edits are high-frequency and must be instant** (§4). The network can't be in the edit loop.
- **The real mix only exists locally** (D2).
- **Offline must work.**
- **Cloud-as-truth wouldn't remove the sync problem.** Offline desktop edits would still need queuing and merging, so you'd pay network latency on every edit *and* still build conflict handling.

**The "strongest shared model" comes from speaking one edit language, not from where the bytes sit.** Both sides share:
- the same `ArrangementDoc` (§1.3);
- the same id-based op vocabulary;
- stable identity for instances, variants and layers (D17);
- the same contract-package code applying and lowering the ops deterministically (§1.2).

Cloud-as-truth would only make sense if the *composition* moved to the cloud (collaboration, several desktops). That is out of scope.

### 5.2 The rules that make "local is never overwritten by a stale remote" true

1. **History is a chain of revisions, not a mutable state.** Every synced state is an immutable gateway draft whose `parent_draft_id` is the previous one; drafts already work this way. The desktop keeps its local head and the id of the last draft it synced with (`synced_draft_id`).
2. **Only ops cross the wire, never snapshots.** Nothing ever replaces the local arrangement wholesale. Incoming changes are *replayed as ops* on top of local state.
3. **Compare-and-swap push.** `POST drafts/{synced_draft_id}/ops {ops, contract_version}` succeeds only if `synced_draft_id` is still the cloud's head for this project. Otherwise it returns **409 + the ops since**. The desktop replays them under its pending ops (rebase) and retries. A stale push cannot land.
4. **Fast-forward-only pull.** If the cloud head descends from `synced_draft_id` and nothing is pending locally, apply the remote ops. If both sides moved, merge: remote ops first, then local pending ops.
   - Ops are surgical (one instance, one variant layer, one fade) and mostly commute. Instance order uses fractional keys, so concurrent moves merge deterministically.
   - On a true collision (the same variant layer edited on both sides), **the desktop wins** and a note is recorded: "phone edit to Lead in Chorus 2 was overridden".
5. **AI output is a proposal, never an update** (only relevant once AI arranging is good enough to offer). Cloud remix, regenerate, restyle and duel results create *proposal drafts* (branches off the head). They show up in the desktop's draft browser; adopting one is an explicit action, and it is itself an undoable local op batch.
6. **Stable identity makes ops replayable** after tracks are added or deleted. Ops that refer to a layer that no longer exists locally are dropped with a notice.
7. **The contract-package version is pinned.** On a mismatch, sync pauses with a visible "update required", rather than applying ops differently on the two sides.
8. **Stems before ops.** An op that turns on a layer the cloud has never seen waits until that layer's stem has uploaded, so the cloud can always render what it receives.

### 5.3 Automatic background sync (D14)

Nothing here is user-driven.

**Where it runs.**
- A `ArrangementSyncService` in the main process, fully async.
- CPU-heavy bits (sha256 of stem files, upload streaming) run in a **worker thread / utility process**, so the main event loop (IPC, tools) and the audio engine are never blocked.
- It never takes the render lock and never triggers stem renders (arrange mode renders stems; sync only uploads what already exists).

**When it pushes (coalesced checkpoints, not every stroke).**
- About 5-10 s after the last arrangement op (debounced);
- on project save or switch;
- on compose ⇄ arrange mode switch;
- on network regained;
- a best-effort flush on quit.
- Each push creates **one** child draft that carries the batch of ops, so draft history stays readable and cloud renders stay rare.

**When it pulls.**
- On project open and on app focus;
- then a cheap head poll every ~60 s while the project is open (`If-None-Match` on the project head), later replaceable by a websocket or SSE push;
- immediately after a failed compare-and-swap.

**Applying remote changes.**
- Phone edits are applied automatically in the background, as ops, with an **undo entry and a quiet toast**: "2 changes from your phone applied — Undo".
- If the arrangement is playing, the engine patch is applied glitch-free (the same path as local edits, §6).
- **Proposals are never auto-applied** (§5.2 rule 5).

**Stem upload.**
- Changed stems (by content hash) upload in the background, deduplicated by the existing bundle/blob pipeline and bandwidth-limited.
- They are already rendered for local arranging, so uploading costs no engine time.
- **This replaces today's stop-the-world `arranger_push`**, which renders every layer under the render lock.

**The mix for the phone.**
- To let the phone hear the *real* mix, the desktop uploads its offline master render.
- Rendering pauses the audio device (§4.4), so this only happens when **idle and stopped** (e.g. 2+ minutes with no playback or edits, D14). It yields immediately if the user presses play, and never runs uninvited while you're auditioning.
- Until a fresh local master lands, the phone plays the cloud's own preview render, labelled "preview (no bus FX)".

**Durability.**
- Pending ops live in SQLite, so a crash or quit loses nothing.
- Retry with exponential backoff.
- Offline is a normal state: the queue simply grows and drains later.

**Status (unobtrusive).** One small indicator: `Synced` · `Syncing…` · `Offline — N changes queued` · `Update required` · `1 note` (a conflict resolved in the desktop's favour, with its detail).

**Gateway work.**
- `POST drafts/{id}/ops` with compare-and-swap, returning 409 plus the ops since;
- a `GET projects/{id}/head` cheap poll with an ETag;
- a `GET drafts/{id}/ops-since/{ancestor}` for rebase;
- proposal-draft flagging;
- throttled server preview renders (render only the latest checkpoint after a quiet period);
- upload of a desktop master as the draft's audio.

### 5.4 Data plumbing

| Concern | Plan |
|---|---|
| Types | Replace the hand-kept mirror `sas-app/src/shared/types/arrangement-contract.types.ts` with the real `@signalsandsorcery/arranger-contract` package, as a `file:` dependency like the plugins. **First fix the package's drift:** `SectionLane.exit_bar` / `fade_out_beats` exist only in the app mirror, and the web app casts to reach them. |
| Ops engine | The shared contract package's `applyOps` + `lowerLiteral` (§1.2), pinned (§5.2 rule 7). The desktop does **not** vendor or call the brain. |
| Local store | The §1.3 tables (`arrangements`, `arrangement_instances`, `arrangement_variants`, `arrangement_variant_layers`, `arrangement_ops`), plus in Phase 7 a `synced_draft_id` and `contract_version` per arrangement. `arrangement_ops` is both the undo log and the durable outbound queue. |
| Identity | Instances, variants and layers use stable ids (D17). The cloud's positional `stem_ref` / `Lnn` only matter to the legacy matrix converter. Local stems are found by track id and recipe hash (`content_hash` / `file_sha256`). If the local recipe has moved on since the last upload, play the *current* local stem; the cloud catches up when the new stem uploads. |

### 5.5 What happens to sas-arranger (D13)

It becomes an **optional mobile and web companion**: a standalone app, **not embedded** in the desktop (D8).
- **Listen to the real mix** (the desktop's uploaded master), with the cloud preview as a fallback.
- **Light manual edits on the go:** toggle layers, reorder instances, adjust fades. Everything becomes ops on the synced replica, which the desktop merges automatically.
- **AI arranging, later and optional:** generate, remix, restyle, edit-by-instruction and duels, once the algorithmic arranger is good. Results only ever arrive as proposals (D12, D15).
- **Sharing:** a link that plays the latest synced mix.

The gateway, the brain, the contract package, draft lineage, feedback carry and duels all keep their value. What changes is their role: from "the place arranging happens" to "the hub that connects the phone and the AI to the desktop's truth".

## 6. Engine work (sas-audio-engine)

**New `ArrangementEditManager`.**
- Owns a second `te::Edit`: `createSingleTrackEdit`, `playInStopEnabled`, `ensureContextAllocated`.
- Gets its own `Transport` and `TrackManager` instances.
- Routes to the single routing `outputPair`, the model we just shipped.

**New RPC namespace `arrangement.*`.** Batch-oriented and idempotent:
- `arrangement.build(plan)` / `arrangement.clear()`, where `plan` is the whole `EngineTimelinePlan` below. The engine creates the tracks and buses, places all clips, then restarts once.
- `arrangement.patch(delta)`: replace clips and automation on specific tracks only, used for edits.
- `arrangement.play` / `stop` / `setPosition` / `getPosition` / `getState`. Non-looping, with an optional loop range for "loop this instance".
- `arrangement.render({path, sampleRate, trackIds?, busIds?})`: offline render of the whole Edit, or of selected buses or tracks as stems.
- Meters per track and bus, reusing `MeterManager` patterns.

**Clip features to expose.** The engine has all of them; none are on RPC today:
- `Clip::setOffset` and `setLoopRangeBeats`, for in-phase passes;
- clip length;
- `AudioClipBase::setFadeIn` / `setFadeOut` with fade type (only if we don't use automation for fades);
- clip gain.

**Lane fades.** Use per-track volume automation built from the cloud compiler's 16-segment equal-power envelope (`compiler.py:85-97`):
- The curve shape matches the cloud's.
- `setTrackVolumeAutomation` already exists; fold the fader dB into the curve, because the curve overrides the static fader.

**Panel buses.**
- One bus `FolderTrack` per (scene, panel). Bus settings are scene-scoped: `plugin_data` scope `'scene'`, key `panelBus`.
- **Muting feeds the bus silence; it doesn't stop the bus** (D19). Bus FX keep running, so tails ring out and compressors release naturally. Every on/off edge gets a declick ramp of a few milliseconds. A bus may be suspended only when it's audibly equivalent (members silent, tails decayed), with pre-roll before its next use.
- **Every bus exists for the whole song.** A layer always routes to its **home** bus, even while it plays as a guest under another scene's instance (D18). So scene a's kick under b and c is still processed by scene a's drum bus, and its glue is computed on whatever is actually going through that bus at that moment.
- Restore the FX chain from the blob (pluginId + base64 state), bus volume, mute and solo.
- **Duck** (the `DuckerPlugin` gain-shaper driven by kick onsets):
  - Recompute onsets in *arrangement time* from the kick-role layers that are **actually audible** at each moment, including guest kicks.
  - Otherwise the bass ducks to a kick that isn't playing (or misses a guest kick), or ducks out of phase once an instance starts at a new time.
- **WOB / Motion:** phase-align the LFO to instance starts, or to the transport bar grid.

**Tempo and meter.** One project BPM. Set per-instance time signatures (from each host scene) in the Arrangement Edit's tempo sequence, so the bar grid, Duck and WOB line up.

**Integration.**
- **Rule engine:** the arrangement becomes a third playback owner. Starting it stops loop-a and loop-b, and the other way round. Cross-deck effects stay inside `PlaybackRuleEngine`.
- **Render lock:** arrangement playback refuses to start while any lock is held (8 kinds today), and the lock's `DeckController` also stops the arrangement.
- **Sandbox:** verify that out-of-process plugin hosting (`SAS_PLUGIN_SANDBOX`, default ON) can host plugins that belong to a **second Edit**. This is the biggest technical unknown and must be answered in Phase 0.

---

## 7. Planner (TypeScript): contract → `EngineTimelinePlan`

Port the **geometry** of the cloud compiler (`sas-gateway/app/worker/compiler.py:180-499`) to TypeScript. Two starting points:
- `planArrangementClips` (in the app's Ableton mix exporter, removed in S-591C #268) mirrored its clip geometry, with in-phase partial passes and bar loops.
- The contract's `time.ts` (`computeBlockSpans`) is already a frame-exact mirror.

Output, one entry per layer track:

```ts
{ trackKey: `${scene_id}|${track_id}`, busKey?: `${scene_id}|${plugin_id}`,
  stemPath, clipGainDb, faderDb, pan,
  clips: [{ startSeconds, lengthSeconds, sourceOffsetSeconds, loopLengthSeconds }],
  volumeCurve: [{ seconds, db }] }
```

The plan also carries the bus definitions, a tempo/meter map, instance markers and a Duck onset map.
- Each layer track is placed **once for the whole song**. Its clips cover every run: home runs and guest runs alike.
- Its `busKey` is always the layer's **home** bus (D18).
- A run's `sourceOffsetSeconds` follows the phase rule (§1.3): host-anchored for home layers, run-anchored for guests.

- **No automatic blends or seam hits (D15).** Instances butt-join with hard cuts; smoothness comes only from the fades you place, rendered as the compiler's equal-power curve. The compiler's blend geometry is only needed later, if cloud AI drafts containing blends are adopted (Phase 7).
- **Parity tests:** run the planner on the golden fixtures (`sas-arranger/packages/contract/fixtures/loop-cycle`, `rhythm-cycle`) and assert frame-exact pass geometry against `clips.json`, plus new literal-lowering fixtures (what you paint is exactly what plays).
- **Longer term (recommended).** Move render *planning* into a shared TypeScript package in sas-arranger:
  - The cloud worker executes it with `sas-audio-tool`, called through node exactly as it already calls the brain.
  - The desktop executes it with the Arrangement Edit.
  - One planner means the two mixes can only differ in the parts that are meant to differ: pan, buses, faders.

---

## 8. Final mix and Ableton hand-off

All outputs come from the **Arrangement Edit**, rendered offline:
- **Master WAV** as 32-bit float with no normalization. Loudness target and limiter are explicit master options, off by default: a final mix shouldn't be silently normalized.
- **Bus stems (song length):**
  - One per (panel), summed through its bus chain, with the members' faders and pans baked in.
  - Tracks that aren't on a bus are rendered individually, also with fader and pan baked in.
  - Imported into Ableton at 0 dB and centred, they sum to the master. No remix needed.
- **Optional "editable" stems:** per-layer, song length, pre-bus, imported muted beside their bus stem.
- **Null test:** the sum of the exported stems against the master render must cancel to within about −60 dB. This is a CI-grade assertion on a fixture project.
- The Ableton "mix" import (`arrangement.json`) becomes simple: full-length stems at 0 dB, plus locators. Fades, crescendos and treatments are already in the audio, so the SDK's limits stop mattering. That's no group tracks, no sidechains, no third-party plugins, no clip gain or fades.

This also fixes the scene-export problems found earlier:
- per-stem RMS normalization;
- S&S fader values written onto Ableton's fader scale (about 5 dB off at unity);
- pan removed from the audio;
- bus FX missing;
- muted tracks exported as audible.

---

## 9. Desktop UI — top/bottom layout

**Layout.**
- `WorkstationPage` changes from columns to rows (composition on top, arranger at the bottom).
- The resize hook and handle go vertical: `useDeckColumnResize` → rows, clientY/height, `cursor-row-resize`.
- The old right-deck code in `LoopWorkstation` is already gone; 14 dead `deckId === 'right'` branches remain.
- Tests to update: `useDeckColumnResize.test.ts`, `DeckResizeHandle.test.tsx`, `DeckExpandButton.test.tsx`.
- **No layout persistence exists today.** Adding it is optional, and would mean dropping the test that asserts there is none.

**Top: composition.**
- `LoopWorkstation` is tall and narrow: an accordion of about 15 sections plus the transport. It works in a short pane, but cramped.
- Plan a wide variant: scenes as a left sub-column, the panel rail beside it, and the transport shared with the timeline.

**Bottom: `ArrangerTimeline`.** A new local React component:
- Rows are layers grouped by scene, with scene headers. They are fixed, so there is no vertical drag.
- Columns are bars. Instance blocks sit in a header strip (the instance strip), and the playhead is driven by `arrangement.getPosition`.
- **Scene palette** (a, b, c…) and a **variant library** ("b · breakdown"). Drag either onto the timeline to insert an instance, with a live insertion marker.
- **Instance strip** (header row). Each instance is a block showing its label and a link badge if it's a linked copy.
  - Drag to reorder.
  - Cmd-C/V or Cmd-drag for an independent copy; Alt-drag for a linked copy.
  - Drag the right edge to resize.
  - Delete removes it; multi-select acts on several at once.
  - Target: reorder and drop feel instant, with the engine patch applied in the background (§4).
- **Layer lanes:** every layer of every scene, grouped by home scene. They are fixed and run the full song. Inside **any** instance:
  - click to toggle a layer for the whole instance;
  - paint bars to make a mask;
  - paint straight across instance boundaries (a's kick through b and c);
  - drag lane-edge fade handles;
  - per-lane gain.
  - Home-layer cells show the instance's default (on for a fresh drop). Guest cells start off and are editable.
  - Guest runs are drawn distinctly (outlined, with a "from a" tooltip), so it's obvious where a layer is visiting another scene.
  - Collapsing a scene group hides its lanes, but keeps any guest runs visible as a summary strip.
- Zoom and scroll; loop-this-instance.
- **Starting point:** lift `sas-arranger/packages/web/src/components/ArrangementGrid.tsx` (read-only canvas, 439 lines) and `Waveform.tsx` into a shared CSS-free `packages/ui`. They depend only on the contract plus small pure libs.
  - The web app uses global CSS and a phone-first 860 px column, so don't iframe it into a wide strip.
  - The desktop has no drag-and-drop library; its existing drags are hand-rolled pointer code (SceneBarTrack, PianoRoll). Choose between that and dnd-kit.
- **Other reusable pieces already in the codebase:**
  - `PianoRollEditor` (SDK): a horizontal beat axis with the pure helpers `cellToPx` / `pxToCell`, plus pointer drag to move and resize.
  - `SceneBarTrack.tsx`: bar ticks and draggable loop brackets, with the math in `shared/utils/scene-loop-range.ts` (`barFromClientX`, `clampLoopRangeForDrag`).
  - `ChordProgressionBar.tsx` and `hooks/useDeckBarIndex.ts`: a meter-aware bar grid and the live bar index.
  - `SceneNavigator.tsx`: a legacy *horizontal* row of scene blocks, currently unused.
  - SDK waveform tools: `WaveformView`, `ScrollingWaveform`, `waveform.ts` (`computePeaks`/`drawWaveform`), `OffsetScrubber`, and `TransitionDesigner`'s drag-reorderable columns.
  - `SequencerProgressBar.tsx`, deleted in `44211f04`, is recoverable with `git show 44211f04^:sas-app/src/renderer/components/SequencerProgressBar.tsx`.
- **Libraries in use:** React 18.3, Tailwind 3.4, Vite 5.4, Electron 30. There is no DnD, virtualization or canvas library.
- **Cloud features** (drafts list, AI feedback and edits, duels, ThemeBoard) are **not part of v1** (D15, D16). The desktop arranger is manual. The existing iframe can stay as an optional "Cloud" tab until Phase 7 decides what, if anything, becomes native.

### 9.1 Decision (D8): no embedded remote web view for arranging

**Question asked (2026-09-29).** Is embedding the remote web view still sensible (or is it sunk cost), given that composition and arrangement must interact rapidly?

**Answer: no, not for the arranging surface.** Reasons:
1. **Latency and coupling.** The iframe is deliberately limited to postMessage (no direct connection) and its data lives on the gateway. Every edit would travel postMessage → desktop → engine, or out to the server and back. The target is under 50 ms updates driven by composition changes (§4).
2. **Wrong playback.** The web app plays a server-rendered AAC mixdown. The real mix (bus FX, pan, faders, instant updates) only exists in the local engine. The web view would become a remote-hosted front end for a local real-time engine.
3. **Version drift.** The web app deploys separately from the desktop. Every desktop release would need the remote UI and the `sas-arranger:*` protocol kept in lockstep, a permanent tax on the fastest-changing surface.
4. **Offline.** The arranger would stop working without a network connection.
5. **Wrong shape.** It is a phone-first 860 px column with global CSS, the opposite of a wide bottom timeline strip.
6. **Double auth.** It needs its own token handoff and cover screens on top of the desktop's sign-in.

**Rejected middle path:** bundle the SPA locally and iframe it. That fixes network and drift, but keeps the postMessage bridge, the global CSS and a second React root. Sharing components as a package is simpler.

**What is NOT sunk (reused):**

| Asset | New role |
|---|---|
| `packages/contract` (types, time and loop math, golden fixtures) | Shared dependency of the desktop; replaces the hand-kept mirror. |
| The brain (`packages/generator`: `lowerMatrix`, refresh, remix, duels, fills, alt units) | Stays in the cloud as an optional generator whose output is offered as *proposals*, once it's good (D15). The **manual** path uses the contract package's `applyOps` + `lowerLiteral` over `ArrangementDoc` instead (§1.3-1.3). |
| The gateway (LLM arranging, edit-by-instruction, draft lineage, feedback carry, duels, storage) | A backend service called from desktop main through the existing `upload-client.ts` (`/v1/arranger/*`). |
| Web components `ArrangementGrid.tsx` and `Waveform.tsx` | Lifted into a shared, CSS-free `packages/ui` for the desktop timeline. |
| The web app itself | A standalone browser/phone product: listen, share, duel on the go. It is **not embedded**. |

**Actually written off:** the embed glue only:
- `ArrangerPanel.tsx` (765 lines);
- the `sas-arranger:*` postMessage protocol (`web/src/embed.ts`, `hostProject.ts`, `hostSync.ts`);
- the token handoff and the cover/handshake UI.

These are retired as native panels replace each cloud feature.

**The cloud as a service (Phase 7, optional):**
- Background sync and the phone companion first.
- Later, once good: "Suggest an arrangement" and "Suggest edits" (AI), duels and the theme brief.
- Each returns a *proposal* draft that you can adopt (§5.2 rule 5).
- **Coordination:** review both the desktop host and the web app embed contract before retiring the embed.

---

## 10. Phases

**Phase 0 — Spike (go/no-go).** Engine-only, throwaway branch:
- Second Edit.
- Place looped stems from an existing project.
- One scene's panel bus with a third-party compressor, **in the sandbox**.
- Pan and fader.
- Non-looping play plus offline render.
- Measure CPU, build time and glitches.
- Confirm that both Edits sum to `outputPair` and that the monitor chain still applies.
- **Iteration budget (§4):**
  - Re-render one stem and hot-swap it in under 3 s.
  - Fader, pan and bus-parameter changes propagate in under 50 ms.
  - A lane or fade patch applies while playing without a dropout.
  - Test render isolation: can a stem render without pausing the device?
  - Measure the CPU cost of keeping track insert FX live (§4.2).
- Exit criterion: all of the above works, and the render matches the live playback.

**Phase 1 — Local data foundation (no cloud).**
- Contract package as a real dependency, with its drift fixed.
- **`ArrangementDoc` (§1.3)** in the contract package: types, fractional order keys, `applyOps` for the full op set, and `lowerLiteral` to contract `blocks`, all with golden tests. Also a legacy matrix ↔ document converter.
- **SQLite tables** from §1.3: arrangements, instances, variants, variant layers, ops. That's local truth, with an op log that serves as undo now and as the sync queue later. Multiple arrangements per project.
- "Start arrangement": deterministic seeding (one fresh all-on instance per scene, in order).
- StemResolver.
- "Prepare for arranging", with cyclic steady-state stems.

**Phase 2 — Engine arrangement mode.**
- `ArrangementEditManager`.
- `arrangement.*` batch RPC.
- Clip offset and loop.
- Buses with restored FX.
- Tempo and meter map.
- Rule-engine owner and render lock.
- Output routing and meters.
- **Live mix sync (§4.2).** Fader, pan, mute and bus FX/volume flow both ways through the shared DB and blob, so both Edits apply them instantly. Bus plugin state is synced across the two instances.
- **Incremental stem pipeline (§4.4).** Recipe-hash diffing, per-track re-render, hot-swap, freshness badges, and auto-render on mode switch, play and idle.
- **Structural change handling (§4.3):** track and scene added or deleted, loop length, tempo.

**Phase 3 — Planner.**
- TS port of the compiler's lane geometry: lanes, in-phase passes, user fades as equal-power curves, gains. Hard cuts between instances; no automatic blends or seam hits (D15).
- Guest layers (D18): run-anchored phase via `source_offset_beats`, routing to the home bus, and continuous runs across instance boundaries with no restart or tail cut.
- Parity tests on the golden fixtures, plus literal-lowering fixtures.
- Arrangement-time Duck onsets and WOB phase.
- Local playback of the seeded arrangement.

**Phase 4 — Desktop editing UI.**
- Top/bottom layout.
- `ArrangerTimeline` wired to the §1.3 ops (scene palette, instance drag, drop and reorder, copy and linked copy, resize, layer cells and masks, fades, gains, variant library), with incremental `arrangement.patch`.
- Undo/redo (the op log).
- **Manual only, local only.** This is the first real release.

**Phase 5 — Final mix and export.**
- Master render.
- Bus stems plus optional per-layer stems.
- Null test.
- Simplified Ableton "mix" import.
- Retire the per-stem normalization path.

**Phase 6 — Manual extras and polish.**
- A palette of **user-placed** treatments: fills, stutter, reverse, gap, filter sweeps, tape stop, crash wash, impact, and asset hits and risers. They are never placed automatically; pre-render them locally with the bundled `sas-audio-tool`.
- Exit tails.
- Loop-this-instance.
- Optional: a transition scene as an instance.

**Phase 7 — Cloud sync and the companion app (later, D16).**
- Gateway: compare-and-swap `POST drafts/{id}/ops`, `GET projects/{id}/head`, ops-since, proposal flag, desktop-master upload.
- `ArrangementSyncService`: automatic background push and pull, a worker thread for hashing and upload, rebase-by-ops, desktop wins on collision, status indicator (§5.3).
- sas-arranger web as the phone/web companion: listen to the real mix, light manual edits, share (§5.5).
- Retire the iframe "Cloud" tab and `ArrangerPanel`'s embed glue.
- AI arranging as optional *proposals*, only once the algorithmic arranger is good (D15).

---

## 11. Risks and open questions

| # | Risk / question | Mitigation |
|---|---|---|
| R1 | Can the out-of-process plugin sandbox host bus plugins for a second Edit? | Phase 0 answers it. Fallback: host arrangement bus FX in-process. |
| R2 | The engine assumes a single `m_edit` in many managers. | Keep the arrangement Edit in its own manager and its own RPC namespace, and never reuse the composition managers' globals. |
| R3 | Duck and WOB follow the loop, not the song timeline. | Arrangement-time onsets and LFO phase (§6). Add a test with a section starting at an odd bar. |
| R4 | Tails at loop seams and at lane exits. | Cyclic steady-state stems and exit tails (§3). |
| R5 | Stems are pre-bus but the bus runs live, so the sound depends on the plugin build. | Fine for local. Record plugin versions in the render metadata. |
| R6 | Positional `stem_ref` / `Lnn` identity in the cloud's legacy matrix. | The new model has stable ids throughout (D17); positional ids only appear in the legacy converter. |
| R7 | Ops-engine version drift between the desktop and the gateway (Phase 7). | Pin the contract-package version, and refuse ops sync on mismatch. |
| R8 | `ArrangementDoc`, its ops and the literal lowering are new code. | Put them in the shared contract package with golden tests (including matrix-converter round-trips); both the desktop and the (later) cloud consume the same code. |
| R9 | A crowded top pane (`LoopWorkstation`). | Wide-layout variant (§9). |
| R10 | Scope creep toward a general DAW. | Hold the line: fixed lanes, no free clip placement, no cross-scene layers, no per-clip plugins. |
| R11 | Stem re-renders pause the audio device, so they can't run during playback. | Render when stopped (auto on mode switch, play or idle); investigate render isolation in Phase 0 (§4.4). |
| R12 | Two plugin instances per bus (compose + arrange) drift apart. | One persisted blob is authoritative; sync on parameter change or editor close; one open editor per bus (§4.2). |
| R13 | Identity breaks when tracks are added or deleted mid-arrangement. | Solved by design: sparse overrides keyed by track id, plus the `newLayers` default (D17). |
| R18 | Linked copies surprise users ("I edited one chorus and all of them changed"). | An independent copy is the default for copy-paste; linking is an explicit Alt-drag; a visible link badge; one-click "Make unique". |
| R20 | A guest layer clashes harmonically (a pad from scene a over scene b's chords) or rhythmically (a different meter). | It's the user's manual choice, and that's allowed. Optional hint: flag harmonic guests whose home scene's key or chords differ from the host's, and guests from a different meter. |
| R21 | Bus glue shifts for a guest: its home bus hears a different mix under b than it does in a. | That's intended (D18: the guest conforms to its own scene's mix bus). Documented, and visible because the bus meter follows the arrangement. |
| R19 | Reorder latency in long arrangements (every later instance shifts in time). | The plan diff moves clip positions only; one batched `arrangement.patch` with a single graph restart. Measure in Phase 0/2 (target: under 100 ms). |
| R14 | Tempo changes invalidate everything. | Batch re-render with progress; bars stay put; cache per recipe hash. |
| R15 | A background sync collides with the user's edits or playback. | Ops-only merge with an undo entry; glitch-free engine patch; never takes the render lock; the master upload only when idle and stopped. |
| R16 | Phone and desktop edit the same cell. | Desktop wins, with a visible note (§5.2 rule 4). Collisions should be rare: the phone is a light-edit companion. |
| R17 | Cloud render cost from frequent checkpoints. | Coalesced pushes; server renders only the latest checkpoint after a quiet period; the desktop master replaces the cloud render for listening. |

**Open questions for you:**
1. ~~Is a local-only arranging mode a requirement?~~ **Resolved:** local-only first (D16).
2. ~~Automatic blends, or hard cuts?~~ **Resolved:** manual and literal. Hard cuts, plus the fades you place (D15).
3. Mastering: should the local final mix offer a loudness target and limiter, or stay raw for Ableton or a mastering engineer?
4. Should `audio_tracks` (the stems plugin) join arrangements in v1?
5. When a track is added to a scene, it plays in every variant whose `newLayers` is `'on'` (every fresh drop). Should a variant you've already carved flip to `'off'` automatically, or stay `'on'` until you change it?
6. Should track insert FX be live in arrange mode (instant tweaks, more CPU, tails ring past mutes like a real desk) or baked (re-render one stem; a mute cuts the insert's tail, §1.1)? Phase 0 numbers decide, but what's your preference?
7. Copy-paste default: an **independent copy** (proposed), with linking via Alt-drag. Or the reverse?
8. Should a variant's length be limited to whole scene loops (simpler, always seamless), or allow any bar count (partial last pass, as proposed)?
9. ~~Should a guest layer use its home bus or the host's bus?~~ **Resolved:** its home scene's mix bus (D18).
10. Timing (§1.1): each instance cues its scene from loop bar 1 and guests keep running (proposed). Alternatives: guests lock to the host instance's bar grid, or the literal "every loop runs from song start". The literal version starts scenes mid-loop when loop lengths differ.
---

## 12. Key files (for whoever picks this up)

**Contract (shared ops engine: `ArrangementDoc`, ops, `lowerLiteral` — new) and brain (cloud-only, optional)**
- `sas-arranger/packages/contract/src/{types,time,loops}.ts`
- `sas-arranger/packages/generator/src/{matrix,generate,refresh,duel}.ts`, `cli.ts`

**Cloud renderer**
- `sas-gateway/app/worker/compiler.py`, `render.py`
- `sas-gateway/app/routes/arranger.py`

**App: push and export**
- `sas-app/src/main/services/arranger/{manifest-builder,upload-client}.ts`
- Removed in S-591C (#268, unreachable once the music DB was retired): the push service, the snapshot service and the Ableton mix exporter. The Ableton hand-off is unavailable on Core.

**App: stems, freeze and mix**
- `sas-app/src/main/services/{layer-render-service,track-freeze-service,anchor-mix-service}.ts`
- `plugin-host-mixins/bus.ts`

**Engine**
- `sas-audio-engine/src/{ProjectManager,TrackManager,SceneRenderer,DeckManager,Transport}.cpp`

**UI**
- `sas-app/src/renderer/pages/WorkstationPage.tsx`
- `src/renderer/hooks/useDeckColumnResize.ts`
- `src/renderer/components/{ArrangerPanel,LoopWorkstation}.tsx`
- `sas-arranger/packages/web/src/components/{ArrangementGrid,Waveform}.tsx`

**Existing design**
- `sas-app/docs/arranger-blueprint.md`
- `docs/panel-bus.md`
- `docs/ableton-export.md`

---

## Appendix A. Ableton export today — findings and recommendations (2026-09-28/29)

This came up first: "if I freeze or bounce, won't the synth-bus compressor be applied to each track separately, and what happens to hard-left/centre/right panning?"

### A.1 The audio principle

- **Compressors don't split.** A compressor on a bus reacts to the *combined* level. A loud percussion hit also pushes down the lead and the arp; that shared movement is the "glue". Compressing each track alone gives C(a)+C(b)+C(c) ≠ C(a+b+c).
- The same is true of anything that reacts to the signal: limiters, saturation, gates, transient shapers.
- Processing that doesn't react to the signal gives the same result per track or on the sum: EQ, filters, reverb, delay, fixed gain, pan.
- S&S's **bass Duck** is a gain envelope driven by *kick MIDI* (not audio), so it also splits exactly. But it must follow the arrangement: only duck where the kick actually plays (§6).

### A.2 What happens today (as of 2026-09-29)

**Freeze is correct.** It renders the track's own chain with the fader at unity, pan centred and no bus. The panel bus stays live on top of the frozen track, so S&S playback is unchanged.

**Ableton *scene* export** (`ableton-export-service.ts`):
- Stems are rendered through the track's chain, post-fader, but with **pan forced to centre**.
- Each stem is then **RMS-normalized on its own to −20 dBFS** (flattening the balance) and hard-clamped at −0.3 dBFS.
- The **panel bus is excluded entirely**: compressor, Duck, WOB and bus fader. This is by design (see `panel-bus.md`: "C(a+b) ≠ C(a)+C(b)"). There is no bus stem.
- **Pan and fader travel as metadata.** The extension writes S&S's fader value (the engine's slider scale, 0 dB ≈ 0.741) straight into Ableton's volume (0 dB ≈ 0.85), so it is roughly 5 dB off at unity. Pan goes to Ableton's pan knob, which on stereo tracks is a balance control with a different law.
- **Muted tracks are exported audible.**
- On the Session import path, track names are never set.
- Docs say 44.1 kHz with a natural tail. In reality it's the device rate with no tail.
- The **bus recipe** (`scene.bus[]`) is written but **ignored by the extension**. It is also lossy: no Duck or Motion settings.

**Ableton "mix" (arrangement) export:**
- Bit-honest stems with gain as metadata, no pan, and bus FX not included.
- Fades, crescendos and treatments live only on a muted reference track.

**The Ableton Extensions SDK can't rebuild the bus** (`@ableton-extensions/sdk` 1.0.0-beta.0):

| Can do | Cannot do |
|---|---|
| Set track volume and pan | Create group tracks or return tracks |
| Insert *native* devices with their default preset, and set parameters | Route a sidechain |
| Set sends to existing returns | Load third-party plugins or restore plugin state |
| Warp settings | Set track colour or time signature; clip gain, clip fades or automation |

### A.3 Recommendation ("sounds like S&S" in Ableton, no remix)

1. **Print one stem per panel bus by default.** The panel's tracks summed through the full bus chain, with each track's fader and pan baked in. Unbussed tracks are printed individually, also with fader and pan baked in. In Ableton everything sits at 0 dB and centre, and the stems sum to the S&S mix.
2. **Bake pan into the audio.** Exact S&S pan law, nothing to translate. Keep the original pan value in the track name or notes.
3. **Keep relative levels.** No per-stem normalization: one shared safety trim, or 32-bit float with no clamp (the arranger push's bit-honest approach). With faders baked in, the fader-scale bug disappears.
4. **Optional editable versions.** Pre-bus per-track stems (fader and pan baked in) imported muted next to each bus stem, plus a note describing the bus compressor, so you can rebuild the glue on an Ableton group if you choose to remix.
5. **Null test.** The sum of the exported stems against a full render must cancel to near-silence (CI assertion).
6. **Small fixes along the way.** Skip or mute muted tracks; set track names on the scene import; correct the sample-rate and tail docs.

**Rejected:** rendering each track through a compressor keyed by the full bus. It's fragile with third-party plugins.

**Relationship to the arranger:** if the local arranger is built, §8 produces all of this at *song length* from the Arrangement Edit. If it isn't, items 1-6 applied to the per-scene export are the worthwhile fallback (§0).

---

## Appendix B. Related work already shipped, and how this plan evolved

**Shipped 2026-09-28 (commit `44211f04`): one stereo output.** This is a prerequisite the plan relies on.
- The headphones/main (cue/main) split and the Solo/Performance playback mode are gone, in the app and in the engine.
- Everything plays on one routing `outputPair`. The Arrangement Edit routes to that same pair (§6).
- Deck exclusivity is always symmetric. The arrangement becomes a third playback owner under the same rule engine (§6).
- The legacy LOOP-B PerformanceStack UI was retired. The `performance_nodes` order data remains, and can seed "Start arrangement" (§1.3).
- The same commit mirrored SDK 3.20.0's optional `AgentSkillManifest.rootDir` / `skillMdPath`.

**How the plan evolved (2026-09-28/29)**, so later readers see why each decision exists:
1. **Ableton export worries** (bus compression per track, panning) led to the findings and recommendation in Appendix A.
2. **"Is an arrangement view possible, or do we stay a sections tool?"** Yes: a second, non-looping arrangement Edit of frozen stems (§0, §2).
3. **The local mix must include panel-bus FX and real pan,** unlike the cloud's centred, bus-less render (D1, D2).
4. **Performance is critical for final mixes:** no soft synths, no loading between instances, offline final render (D3, D4).
5. **Top/bottom layout,** because arranging is horizontal (D10).
6. **Iteration is the real workflow** (compose 60% → arrange → tweak → re-arrange), and it must sync perfectly and update quickly (D6, §4).
7. **Is embedding the remote web view sunk cost?** Not for arranging (D8, §9.1).
8. **Where the truth lives:** local, with a never-overwritten, automatic background sync (D11, D12, D14). The cloud arranger becomes an optional mobile companion (D13).
9. **Arranging is manual.** The algorithmic arranger isn't good yet, so start with what works (D15). Local-only first (D16).
10. **Drag, drop and reorder scene instances** (`a b b a c b b c`). A fresh drop is all tracks; copy-paste carries the arrangement. This led to the instances + variants model (D17).
11. **A kick from scene a across instances of b and c,** in its own lane and through its own scene's mix bus (D18).
12. **The mental model:** all scenes play at once, arranging is muting, and each bus's FX only hear that bus's unmuted channels. This is conceptual, not an implementation (D19).

---

## Appendix C. Other findings from the research (2026-09-28/29)

Not part of the plan's scope, but found along the way and worth fixing or knowing:

| # | Finding | Where | Status |
|---|---|---|---|
| F1 | **`export_arrangement` / `audio:exportArrangement` probably drifts off the grid.** It concatenates whole-scene renders that carry tails (1.0 s cached, 2.0 s fresh), so every section is longer than its musical length. | `src/main/services/arrangement-export-service.ts:109-184` (`:154`) | Likely bug, unverified. **Retired in S-062**: the tool, the service and the IPC were removed; the local arrangement exports through `arrangement_export` (§8). |
| F2 | **A freeze may apply an Animate fade twice.** The fade is Volume & Pan automation, so it gets baked into the freeze stem and then applied again live. That's the same reason transition scenes refuse to freeze, but normal scenes have no guard. | `track-freeze-service.ts` (render `:1194-1216`); `TrackManager.cpp:755-785` | Unverified. Worth a test. |
| F3 | **The Ableton extension's bundle types have drifted** from the app's: no `bus`, no `timeSignature`. | `sas-ableton-extension/src/bundle-types.ts:46-54` vs `sas-app/src/shared/types/ableton-export.types.ts` | Drift. |
| F4 | **The app's arranger-contract mirror lacks fields,** including `mix.stem_pan`, `section_handle`, `scene_name`, `seam_label`, `bed_request`/`bed`, `generated_refs` and `stem_refs[].layer_kind`. The Ableton *mix* export therefore ignores pan. Meanwhile the contract *package* lacks `SectionLane.exit_bar` / `fade_out_beats`, which only the mirror has. | `sas-app/src/shared/types/arrangement-contract.types.ts`; `sas-arranger/packages/contract/src/types.ts` | Fixed by Phase 1: one shared package (§5.4). |
| F5 | **`npm run test:engine` spawns `sas-audio-engine/build/sas-audio-engine`,** not the staged `build-arm64` binary, and that binary was stale since Aug 16. Refresh it with `cmake --build ../sas-audio-engine/build --target sas-audio-engine`, whose POST_BUILD also copies the result into resources. | `src/__tests__/integration/audio-engine/engine-test-client.ts:18-25` | Gotcha, found while verifying `44211f04`. |
| F6 | **The extension never sets warp mode.** The docs say "Beats-warp", but the code uses Live's default. Audio clips aren't trimmed to `lengthBeats`, and the extension README is stale (handoff folder, Session-only). | `sas-ableton-extension/src/plan-arrangement.ts:6-8`; `extension.ts`; `README.md:62-71` | Minor. |
| F7 | **Gateway `drafts.generator_version` is always `'flat-0.1.0'`.** | gateway `drafts` table | A known bug (task S-014). |
| F8 | **A multi-stem, in-RAM `SimpleLoopPlayer` would scale poorly**: about 12 MB per 16-bar stereo stem at 48 kHz. That's one more reason the arrangement uses engine clips, which stream from disk, in a second Edit (§2). | `SimpleLoopPlayer.cpp` | Design input. |
| F9 | **`TrackManager::addAudioClip` calls `restartPlayback()` on every add**, which is costly for hundreds of clips. That's why the plan needs a batched `arrangement.build` / `patch` (§6). | `TrackManager.cpp:1077-1165` (`:1158-1162`) | Design input. |
| F10 | **`audio.applyRoutingConfig` routes only the main Edit's tracks.** The Arrangement Edit needs its own routing to `outputPair` (§6). | `IPCServer.cpp` (`audio.applyRoutingConfig`) | Design input. |

