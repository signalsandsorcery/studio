# S-010: Drum loops in the cloud arranger

**Status:** plan approved (D-009, 2026-09-26). **S1, the arranger slice, is BUILT and uncommitted** (§ 7). S2 (sas-engine), S3 (sas-app), S4 (sas-gateway) and S5 (extension) are pending mgmt's dispatch.
**Date:** 2026-09-26.
**Owner:** sas-arranger. Coordinate cross-component changes with the affected maintainers.
**Builds on:** brain-0.19.0 (`loop` treatment, uncommitted and undeployed). S-010 lands as its own commit set after 0.19.0 is committed, so the two diffs stay separable.
**Depends on:** S-009 (fixing the import-side fit) and S-011 (fixing the 120 ms `time-stretch` lag). Both are needed before the grid features in this plan can be trusted (see § 6).

Steve, verbatim:

> "the loops will need to be exported to the sas-arranger and the sas-arranger will need to factor in drum loops into its
> arrangement .. this might require some audio anyalisis because if a loop is the rynthmic foundation of the arrangment it
> must be appropriately present. If its just a sound FX on the downbeat then its probably less important ... I would image
> we can determine the power of the beat just from looking to the wave form ... but either way when syncing the track to
> the cloud it must be factored into the upload and arrangement"

## 0. Summary

- **Today:** a loops-plugin track does reach the cloud as its own stem. It carries **no semantics**: `role: null` and `family: null`, hard-coded for `sample_tracks`. The brain therefore files it with lead/fx/unknown layers (bucket 3), not with drums. As a result the loop:
  - enters late in builds;
  - can be thinned away;
  - crossfades out at seams instead of holding;
  - is fed into the "no-drum" AI seam bed;
  - never feeds a drum fill;
  - never counts as the scene's kick.

  Ableton export recreates it correctly, because export is role-agnostic.
- **The signal:** a spike on Steve's 135 Splice loops shows that simple waveform features separate the four classes cleanly on a *known* grid. We already know the bpm, the meter and the bars, so no beat tracking is needed.
  - The key feature is **low-band (30–150 Hz) energy share**. It is strongly bimodal: loops with a kick sit at 0.4–0.9, loops without one at 0.00–0.03.
  - A draft classifier gives 61 foundation, 48 groove-top, 20 perc-texture and 6 fx-accent.
- **Where to compute it:** on the **desktop at freeze/push**, using a new `sas-audio-tool rhythm` subcommand. Results are cached beside `lufs_i`/`peak_db` in `layer_stems` and ride the bundle/0 manifest as `stems[].rhythm`.
  - The **brain** turns the features into a class and a 0–1 strength. It stamps that result on the contract's `stem_refs`, so threshold tuning is a gateway deploy and never an app release.
  - Gateway-side analysis loses on architecture: nothing on the gateway reads stem audio at seal, and the first brain pass runs *inside* the HTTP request that seals the bundle.
- **Brain rules, brain-0.20.0:**
  - A **foundation** loop gets a floor: it (or a kick) must play through every main section, and may only rest in intros, breakdowns, bridges and outros.
  - **Tops** and **perc** join the drum family: they hold at seams, can be rolled, and are excluded from the AI bed.
  - **fx-accent** loops are punctuation that leans toward section arrivals, the mirror image of drum fills.
  - Projects without rhythm data keep byte-identical output.
- **Contract moves** ripple to app:contract-mirror, gateway (validation and Python fallbacks; the compiler is unchanged) and ext:plan-arrangement (verify only). There is also a new engine surface, `tool:cli rhythm`.

---

## 1. The cycle today (verified read-only, 2026-09-26)

| Stage | What happens to a loops-plugin track | Where |
|---|---|---|
| **Placement** | `LoopsPanel.handleAddSample` fits the loop, then calls `host.createSampleTrack(sampleId)` with **no role**. The row lives in `sample_tracks`, which has no `role`, `layer_family` or `plugin_id` columns. | sas-loops-plugin `LoopsPanel.tsx:430-487`; sas-app `sample-library-service.ts:436-460`; mig 026 |
| **Freeze & Push** | The track **is** rendered and pushed as its own layer. `LayerRenderService.loadSceneTracks` takes the union of `tracks` (synth) and `sample_tracks` (sample). Nothing filters by MIDI vs audio, plugin or role; only muted tracks are skipped. | `layer-render-service.ts:443-484`; `push-service.ts:390-394` |
| **Stem metadata** | Hard-coded as `NULL AS role, NULL AS layer_family` for sample tracks. A test asserts this: "Sample tracks have no role columns — null travels honestly". `samples.category` (drums, perc, fx, bass, …; guessed from the path at ingest) exists but is **unused**. There are no plugin_data tags, and `LayerStem.trackKind` is available but ignored. | `push-service.ts:291-297`; `__tests__/arranger-push-service.test.ts:230-234`; `sample-ingestion-service.ts:106-128` |
| **Gateway ingest/seal** | The manifest is stored verbatim in `bundles.manifest` (JSONB). `validate_manifest` is hand-rolled and permissive, so unknown keys are fine. Nothing reads stem audio. Seal is synchronous and immediately runs the brain in the API process (`_auto_draft_after_seal`). | `bundle_service.py:284-362`; `contract.py:64-186`; `routes/arranger.py:150-193` |
| **Brain** | `normalizeRole(null)` returns null, so the stem lands in **bucket 3** (`DEFAULT_BUCKET`, "lead/arp/vocals/atmospheres/fx/unknown"). Its handle becomes `layer<n>`, and `isHarmonicStem` is false (see below). | `theory.ts:16,62-66`; `labels.ts handleBase` |
| **Compiler / render** | Role-agnostic. The stem becomes trim-range clips plus a mix input, so the loop **renders**. | `compiler.py:217-306` |
| **Ableton export** | Generic: one Live track per `stem_ref` and clips from lanes. The only special case is `asset_kind`, so the loop **is recreated** as plain audio clips. The Live extension has no role branching either. | `ableton-mix-export-service.ts:154-419` (asset skip `:163-166`); `sas-ableton-extension/src/plan-arrangement.ts` |
| **Groove digest / auto-pin** | Reads MIDI only (`FROM tracks … midi_data`). Loops are invisible to MIDI drum and bass generation. | `generation-context-service.ts:231-252`; `groove-digest.ts`; `generation-context-priority.ts:137-190` |

