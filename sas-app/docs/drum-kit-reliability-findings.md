# Drum-kit load reliability — findings & fix plan

**Case study:** project `technology-house` (`2a253bf4-5d75-4792-a879-c43b6d13c3a2`),
scene `dark fun` (`af85d507-38be-4171-9ab8-766c0bc065e9`). User reported: "the drum
samples are clearly not what I would have chosen … the drums sound like a high-pass
filter has been applied."

**Date:** 2026-06-20. **Branch:** `new-bridge`.

---

## TL;DR

- **Save/load is NOT broken.** The drums that loaded are byte-for-byte the drums that
  were saved. This was proven two independent ways (see Evidence). The "I can't trust
  save/load" fear is disproven for this case.
- The real defects are about **how drum samples are *selected* and *persisted*,** not
  about load determinism. Three verified issues below, ranked.
- The audible "high-pass" symptom is **most likely** the selected kicks being pure-sub /
  no-click samples that are inaudible on the current monitoring path — but this is a
  **hypothesis, not yet confirmed by rendering/listening.** See "Open question."

---

## Resolution (2026-06-20)

| Issue | Decision | What shipped |
|---|---|---|
| **1b** variant pollution | **Fixed** | `kit-resolver.ts` now drops `_vNNN` tempo variants from the scan (`DRUM_VARIANT_RE = /_v\d+\.wav$/iu`), so they never reach a role pool or role discovery. Measured: 5764/10359 (55%) of stock drum samples were variants; the `kick`/`808`/`tom-*`/`sub-drop` folders were 50–85% variants. Every affected role still has 150+ base samples, so no role is emptied. 2 resolver tests added; drum dist rebuilt. |
| **2** agent skips restore key | **Fixed** | The `track:<dbId>:samplePath` scene-data write moved **into `setTrackDrumKit`** (`plugin-host-mixins/instrument.ts`), the single choke point both the UI panel and the agent (`generate_drums` / `shuffle_drum_sample`) already call. Stores the original (un-re-rooted) path, scoped to the track's own `scene_id`. The asymmetry can't recur. 2 tests added. |
| **1a** quality-blind random pick | **Not fixed (deliberate)** | The "degenerate kick" quality filter is speculative: the doc's own "high-pass" symptom is unconfirmed AND pack-wide (so a spectral filter might empty the kick pool rather than help). No clear, safe deterministic fix — left as an open hypothesis below. |
| **3** three sources of truth + cloud-sync | **Mostly subsumed by #2; cloud-sync intentionally out of scope** | Fixing #2 removes the one way the three representations actually drifted (agent vs panel). Google-Drive/cloud-sync is treated as a transparent backup per the owner's instruction — no backup-boundary code change. The full "one source of truth" refactor is a larger architectural change, not warranted by this case. |

---

## Evidence (so we don't re-investigate)

- **Exact restore:** `output.log:76155–76729` shows every drum track restored to its
  saved path via `setSamplerSingleSound` (e.g. `kick-1bad7136_v129.wav on 1086`).
- **No re-pick on load:** no `generate_drums` / `shuffle_drum_sample` fired during load
  (pure restore).
- **Choices stable for a week:** the `plugin_data` `track:<id>:samplePath` rows for this
  scene have `updated_at` of **2026-06-12/13** — not touched since. Nothing overwrote
  them between save and this load.
- **Files present:** all 8 saved sample paths exist on disk under
  `<userData>/sample-packs/drums/<role>/`.
- **No FX / no pitch-up:** drum tracks have no FX (`fx_preset_data` null), saved
  `muted=0/soloed=0`; MIDI notes are all `pitch=60` and the sampler maps note 60 to
  native pitch (`PluginManager.cpp:1101` `setSoundParams(0,60,0,127)`). So no filter and
  no octave-shift in the path.
- **Kicks measured (sas-audio-tool + Goertzel):** the loaded kicks are ~93–99% energy
  below 100 Hz and ~0% above 1 kHz — pure sub, no beater click. Sampling 8 of the pack's
  kicks showed this is **pack-wide**, not specific to the chosen ones.
- **Scene tempo = 126 BPM**, but the saved kicks are the `_v129` and `_v133`
  tempo-stretched variants (mismatched, and disagree with each other).

---

## Issue 1 — Random, quality-blind drum selection + variant pollution

**Severity:** high (user-facing — this is the "not what I would have chosen").
**Status:** confirmed in source.

### 1a. Selection is uniform-random with no quality awareness
`createKitResolver().pick()` buckets every `.wav` in a role folder and picks
`filtered[Math.floor(rng() * filtered.length)]`
(`sas-drum-plugin/src/kit-resolver.ts:259`). With a `query` it can bias toward a
StableAudio-sidecar match (`kit-resolver.ts:240–257`), but absent sidecars/overlap it's
pure random. There is **no** filter for "usable" kicks — e.g. the pack's kicks are
pure-sub with no transient click, so a random pick yields a kit that sounds absent on
normal monitors. The user never chose these; the resolver did.

### 1b. `_vNNN` tempo-stretched variants pollute the one-shot pool
The folder scan (`kit-resolver.ts:177–194`) lists **all** `.wav` recursively and buckets
by parent folder, so `kick-1bad7136_v128.wav … _v133.wav` sit in the same `kick` pool as
the base `kick-1bad7136.wav` and are equally pickable. Drum one-shots trigger at **native
pitch on every note** (`sas-drum-plugin/src/drum-system-prompt.ts:6–10`), so tempo
variants serve **no purpose** for drum triggering — they belong to the loop/tempo system.
Result: a drum track can get a time-stretched variant (`_v129`/`_v133`) with no benefit.

> Note: in THIS case the variant was *not* the cause of the thin sound — the `_v129`
> kick measured ~identical sub content to the base. 1b is a correctness/cleanliness bug,
> not the thinness cause. Keep 1a and 1b distinct when fixing.

### Proposed fix
- In `kit-resolver.ts`, **exclude `_vNNN` variants** from the drum one-shot pool (regex
  `/_v\d+\.wav$/i`), OR confirm with the pack generator whether variants should ship in
  drum role folders at all (they likely should not).
- Optionally bias selection away from degenerate kicks (e.g. require some energy above
  ~1 kHz, or surface an audition/redraw affordance) so "kick" picks have an audible
  transient.
- Add a resolver unit test: given a folder with base + `_vNNN`, `pick()` never returns a
  variant.

---

## Issue 2 — Agent drum paths don't write the panel's restore key

**Severity:** medium (latent; didn't bite this project, will bite agent-built kits across
machines / pack relocation).
**Status:** confirmed in source.

The UI panel persists the restore key explicitly
(`sas-drum-plugin/DrumGeneratorPanel.tsx:1069` → `host.setSceneData(scene,
'track:<dbId>:samplePath', path)`), and the restore reads exactly that key
(`DrumGeneratorPanel.tsx:374` → re-arms via `setTrackDrumKit`, applying
`reRootSamplePath`).

The **agent** handlers `generate_drums` and `shuffle_drum_sample`
(`sas-app/src/main/services/plugin-skill-handlers.ts:306` and `:432`) call only
`host.setTrackDrumKit(...)`. `setTrackDrumKit`
(`sas-app/src/main/services/plugin-host-mixins/instrument.ts:249–299`) sets the engine,
stamps the `tracks` row (`instrument_name`), and `scheduleProjectSave` — but **never
writes the `plugin_data` `samplePath` key.**

### Why it's only "latent"
The engine's Edit (`.sasproj`) **also** stores each sampler's sound path
(verified: 18 sampler instances, kick paths present in the edit). So on the **same
machine** an agent-built kit usually still reloads from the engine edit. The gap bites
when:
- the project moves to another machine or the pack is relocated — the panel's
  `reRootSamplePath` repair only runs for tracks that have the `plugin_data` key, so an
  agent-only track can't be repaired and goes silent; and