**Answer to Q1:**
- The loop **is** a layer (stem plus metadata).
- It carries **raw `role: null`, `family: null`**. `sample_tracks` has no role column, so `normalizePluginRole` is never involved.
- The brain treats it as **bucket-3 "other/color"**; it is not dropped.
- The Ableton export recreates it.

Consequences in the brain, each verified in source:

1. **Matrix prompt.** The row reads `L05 layer1 "<track display name>"`. Only the display name hints that it is a drum loop. The rule "keep at least one drums-family layer AND a bass layer through high-energy sections" is prompt-only, is never enforced, and cannot see the loop (`matrix.ts:434-436`).
2. **Empty-tile repair** won't use it as the floor (`matrix.ts:1115`).
3. **Handoff seams.** A non-groove layer crossfades **out** over the 4-bar blend instead of holding to the bar line. It is never stutter-rolled (`blocks.ts:108-117`).
4. **Hybrid AI seams.** The loop is **omitted** from the blend lanes. It is also **not** in `exclude_refs`, because only bucket 0 is excluded. So the "no-drum" bed is conditioned on a drum loop (`generate.ts:526`, `matrix.ts:1636-1644`).
5. **Seam hits.** The loop is never the `fill_roll16` source (`blocks.ts:188`).
6. **Scene profile.** When the loop carries the only kick, `hasKick` is false and scene energy is under-rated (`profile.ts:18-45`).
7. **Procedural entries.**
   - `ladder` brings bucket 3 in on the last pass.
   - `half_entry` brings it in at the midpoint.
   - `thin` may drop it: "never the groove foundation" guards bucket ≥2 only (`blocks.ts:430-471`).
8. **`loop` treatment.** A null role/family is non-harmonic, so the loop loops independently. This is already correct.

## 2. The rhythmic-importance signal

### 2.1 Spike evidence

This was run on all 135 WAVs under `~/Desktop/SignalsAndSorcery-SpliceBounces/*/loops/`, read-only, using numpy in a scratchpad.
- The bpm comes from the bounce filename, the meter is assumed to be 4/4, and bar 1 is taken as the file start.
- These are *raw* files, not frozen stems. The frozen stems are grid-exact, which only makes the real case easier.

| Class (draft) | n | Typical features | Examples |
|---|---|---|---|
| **foundation** | 61 | `low_share` 0.3–0.9; `kick_downbeat` ≥0.5; density 0.5–4 onsets/beat; regular | `DSC_HWD_100_drum_loop_flash_tight` (low 0.85, kick1 1.0); `NH_DRP_170_kick_snare_candles` (0.79, 1.0) |
| **groove_top** | 48 | `low_share` ≤0.03; density ≥1.5; ≥80% of onsets on the 16th grid; regularity ≥0.75 | `jc_sr_130_drum_loop_lonely_ride_2` (low 0.01, 3.6/beat); `SO_DUB_130_hh_loop_16ths_up`; `CAP_85_…_no_kick` |
| **perc_texture** | 20 | no low band; sparse or irregular; lower activity | `xpfp_drum_100_entrol_perc` (1.0/beat, activity 0.38); `OLIVER_110_clap_loop_disco_wet` |
| **fx_accent** | 6 | energy concentrated in 1–2 beats (normalised concentration ≥0.55), or activity <0.2 | `KVIP_Fngr_Cyms` (density 0.06, concentration 0.93); `MEDASIN_percussion_fx_loop_transition` (0.74); `SS_SL_138_…_cerise` (activity 0.12); `ELX_TJ_percussion_revere_fill` |

**Discriminators:**
- **Kick:** `low_share` is almost binary between loops with and without a kick. `kick_downbeat` confirms a kick on beat 1.
- **fx accent vs groove:** concentration plus activity separate these ("one hit on the downbeat, then silence").
- **Top vs perc:** density, grid alignment and bar-to-bar regularity separate these.

**Musically debatable, and Steve's call (§ 5):**
- Hand percussion with bass strokes (tabla, cajon, udu, talking drum) has real low-band energy, so it classifies as **foundation**.
- Loops named "drum_loop" that have no low end classify as **groove_top**, which is correct by waveform.

### 2.2 Feature set `rf-1`

Features are computed per stem on the known grid: project bpm, the scene's qn-per-bar, and the scene's bars. The frozen stem starts on bar 1's downbeat. The full definitions are in Appendix A.

| Feature | Meaning |
|---|---|
| `low_share` | 30–150 Hz energy / total energy (kick presence) |
| `kick_downbeat` | fraction of bars with a low-band hit (≥ ~9 dB over the loop's median low level) within 80 ms after beat 1 |
| `kick_beats` | the same test on every beat (four-on-the-floor vs a lone downbeat kick) |
| `onset_density` | onsets per beat (adaptive spectral-flux peaks, 30 ms minimum gap, window-**centre** times) |
| `grid_16` | share of onsets within 30 ms of a 16th-note grid point (pulse clarity); `grid_8` and `grid_beat` are the same at coarser levels |
| `regularity` | mean pairwise cosine similarity of per-bar 16-slot onset-strength vectors (a groove repeats) |
| `activity` | share of 16th slots within 30 dB of the loudest slot (sustained vs one-shot) |
| `concentration` | energy share of the loudest 2 beats, normalised against the uniform share: `(top2 − 2/beats)/(1 − 2/beats)` |
| `downbeat_share` | energy share of the loop's beat 1 |
| `tonal` | 1 − mean spectral flatness over 150 Hz–4 kHz (pitched-material guard) |
| `rms_dbfs`, `crest_db` | level and peakiness |

### 2.3 Classification (in the brain: `generator/src/rhythm.ts`, pure)

This is the draft from the spike, as built in S1 (`RHYTHM_THRESHOLDS`). Thresholds get **one ear-calibration pass** before they freeze (§ 5, Q6).

```
if concentration ≥ 0.55 or (activity < 0.20 and onset_density < 0.75)  → fx_accent
elif low_share ≥ 0.10 and kick_downbeat ≥ 0.5                          → foundation   (kick = true)
elif onset_density ≥ 1.5 and regularity ≥ 0.75                         → groove_top
else                                                                   → perc_texture
```

**Built vs planned:** the top rule no longer tests `grid_16 ≥ 0.80`. Once the reference used exact onset times, that test sent swung and latin hat/perc grooves to perc_texture; examples are the lo-fi "no kick" loop, guaguanco and talking drum. A groove top is dense *and repeating*, and a straight grid is not required. On the reference features the counts are **61 foundation / 52 groove_top / 16 perc_texture / 6 fx_accent**. `grid_*` stays in rf-1 as a measured feature.

Strength (0–1) is a rank *within* the arrangement, with class ceilings so a top can never outrank a solid beat:
- **foundation:** `0.35·min(1, low_share/0.6) + 0.25·kick_downbeat + 0.20·max(0, regularity) + 0.20·activity`
- **groove_top:** `0.7 · (0.4·min(1, density/4) + 0.3·regularity + 0.3·activity)`
- **perc_texture:** `0.5 · (0.5·min(1, density/4) + 0.5·activity)`
- **fx_accent:** `min(0.5, 0.3 + 0.4·downbeat_share)`

**When a stem is classified (as built):** only when it is *known* to be non-pitched, meaning `family === 'neutral'` or a drum-family role (kicks, snares, hats, perc, cymbals, drums). Harmonic stems, fills and assets are never classified.

**The `tonal` guard was dropped (built vs planned).** On calibration, drum loops measured median 0.86 but up to 1.0 (tuned finger cymbals). Pitched one-shots measured median 0.99 but down to 0.87 (vocal, bells, FM lead, strings). At a 0.95 cut, 6 of 78 pitched samples got in, and a melodic arp admitted as a "top" would break harmonic holds. So `tonal` is diagnostic only, and stems with an unknown family stay unclassified (legacy behaviour). This makes the desktop's family tag load-bearing: see § 6 (25 of Steve's 135 loops).