- the panel UI's state/display keys off `plugin_data`.

### Proposed fix
- Make the agent path write the same key the panel does: after `setTrackDrumKit`, call
  `host.setSceneData(sceneId, 'track:<dbId>:samplePath', picked)` in both
  `plugin-skill-handlers.ts:306` and `:432`. Better: move the `setSceneData` write
  **into `setTrackDrumKit`** so every caller (panel, agent, future) persists identically
  and the asymmetry can't recur.
- Add a test asserting `generate_drums` / `shuffle_drum_sample` leave a `samplePath`
  scene-data row.

---

## Issue 3 — Drum sample path lives in three places (drift + cloud-sync risk)

**Severity:** medium (architectural hardening).
**Status:** confirmed.

The same fact — "which sample is on this track" — is stored in **three** places:
1. the engine's Edit `.sasproj` (sampler plugin state, absolute path),
2. `plugin_data` `track:<id>:samplePath` (panel restore key + re-root source),
3. the `tracks` row `instrument_name` (display).

They can drift (issue 2 is one way they already do). Compounding it, this project has
**three on-disk representations** in different locations:
- user document: `~/Desktop/SignalsAndSorcery-Album/120-130/technology-house.sas`
  (likely the Google-Cloud-synced folder),
- live DB: `<userData>/sas-music-engine.db` (449 MB),
- engine edit: `<userData>/projects/1a563380-….sasproj`.

The drum **samples** live in `<userData>/sample-packs/drums/…`, **not** in the Desktop
folder — so syncing the Desktop `.sas` cannot change which samples load (and did not here).

### Risk to flag
If a backup/cloud-sync agent is pointed at the whole `<userData>/signals-and-sorcery`
dir, it can corrupt the 449 MB SQLite DB or a `.sasproj` **mid-write** (lock/replace
races). Keep cloud backup scoped to the Desktop documents, not `userData`.

### Proposed direction
- Pick **one** source of truth for the drum sample (prefer `plugin_data`, with the
  engine edit as a derived cache), and make restore reconcile from it.
- Document the safe backup boundary (Desktop documents only); consider an app-managed
  export/backup that snapshots DB + edit atomically instead of relying on folder sync.

---

## Open question — is the "high-pass" a bug or monitoring + selection?

Not yet confirmed. Everything in the signal path checks out (correct samples, no FX, no
pitch-shift), and the kicks are genuinely deep-sub files. The leading explanation is that
the randomly-selected pure-sub/no-click kicks are inaudible on the Out 3+4 monitoring
path, so the kit *sounds* high-passed. **To confirm:**
- quick: solo one kick track on headphones / a sub-capable monitor — if the 50 Hz thump
  is there, it's selection + monitoring (issue 1), not a playback bug; or
- thorough: render `dark fun` offline and measure the mixed-output spectrum.

If the render shows the sub is missing from the actual output, there's a fourth
(playback) bug to open; if present, issue 1 is the whole story.

---

## Key files

| File | Role |
|---|---|
| `sas-drum-plugin/src/kit-resolver.ts` | random/semantic sample pick (issue 1) |
| `sas-drum-plugin/DrumGeneratorPanel.tsx` | persist (`:1069`) + restore (`:319–409`) |
| `sas-app/src/main/services/plugin-skill-handlers.ts` | agent `generate_drums`/`shuffle` (`:306`, `:432`) — missing scene-data write (issue 2) |
| `sas-app/src/main/services/plugin-host-mixins/instrument.ts` | `setTrackDrumKit` (`:249`), `reRootSamplePath` (`:27`) |
| `sas-audio-engine/src/PluginManager.cpp` | `setSamplerSingleSound` (`:1071`), root note (`:1101`) |