### 2.4 Where to compute it: desktop at freeze, via a new `sas-audio-tool rhythm` (recommended)

| | **Desktop at freeze** (recommended) | Gateway at seal |
|---|---|---|
| Access to the audio | Local `layer_stems` files, already hashed and loudness-measured at push (`push-service.ts:465-483`) | In Tigris. Only the **worker** downloads it (`render.ensure_blobs`); the API process that seals the bundle and runs the first brain pass has no audio. |
| Timing | Before the manifest is built, so **every** brain mode in both processes sees the data (generate, matrix, edit, refresh, duels) | Seal is synchronous and runs the brain at once. This would need a new async job plus a two-phase draft, or stem downloads inside the HTTP request. |
| Storage | `bundles.manifest` JSONB verbatim; the validator is permissive, so **no gateway migration** | A new table plus migration, plumbed into every brain call site |
| Determinism | Numbers are frozen in the manifest and covered by `bundle_hash` | Recomputed server-side, with drift across numpy versions |
| Precedent | Exactly `lufs_i`/`peak_db`: `sas-audio-tool loudness` at push, cached in `layer_stems` (mig 079) | none |
| WAV robustness | dr_wav handles EXTENSIBLE and float (S-009 found that the TS WAV code does not) | numpy `_read_wav` handles integer PCM only |
| Cost | App change (Steve's dev app: a restart) plus a native rebuild (mac arm64 and win x64) | No app release |
| Old bundles | Need a re-push (cheap: cached per stem sha) | Would be covered |

**Why a new subcommand, not composing existing ones.**
- `onset` gives onset times, but they are frame-start (up to ~23–46 ms early per the audit, UNVERIFIED) and there are no bands.
- `analyze` gives bpm only, and that value is unreliable on drum loops.
- `loudness` is K-weighted, which distorts a low-band share.
- `filter` is file→file only.
- Composing these would take 3+ spawns and temp files per stem, and still have no per-slot energy.
- The tool already has the pieces: an FFT (`signalsmith-linear`), spectral flux (duplicated in `cmd_analyze`/`cmd_onset`, to be factored into one DSP helper) and RBJ biquads.

This follows "reuse bundled binaries": one binary, no new dependencies, and it is Linux-CI-built should the gateway ever want a server-side backfill.

**Caching and versioning:**
- **Extractor:** `sas-audio-tool rhythm --input <wav> --bpm <project bpm> --qn-per-bar <n> --bars <scene bars>` emits one JSON line, `{type:"rhythm", success, v:"rf-1", …features}`, rounded to 3 decimals.
- **Cache:** `layer_stems` gains `rhythm_json TEXT` and `rhythm_v TEXT` (a sas-app migration). It is keyed by `file_sha256` like `lufs_i`, and reused only when both the sha and `v` match.
- **Feature-math change:** bump `v` (`rf-2`), and the next push re-analyzes. The brain accepts only the versions it knows and ignores the rest (legacy behaviour), so it never reads new semantics against old thresholds.
- **Classification:** versioned by `BRAIN_VERSION`. The brain stamps `{class, strength, kick, v}` into `contract.stem_refs[*].rhythm`, so remix, duel, refresh, the web grid and Ableton read the stamp and never re-classify. Old drafts keep their own stamps, or none.
- **Scope:** analyze only stems with `family !== 'harmonic'` (neutral or unknown), which covers MIDI kit pieces as well as loops.

## 3. Contract fields and brain rules (brain-0.20.0)

### 3.1 Wire (all additive)

**bundle/0 push manifest (sas-app → gateway, stored verbatim):**

```ts
// stems[] — for sample tracks, `role`/`family` stop being hard-coded NULL:
role: string | null;      // samples.category raw: 'drums'|'perc'|'fx'|'bass'|'synth'|'keys'|'guitar'|'vocal'; 'other' → null
family: 'neutral' | 'harmonic' | null;  // drums/perc/fx → neutral; bass/synth/keys/guitar/vocal → harmonic; other → null
rhythm?: {                // non-harmonic stems only
  v: 'rf-1';
  low_share: number; kick_downbeat: number; kick_beats: number;
  onset_density: number; grid_16: number; grid_8: number; grid_beat: number; regularity: number;
  activity: number; concentration: number; downbeat_share: number;
  tonal: number; rms_dbfs: number; crest_db: number;
} | null;
```

**Brain input** (gateway → `generator.mjs`) is unchanged apart from a new kill switch, `rhythm: false`. The gateway env `ARRANGER_RHYTHM=0` sets it; it strips `rhythm` before dispatch, with the same single strip point as `alt_tracks:false`.

**arrangement/0 contract** (`packages/contract/src/types.ts StemRef`):

```ts
rhythm?: {
  class: 'foundation' | 'groove_top' | 'perc_texture' | 'fx_accent';
  strength: number;   // 0..1, class-capped
  kick: boolean;
  v: string;          // feature version the class was derived from
} | null;
```

The raw `role` in `stem_refs` stays exactly what was pushed. This follows the platform's "normalize at the boundary, never re-store" convention.

### 3.2 Effective family (generic-role stems only)

The *effective* role is derived at one boundary, a cli fold mirroring `applyImplicitAlternatives`, through one `effectiveRole()` helper. Every `roleByRef` builder uses it, including remix, duel and refresh, which read the contract stamp.

**Kit-piece roles stay authoritative.** These are `kicks`, `snares`, `hats`, `cymbals` and `808s`, as the drum plugin stamps them. A kit-piece stem's class only adds `strength` and `kick`.

| Class | Effective family | Bucket | Handle | Seam hold | Seam roll / fill source | Floor | Energy / density |
|---|---|---|---|---|---|---|---|
| foundation | `drums` | 0 | `beat<n>` | hold + stutter_roll | yes (after snares) | **yes** | counts; `kick` → `hasKick` |
| groove_top | `hats` | 0 | `top<n>` | hold | no (hats are not rollable) | no | counts |
| perc_texture | `perc` | 0 | `perc<n>` | hold + roll | yes (after kicks) | no | counts |
| fx_accent | `fx` (punctuation) | 3 | `fx<n>` | crossfades out | **never** | no | **excluded**, like fills |

### 3.3 Rules

- **R1: foundation floor (enforced, not just prompted).**
  - The floor set for a scene, F, is the stems with class foundation plus the stems whose effective family is `kicks`. Fills and accents never belong to it.
  - A **main tile** is any tile that is not locked and whose label is not a rest label. Proposed rest labels: `intro`, `breakdown`, `break`, `bridge`, `interlude`, `outro` (Q1).
  - In every main tile, some member of F must play bar 1 and at least `bars − min(2, bars/4)` bars. The slack preserves the prompt's "1-2 bar dropout before a peak" move.
  - Otherwise, repair: switch on the **strongest** member of F for the whole tile, keeping any authored trailing dropout of ≤2 bars. If that member is in an alt group, switch on that group's owner unit for the tile.
  - It runs in `lowerMatrix` after alt-group exclusivity and before peak-fill, with a repair note: `foundation floor: beat1 switched on for "groove" (A2) -- the beat carries the section`.
  - In the procedural path the floor holds by construction:
    - bucket 0 enters at bar 1;
    - `EXCLUDED_ROLES` already rests `drums` in intro, breakdown and outro;
    - `thin` only drops bucket ≥2.

  Duel challengers get the same check (a test).
- **R2: rest sections may thin.** Foundation loops may be absent, or present, in rest tiles. That choice is left to the LLM or procedural policy.
- **R3: accents are arrival punctuation.** This mirrors `layer_kind:'fill'`, which is boundary-leaning *out*; an accent leans *in*.
  - Procedural: enter at bar 1 and exit after the first loop pass; at drop, chorus and swell, play every pass.
  - Matrix: a prompt rule plus a peak-fill exemption.
  - There is no floor and no cap: per Steve, an accent is "free to come and go".
  - It is never a seam-roll source or `stutter_roll` source (a mostly silent source slices nothing), and it is out of `coreStems`.
- **R4: seams.**
  - Handoff blends: foundation, top and perc are groove, so they hold to the bar line. Foundation and perc stutter-roll.
  - Hybrid AI seams: bucket-0 loops join `exclude_refs`, so the bed is never conditioned on drums, and they are held as the blend's drums. This fixes § 1, consequence 4.
- **R5: seam hits.** `planSeamHits` fill order is snares, then drums (the strongest foundation first), then kicks, then perc, then hats. Accents are never picked. A lone foundation loop now gets the classic stutter into the drop.
- **R6: two kicks** (a MIDI kick from the drum plugin plus a kick-bearing foundation loop in one scene).
  - **Stack as authored.** The artist heard them together in the scene, and the brain never co-plays layers across scenes.
  - The floor is satisfied by either one. There is no implicit grouping: kit pieces stay stackable per brain-0.17.0.
  - Q2 asks whether Steve would rather they alternate.
- **R7: `loop` treatment (brain-0.19.0).** Unchanged. Rhythm loops are non-harmonic, so they loop independently, and looped bars count as present for the floor (the grid is `1`). An accent looped with a 1-bar window is a legitimate stutter build.
- **R8: drum-plugin fills** (`layer_kind:'fill'`) are unchanged and are never floor members.
- **R9: prompt tags**, emitted only when present so other projects keep their prompt bytes. Row tags:
  - `[BEAT — the rhythmic foundation; keep it in every main section]`
  - `[TOP — hats/ride groove over the beat]`
  - `[PERC — percussion texture]`
  - `[ACCENT — a hit on the loop's downbeat, then space; punctuation for arrivals]`

  Plus one rule line: "BEAT rows carry the groove: at least one BEAT (or kick) row plays through every section except intros, breakdowns, bridges and outros (a 1-2 bar dropout right before an arrival is fine). ACCENT rows are punctuation: switch one on for the first loop pass of a section so its hit lands on the arrival, or through drops; never wall-to-wall."
- **R10: profile.** `hasKick` includes foundation stems with `kick`. Accents are excluded from energy and density.
- **R11: byte identity.** With no `rhythm` on any stem, or with `rhythm:false`, every mode produces exactly the prior bytes. This is pinned the way `fills-and-voice.test.ts` pins fills.
- **BRAIN_VERSION:** `brain-0.19.0` → **`brain-0.20.0`** (a minor bump: new input, new behaviour, an additive `stem_refs` field). The two version-pin tests move with it, as they did for 0.19.0.

## 4. Cross-repo slices, order, deploy and tests

| # | Slice | Owner (graph) | Work |
|---|---|---|---|
| S1 | **arranger** | sas-arranger (`arranger:contract`, `arranger:brain`, `arranger:web`) | Contract: `StemRef.rhythm`, `ManifestStem.rhythm`, and `packages/contract/src/rhythm.ts` (feature schema, known `v` list, shared `RHYTHM_VECTORS` feature→class fixtures). Generator: `rhythm.ts` classifier, cli fold plus kill switch, `effectiveRole`, labels, profile, blocks (accent placement), generate, matrix (floor, prompt), remix/duel/refresh read the stamp. Web: row badge in `ArrangementGrid.tsx`. Golden `fixtures/rhythm-cycle`. Blueprint § "Drum loops". |
| S2 | **audio tool** | sas-engine (`tool:cli`) | `rhythm` subcommand per Appendix A: factor the spectral flux into a shared DSP helper, use window-centre times, and add the error envelope (`INSUFFICIENT_SIGNAL` on silence). Committed synthetic fixtures and smoke `check_json` lines, plus a stdlib-python numeric check (the `pitch_vox.sh` pattern). Rebuild and stage via sas-sync. |
| S3 | **sas-app** | sas-app (push manifest, `app:contract-mirror`, `app:audio-tool-callers`) | `loadTrackMeta`: sample role/family from `samples.category`. `audio-feature-service.analyzeRhythm`; migration adding `layer_stems.rhythm_json`/`rhythm_v`; `manifest-builder` emits `rhythm`. Contract mirror `ContractStemRef.rhythm`. Ableton export: no functional change; the cycle test runs over `rhythm-cycle`. |
| S4 | **gateway** | sas-gateway (`gateway:compiler` / contract, `gateway:deploy`) | `validate_manifest`: optional type check of `stems[].rhythm` (stays permissive). Python fallbacks (`flat_generator`, `remix_service`, `duel_service`) carry the `rhythm` stamp through `stem_refs` like `layer_kind`. `ARRANGER_RHYTHM` kill switch in the bridge payloads. `test_arranger_rhythm_cycle.py`. **No migration; compiler and render unchanged.** |
| S5 | **extension** | sas-app (`ext:plan-arrangement`) | No code. `plan-arrangement-cycle` test over `rhythm-cycle`. |

**Build order:**
0. **Prerequisites** (Steve's word via mgmt): brain-0.19.0 committed and deployed; S-009 and S-011 landed, since grid features on a stem that is 120 ms late or trimmed of its leading silence would misread a groove as off-grid.
1. **S1 contract and classifier.** Rules are gated, so output is byte-identical without features. It can start as soon as the plan is approved.
2. **S2 in parallel** (the spec is Appendix A).
3. **S3** after S2 is staged.
4. **Calibration.** Run S2 over the 135 loops and one real album push, and print the class table. Steve does an ear pass on the borderline rows (Q6), and the thresholds freeze in S1 with golden vectors.
5. **S4**, then the bundle.

**Deploy order:**
1. Gateway (S4) together with the vendored brain 0.20.0. Run `npm run bundle` immediately before `fly deploy` (K22: a stale bundle has shipped twice).
2. The web SPA (`npm run bundle:gateway`).
3. The app: Steve's dev app takes it on restart now, and the mac/win release follows later.

Brain-before-app matters. An app that sends `role:'drums'` plus `rhythm` to an older brain gets bucket-0 drums but no classes, so fx-accent loops would be treated as groove. Gateway validation is permissive, so nothing breaks if the order slips; the result is only less musical.

**Tests:**
- **sas-audio-tool:** four committed synthetic fixtures:
  1. kick+hat four-on-the-floor → high `low_share`, `kick_downbeat` 1.0;
  2. a single downbeat crash, then silence → high concentration, low activity;
  3. 16th hats → `low_share` ≈ 0, `grid_16` ≈ 1;
  4. sparse off-grid perc.

  Plus smoke substring checks, a numeric python check, and a silence error-envelope check.
- **sas-arranger:**
  - `rhythm.test.ts`: `RHYTHM_VECTORS` from real spike rows, one or two per class plus the boundary cases.
  - `rhythm-floor.test.ts`:
    - repair on;
    - rest labels are exempt;
    - locked tiles are exempt;
    - a ≤2-bar pre-arrival dropout is preserved;
    - alt-group owner respected;
    - duel challengers keep the floor.
  - `rhythm-seams.test.ts`: holds, rolls, hybrid `exclude_refs`, `planSeamHits` order, accent never rolled.
  - `rhythm-bytes.test.ts`: no rhythm → identical output in all modes; the kill switch works.
  - handles `beat1`/`top1`/`perc1`/`fx1`.
  - accent arrival placement.
  - `loop` treatment on a foundation loop counts toward the floor.
- **Golden `packages/contract/fixtures/rhythm-cycle`:**
  - Scene A: a **foundation loop** (sample stem, `role:'drums'`, rhythm features), an **fx-accent loop**, a MIDI bass and a pad.
  - Scene B: a MIDI kick (drum plugin), a **groove_top loop**, a **perc loop** and chords.
  - `matrix.json` breaks the floor in a main tile, rests the beat in the intro (allowed), runs the accent wall-to-wall, and crosses a seam.
  - `contract.json` shows the floor repair, the stamps, the held and rolled drum loops at the seam, and the seam-hit `fill_roll16` on `beat1`.
  - `clips.json` comes from the sas-app exporter: the loops are plain audio clips.

  It is consumed by sas-app `ableton-mix-export-cycle`, gateway `test_arranger_rhythm_cycle.py` (validate, vendored brain byte-equality, compiler vs clips), and the extension's `plan-arrangement-cycle`.
- **sas-app:** new push tests for sample role/family, the `rhythm` field, and a cache hit (same sha and `v` → no second spawn). The existing assertion `arranger-push-service.test.ts:230-234` ("null travels honestly") contradicts S3. Per the standing rule, it should be **superseded by a new test**, and editing or removing it needs Steve's OK.

## 5. Open questions for Steve

1. **Rest sections.** Which sections may drop the beat? Proposed: intro, breakdown/break, bridge/interlude, outro, plus a ≤2-bar dropout right before any arrival.
2. **Two kicks.** When a scene has a MIDI kick *and* a beat loop with a kick, should they stack as you built the scene (proposed), or alternate section by section?
3. **Several beat loops in one scene.** Stack as heard (proposed), or rotate them as alternatives? Sample tracks can't be alt-grouped in the app today, since `sample_tracks` has no alt-group columns.
4. **Accent loops at peaks.** Play every pass through drops (proposed, the mirror of drum fills) or arrival-only everywhere?
5. **Manual override.** Should the loops panel get a Beat / Top / Perc / FX chip where the artist overrides the analysis? Proposed: not in S-010; decide after the ear pass.
6. **Ear calibration.** Is one listen through the borderline rows of the 135-loop class table OK before the thresholds freeze? Hand percussion with bass strokes (tabla, cajon, udu) currently reads as **foundation**.
7. **Outside S-010 (a follow-up for sas-app).** Should MIDI drum and bass generation *hear* the loops? For example, feed the loop's kick/snare 16th lattice into the Groove Digest so a generated kick locks to the loop instead of flamming against it.

## 6. Unverified and risks

- The spike ran on raw Splice files, not frozen scene stems. Tiling, padding and stretching (S-009) shift the numbers slightly.
- **S-011 (the 120 ms stretch lag) directly corrupts `grid_*` and `kick_downbeat`** on any stretched loop until it lands. At 104 bpm, 120 ms is about 0.8 of a 16th. S-009's leading-silence trim bug does the same.
- **Uncategorised loops stay unclassified (S3 input).** The brain classifies only stems the desktop marks `family: 'neutral'` or gives a drum-family role (§ 2.3). The app's path regex (`sample-ingestion-service.ts guessCategoryFromPath`) leaves **25 of Steve's 135 loops** uncategorised, and those would push `family: null`. The misses include:
  - tokens `drm`, `prc`, `ride`, `top`, `hh`, `cyms`, `conga`, `tabla`, `brushes`, `kit`, `snap`, `breakbeat`, `sticks`;
  - latin names: `calypso`, `songo`, `guaguanco`;
  - two `RO_…groove` loops and `bpm120_strobe`.

  S3 decides the fix. Options: extend the category tokens, or re-open the manual Beat/Top/Perc/FX chip (Q5).
- **Unmeasured feature math:** the sas-app `onset` command's frame-start timing bias does not apply to rf-1, which uses the hop-start convention (Appendix A).
- fx-accent has only 6 examples, so its thresholds have thin evidence.
- The extractor's cost per stem at push has not been measured. The spike took about 4 s for 135 files in numpy, so C++ should be milliseconds per stem.
- It is not verified that the vendored `generator.mjs` matches the brain-0.19.0 source (the gateway explorer did not diff them).
- Aside, not S-010: `drafts.generator_version` always stores the Python `flat-0.1.0`, even for brain contracts. `contract.generator.version` is the true record.


## 7. S1 as built (2026-09-26, uncommitted)

### 7.1 What S1 is

- **Contract:** `packages/contract/src/rhythm.ts` (new):
  - types: `RhythmFeatures`, `RhythmStamp`, `RhythmClass`;
  - `isRhythmFeatures()` (known versions only);
  - `RHYTHM_FEATURE_KEYS` and `RHYTHM_VECTORS` (11 real loops plus 4 synthetic fixtures, with their classes).

  Also `StemRef.rhythm` (`types.ts`) and the export (`index.ts`).
- **Brain:** `generator/src/rhythm.ts` (new):
  - `classifyRhythm`, `RHYTHM_THRESHOLDS`, strengths;
  - `isRhythmCandidate`, `isGenericRhythmRole`, `foldRhythm` / `stripRhythm`;
  - `arrangedRole`, `pushedRole`;
  - prompt tags and rules;
  - `enforceRhythmRules`: the floor and accent passes.

  Hooks elsewhere:
  - `manifest.ts`: `rhythm`, plus the internal `rhythm_stamp` / `pushed_role`;
  - `labels.ts`: `beat1`/`top1`/`perc1`/`fx1`;
  - `profile.ts`: accents out of energy;
  - `blocks.ts`: accent lanes, strength-aware `planSeamHits`;
  - `generate.ts`: **BRAIN_VERSION `brain-0.20.0`**, `stem_refs` with the pushed role plus the stamp, and strengths;
  - `matrix.ts`: prompt, the rule pass between exclusivity and peak fill, the `rhythmRules` opt, `stem_refs`, strengths;
  - `remix.ts` / `duel.ts`: `arrangedRole`, with the stamp in the pseudo-profile;
  - `cli.ts`: `applyRhythm` (fold, or the `rhythm:false` strip) and `rhythmRules:false` in apply-ops;
  - `index.ts`: exports.
- **Web:** `lib/rhythmBadge.ts` (new): ◆ beat, ◇ top, · perc, ✦ accent on generic stamped rows. `ArrangementGrid.tsx` gets a one-line label change.
- **Golden:** `packages/contract/fixtures/rhythm-cycle/` (`manifest.json`, `matrix.json`, `contract.json`, README). `clips.json` is pending S3.
- **Tests (new):**
  - contract `rhythm.test.ts`;
  - generator `rhythm.test.ts`, `rhythm-matrix.test.ts`, `rhythm-blocks.test.ts`, `rhythm-cycle.test.ts` (+ `rhythm-helpers.ts`);
  - web `rhythmBadge.test.ts`.

  **Changed:** the two version pins (`alt-tracks.test.ts`, `duel.test.ts`) and the regenerated `loop-cycle/contract.json`, where only the version line changed.

### 7.2 Built vs planned

1. **The top rule has no `grid_16` test** (§ 2.3), so swing counts as a groove.
2. **`tonal` doesn't admit stems** (§ 2.3). Only family `neutral` or a drum-family role is classified.
3. **The stamp carries `role`** (the arranged role) for generic stems. `stem_refs[*].role` stays the pushed role. Consumers read `rhythm?.role ?? role`, so S4's Python fallbacks need exactly that accessor.
4. **The dropout rule is literal to D-009.** A trailing uncovered run survives only when the **next section is a peak**: drop, chorus, swell, peak or climax. It is at most 2 bars in sections of 8+ bars, 1 bar in 4–7-bar sections, and none in shorter ones. Anywhere else the floor fills it.
5. **Accents are enforced on the matrix path too**, not prompt-only:
   - outside peaks, an accent the LLM switched on is moved to the section's **first loop pass**;
   - at peaks it plays every pass;
   - an accent that is off stays off.

   Peak fill already switches an idle accent on at drops. The procedural path mirrors this.
6. **Scope of the rules:**
   - verbal edits (`apply-ops`) skip them: "take the beat out of the verse" sticks;
   - locked sections are exempt;
   - refresh applies them.
7. **Two beat sources stack** (Q2/Q3). The floor never removes one. When it has to switch a beat on, it extends the one already playing most, then the strongest.

### 7.3 Evidence

- **Suites:** contract 16→21, generator 255→331, web 190→193, all green.
- **Typecheck:** contract and web clean. The generator keeps only its 3 pre-existing errors (the `cli.ts:55-56` / `artist-gain.test.ts` casts). `web npm run build` passes.
- **Byte identity:**
  - `loop-cycle/contract.json` regenerated with only the version line changed;
  - prompts and contracts are identical with no features, after the fold, and under the kill switch (unit tests);
  - through the real esbuild-bundled cli: `lower-matrix` on `rhythm-cycle` equals the golden; `rhythm:false` equals an unmeasured push; `apply-ops` applies no rules and keeps the stamps.

### 7.4 Separating S1 from brain-0.19.0 (two commits)

`docs/plans/S-010-split/pre-s1/` holds the exact pre-S1 bytes of all 26 uncommitted 0.19.0 files (`0.19.0-files.txt`, `pre-s1.sha256`). S1 touched **10** of them:
- `packages/contract/src/index.ts`, `packages/contract/src/types.ts`;
- `packages/contract/fixtures/loop-cycle/contract.json` (the version line);
- `packages/generator/src/cli.ts`, `duel.ts`, `generate.ts`, `matrix.ts`;
- `packages/generator/src/__tests__/alt-tracks.test.ts`, `duel.test.ts` (the version pins);
- `packages/web/src/components/ArrangementGrid.tsx`.

List them with:

```bash
for f in $(cat docs/plans/S-010-split/0.19.0-files.txt); do cmp -s "$f" "docs/plans/S-010-split/pre-s1/$f" || echo "$f"; done
```

Every other S1 change is in files 0.19.0 never touched (`generator/src/blocks.ts`, `index.ts`, `labels.ts`, `manifest.ts`, `profile.ts`, `remix.ts`) or in new files.

**Commit 1 (0.19.0),** from `sas-platform/`:
1. `git add` each path in `0.19.0-files.txt` that S1 did **not** touch (16 files).
2. For each of the 10 shared paths `P`:
   ```bash
   git update-index --add --cacheinfo 100644,$(git hash-object -w sas-arranger/docs/plans/S-010-split/pre-s1/P),sas-arranger/P
   ```
   This stages the 0.19.0 bytes while the working tree keeps S1.
3. Verify with `git diff --cached` (no `rhythm`, `brain-0.19.0`), then commit.

**Commit 2 (S-010 S1):** after commit 1, `git add` **explicitly**:
- the 10 shared paths;
- the 6 S1-only modified files;
- S1's new files:
  - `packages/contract/src/rhythm.ts` and `src/__tests__/rhythm.test.ts`;
  - `packages/contract/fixtures/rhythm-cycle/*`;
  - `packages/generator/src/rhythm.ts` and `src/__tests__/rhythm*.ts`;
  - `packages/web/src/lib/rhythmBadge.ts` and `lib/__tests__/rhythmBadge.test.ts`;
  - `docs/plans/S-010-drum-loops.md`, `docs/plans/S-010-rf1-reference.py`.

Then delete `docs/plans/S-010-split/`, which is never committed.

### 7.5 Shapes S3 and S4 mirror

**bundle/0 push** (`stems[]`, additive; the gateway validator stays permissive):

```jsonc
{
  "role": "drums",            // sample tracks: samples.category ('drums'|'perc'|'fx'|'bass'|'synth'|'keys'|'guitar'|'vocal'); null when uncategorised
  "family": "neutral",        // drums/perc/fx → "neutral"; bass/synth/keys/guitar/vocal → "harmonic"; uncategorised → null
  "rhythm": {                 // non-harmonic stems only; exactly the `sas-audio-tool rhythm` output minus type/success
    "v": "rf-1", "low_share": 0.847, "kick_downbeat": 1.0, "kick_beats": 0.969, "onset_density": 2.844,
    "grid_16": 0.978, "grid_8": 0.681, "grid_beat": 0.341, "regularity": 0.881, "activity": 0.562,
    "concentration": 0.111, "downbeat_share": 0.034, "tonal": 0.87, "rms_dbfs": -15.0, "crest_db": 15.0
  }
}
```

**arrangement/0 `stem_refs[*]`** (additive; `role` unchanged):

```jsonc
{ "role": "drums", "name": "beat1",
  "rhythm": { "class": "foundation", "strength": 0.889, "kick": true, "v": "rf-1", "role": "drums" } }
// kit piece:  { "role": "kick", "name": "kick1", "rhythm": { "class": "foundation", "strength": 0.95, "kick": true, "v": "rf-1" } }
```

- **Arranged role:** `stem_ref.rhythm?.role ?? stem_ref.role`.
- **Brain input:** kill switch `"rhythm": false` (the gateway env `ARRANGER_RHYTHM=0` should set it on every bridge payload).
- The gateway compiler and render don't change.

---

## Appendix A: `rf-1` feature definitions (the S2 spec)

**Normative source:** `docs/plans/S-010-rf1-reference.py` (numpy + stdlib). Where this prose and the script disagree, the script wins. `sas-audio-tool rhythm` must match it to **±0.002 per field** on the same input, following the `parity_*.sh` precedent. Run `S-010-rf1-reference.py --synth OUT_DIR` to write the four synthetic smoke fixtures (24-bit mono, 48 kHz, 120 bpm, 2 bars) and their `expected.json`. Those vectors are also pinned in `packages/contract/src/rhythm.ts` `RHYTHM_VECTORS` (`synth:*`).

**CLI:**
- Invocation: `sas-audio-tool rhythm --input <wav> --bpm <project bpm> --qn-per-bar <n> --bars <scene bars>`.
- Success: one JSON line, `{"type":"rhythm","success":true,"v":"rf-1", …14 fields}`.
- A silent input (peak 0 or rms < 1e-9) exits 1 with `{"type":"error","code":"INSUFFICIENT_SIGNAL",…}`.
- `--bars` is the scene's bars, and is required from the desktop. The stem is a frozen scene render, so bar 1's downbeat is sample 0.

**Inputs:**
- WAV via dr_wav, with EXTENSIBLE resolved; **mono sum = channel mean**, float64 math.
- `spb = 60/bpm` (seconds per quarter note), `beats = bars·qn_per_bar`, `slots = beats·4` (16ths), `slots_per_bar = qn_per_bar·4`.

**STFT:**
- Symmetric Hann (`numpy.hanning(2048)`), N = 2048, hop H = 256.
- The signal gets **N zeros prepended and N appended**, so a hit at sample 0 has silent frames before it.
- Frames: `i = 0 … 1 + (len+2N−N)//H − 1`.
- Two time conventions, both in the original timeline:
  - **centre time** `t_i = (i·H − N/2)/sr`;
  - **flux time** `t_flux_i = (i−1)·H/sr`. This is the start of frame i's newest hop: log compression fires as soon as a hit enters the window.
- `inside` = frames with `0 ≤ t_i < duration`.

**Onsets:**
- `L = log1p(1000·|X| / max|X|)`, where the max is over the whole STFT.
- `flux_0 = 0`, `flux_i = mean_bins(max(0, L_i − L_{i−1}))`.
- For every `i ≥ 1`, frame i is an onset when all of these hold:
  - `flux_i > 1.5·median(flux[max(0,i−8) … min(F−1,i+8)]) + 1e-4`;
  - `flux_i == max(flux[max(0,i−3) … i+3])`, a local maximum with the window clipped at the edges;
  - `flux_i > 0.1·max(flux)`.
- Walk the picks in time order and keep one only if it is ≥ 30 ms after the last kept pick.
- **Onset time = `t_flux_i`.**
- `onset_density = n/beats`.
- `grid_L` for L ∈ {beat = 1 qn, 8th = ½, 16th = ¼}: the share of onsets whose distance to the nearest grid point (`min(φ, 1−φ)·period`, with `φ = (t/period) mod 1`) is ≤ 30 ms. It is 0 with no onsets.

**Energy per 16th:**
- Slot k spans samples `[⌊k·spb/4·sr⌋, max(start+1, ⌊(k+1)·spb/4·sr⌋))` of the unpadded mono signal. `e_k` is the mean square over the part inside the file, and 0 past its end.
- `activity` = share of slots with `10·log10(e_k+1e-12) ≥ max − 30`.
- Beat energy is the sum of 4 consecutive slots:
  - `concentration = (top2/Σ − 2/beats)/(1 − 2/beats)`, which is 0 when `beats ≤ 2` or Σ = 0;
  - `downbeat_share = beat_0/Σ`.

**Low band (kick):**
- `E_low_i = Σ|X|²` over bins with 30 ≤ f ≤ 150 Hz (`f = k·sr/N`); `E_all_i = Σ|X|²`.
- `low_share = ΣE_low / (ΣE_all + 1e-12)`.
- If `low_share ≥ 0.04`: beat b is a kick when `max(E_low_i over frames with b·spb ≤ t_i ≤ b·spb + 0.080) > 8·(median(E_low over inside frames) + 1e-12)`.
  - `kick_downbeat` = mean over bars of the flag at beat `bar·qn_per_bar`;
  - `kick_beats` = mean over all beats.
- Otherwise both kick features are 0.

**Regularity:**
- `fl_k` = max `flux_i` over frames with `|t_flux_i − k·spb/4| ≤ 30 ms` (0 if none).
- With `bars ≥ 2`: reshape to `bars × slots_per_bar`, L2-normalise each row (zero rows stay zero), and take the mean off-diagonal of the row-cosine matrix.
- A 1-bar stem compares its two half-bars.

**Tonal (diagnostic only):**
- `P = |X|²+1e-12` over 150 Hz–4 kHz.
- Active frames: band energy `≥ 1e-6·max`.
- `tonal = 1 − mean_active(exp(mean log P)/mean P)`.

**Level:** `rms_dbfs = 20·log10(rms+1e-12)`; `crest_db = 20·log10((peak+1e-12)/(rms+1e-12))` on the mono sum.

**Output:** every float rounded to 3 decimals.

## Appendix B: spike rows (a subset; features rounded)

| File (truncated) | cls | bars | density | grid_16 | activity | top2 | low_share | kick1 | regularity |
|---|---|---|---|---|---|---|---|---|---|
| DSC_HWD_100_drum_loop_flash_tight | foundation | 8 | 2.81 | 0.99 | 0.56 | 0.17 | 0.848 | 1.0 | 0.87 |
| NH_DRP_170_kick_snare_candles | foundation | 8 | 1.00 | 1.00 | 0.39 | 0.11 | 0.787 | 1.0 | 0.87 |
| tabla_loop_130bpm (debatable) | foundation | 2 | 3.88 | 0.42 | 0.97 | 0.66 | 0.722 | 0.5 | 0.42 |
| jc_sr_130_drum_loop_lonely_ride_2 | groove_top | 8 | 3.62 | 0.97 | 1.00 | 0.11 | 0.013 | 0 | 0.89 |
| SO_DUB_130_hh_loop_16ths_up | groove_top | 8 | 2.88 | 1.00 | 0.81 | 0.19 | 0.000 | 0 | 0.95 |
| CAP_85_drum_loop_lofi_clouds_no_kick | groove_top | 4 | 3.00 | 0.81 | 0.42 | 0.27 | 0.001 | 0 | 0.97 |
| xpfp_drum_100_entrol_perc | perc_texture | 2 | 1.00 | 1.00 | 0.38 | 0.38 | 0.000 | 0 | 1.00 |
| OLIVER_110_clap_loop_disco_wet | perc_texture | 4 | 0.75 | 0.42 | 0.50 | 0.24 | 0.000 | 0 | 0.93 |
| KVIP_Fngr_Cyms_D_120 | fx_accent | 4 | 0.06 | 1.00 | 0.34 | 0.94 | 0.000 | 0 | 0.39 |
| MEDASIN_percussion_fx_loop_transition | fx_accent | 4 | 1.94 | 0.77 | 0.48 | 0.77 | 0.000 | 0 | 0.72 |
| SS_SL_138_drum_loop_cerise | fx_accent | 8 | 0.50 | 1.00 | 0.12 | 0.70 | 0.153 | 0.12 | −0.13 |
| ELX_TJ_percussion_revere_fill | fx_accent | 2 | 1.00 | 1.00 | 0.62 | 0.78 | 0.052 | 1.0 | 0.30 |
