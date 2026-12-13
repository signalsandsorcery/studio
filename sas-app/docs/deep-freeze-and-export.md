# Deep Freeze & Export — Proposal

**Status:** APPROVED — **Phase 0 implemented 2026-07-20, Phase 1 implemented 2026-07-25** (branch `feature/deep-freeze-export`, commits `86b6e0fe` + `ce8c5df3`): migration 077 `track_freezes`, freeze hash, `track-freeze-service` (freeze / unfreeze / state / discard, retention), C++ `neutralizeVolume` render guard + structural `track.setSoundChainEnabled` RPC, and the `track_freeze` / `track_unfreeze` / `scene_freeze` agent tools. P2/P3 backup round-trip, P4a drawer tab, P4b scene ❄, and the three-layer hierarchy (Freeze All + row badges) shipped 2026-07-25 (see below). Remaining: P2b packaging, P4c polish, transition bake-and-strip.

**Silent-render incident (2026-07-25/26, RESOLVED):** the user's first three Freeze All runs silenced playback — freeze faithfully installed stems that the ENGINE had rendered as digital silence. Four stacked engine bugs, all fixed on this branch — the fourth (`3f31e042`): the renderer's pre-render unmute pass looked up the scene folder by NAME while callers pass the engine itemID, so an **inactive scene's muted folder stayed muted and every render of a not-currently-active scene was deterministic silence** (masked for the active scene, which activation had already unmuted; proven in an isolated engine against a copy of the yapyap edit — the belt refused all 28 silent stems and kept the tracks live, exactly as designed). The other three: (1) `16650fb4` — the non-normalised streaming WAV writer wrote full-length silent files (freeze's bit-honest `normaliseByRMS:false` recipe was its first consumer; fixed by routing through the engine's frozen-float intermediate). (2) `a2d16f97` — renders defaulted to 44.1 kHz regardless of device rate (now rendered at the engine's actual rate). (3) `f13993a1` — the real flake: `Plugin::baseClassInitialise` SKIPS real initialisation when `initialiseCount > 0`, and the live graph's node destructors decrement that count asynchronously after `freePlaybackContext`, so whether the offline graph's plugins actually initialised depended on teardown timing (same parameters: audio once, zeros the next; fresh-boot windows good). Fixed by mirroring the engine's canonical `Renderer::renderToFile` preparation in `SceneRenderer` (transport stop, `ScopedRenderStatus`, teardown pump, `turnOffAllPlugins` before/after, message-thread hop for `render.start`). Soak-verified: 14/14 identical back-to-back freeze-recipe renders at a stable −12.56 dB peak, and the freeze-all interleave (render → chain off → render → unfreeze → re-render) deterministic to 4 decimals. Defense-in-depth stays: the note-based silence belt in `track-freeze-service` refuses any silent stem for a track with MIDI notes (track stays live), and freeze-hash v3 permanently poisons all pre-fix stems.

**Backup-dream checklist — items 1-4 DONE 2026-07-25:**
1. ✅ **Auto-mute carve-out**: both missing-plugin auto-mute passes in `engine-load.ts` now skip tracks with an active freeze (`hasActiveFreezeForEngineTrack`) — a frozen track's stem plays unmuted after a same-machine plugin loss.
2. ✅ **P2 — freeze bundling**: every export bundles ACTIVE freezes — rows in `project-data.json` (`trackFreezes[]`), stems under `frozen/tracks/`, headline `manifest.freeze.tracks[]`, stems in the checksum map. Additive under formatVersion 2; inactive rows (regenerable cache) deliberately don't travel.
3. ✅ **P3 — import restore**: stems unpack into the local freeze store, rows insert ID-remapped, active freezes re-substitute on the rebuilt engine tracks (stem clip + sound chain off). A per-track-frozen track's plugin failure no longer engages the whole-scene mixdown fallback (its own stem plays — a scene mixdown on top would double the audio); unfrozen tracks keep the legacy fallback.
4. ✅ **Proof test**: `freeze-backup-roundtrip.integration.test.ts` — freeze → export → local stem deleted → import with the instrument failing to load (`MISSING-` seam) ⇒ freeze row remapped + active, stem bytes restored from the archive, chain disabled, NO fallback mute/mixdown. The track is never lost.

**Audits (2026-07-25, both fixed same day):**
- **Orphan freezes** — real, two layers, both closed: (a) none of the five track-deletion paths knew about freezes → `pruneOrphanTrackFreezes` now runs once per project open in engine-load (the single chokepoint; deletes rows whose track no longer exists + unlinks stems); (b) `track_freezes` has no FK so the projects-cascade never reached it → `removeProjectBinding` now deletes the rows explicitly and reclaims `audio/<projectId>/frozen/` best-effort. Retention also gained a `rowid` tiebreaker (same-millisecond re-freezes made "most recent inactive" nondeterministic).
- **Transitions** — structurally compatible (transitions ARE scenes; scene renders include frozen stems since disabled plugins pass clips through) with ONE real conflict: transition fades are LIVE volume automation (`track.setVolumeAutomation`), so a stem would bake the fade AND the automation would re-apply on playback — double-fade. Freeze therefore REFUSES transition-scene tracks (service `transition_unsupported` + sync tool prechecks + `scene_freeze` gate) until a bake-and-strip design exists. Regular scenes are unaffected (volume automation is transition-designer-only today).

**P4a — drawer Freeze tab SHIPPED 2026-07-25 (SDK 2.46.0 / package 2.37.0):**
the drawer's tab row is now **FX · Pick · History · Import · Edit · ❄ Freeze**
in every generator panel, riding the `externalFxHost` prop the panels already
pass (capability-gated on `typeof host.getTrackFreezeState === 'function'` —
zero per-panel changes). Host trio `getTrackFreezeState` / `freezeTrack` /
`unfreezeTrack` (ownership-scoped, ledgered against the track_freeze tools).
The tab shows live/❄/⚠️❄-stale (with what changed) /missing-deps states and
the one primary action; **while frozen, the sound-editing tabs yield to a
frozen-lock notice** (their controls would be inaudible) while the mixer
strip outside the drawer stays live.

**P4b scene-header ❄ SHIPPED 2026-07-25:** every scene row in the left-deck
navigator gets a ❄ button when it has freezable tracks — click freezes the
whole scene (flips to unfreeze when everything is frozen), with a derived
`n/m` count chip once anything is frozen. Transition scenes report zero
freezable and get no control. The batch implementation is shared VERBATIM
with the `scene_freeze` agent tool (`freezeSceneTracksByDbSceneId`), UI and
agents cannot drift; `freeze:scene` / `freeze:scene-states` IPC are ledgered
against `scene_freeze`, and per-track domain events fire on every path
(tool envelope, drawer host mixin, scene IPC) so document-dirty always sees
freezes. Tools now declare their `emits` contracts.

**Remaining:**
5. **P2b — "Deep Export" packaging polish**: `freezeLevel:'full'` + formatVersion 3 marking, ensure-freshness-then-render at export time, generated `README.md`, post-write auto-verify, File → Deep Export… menu entry, `project_verify_backup` deep mode (§6, §10).
6. **P4c — UI polish**: track-chip ❄️/⚠️❄️ badges outside the drawer, Restore Report banner on degraded open, open-time drift reconciler. (The 🎲-shuffle lock item is OBSOLETE — the 2026-07-26 §8.1 revision auto-unfreezes on preset apply instead of locking.)
7. **Transition freeze (follow-up)**: bake-and-strip automation (render stem with automation, strip the curve while frozen, restore on unfreeze) if freezing transitions ever matters — they are transient by nature, so this may stay unbuilt.
**Date:** 2026-07-19 (P0 2026-07-20 · P1 2026-07-25)
**Decisions locked:** fader-neutral freeze stems (new C++ `neutralizeVolume` guard mirroring the pan guard); dual artifacts (per-scene mixdowns + per-track stems); `.sas` v3 with `freezeLevel: 'full'`; explicit unfreeze only for RESCANS (revised 2026-07-26: sound EDITS auto-unfreeze — §8.1)
**§14 answers (Steve, 2026-07-20 — "go with your recommendations"):** (1) whole-project deep exports only in v1; (2) retention = latest fresh + latest stale freeze per track; (3) menu name **"Deep Export…"**; (4) **revised 2026-07-25: BOTH surfaces, one primitive** — per-track freeze lives in a new track-drawer "Freeze" tab, and scene freeze is a batch trigger that fans out to the same per-track freezes (scene ❄️ state is derived from its tracks, never stored) — see §9; (5) no verify-cadence nudges — `project_restore_drill` stays fully explicit.
**Related:** `docs/sasproj-format.md` (v2 bundle anatomy) · `docs/ableton-export.md` (shares the render substrate) · `src/main/services/content-hash-service.ts` (hash model)

All `file:line` references verified against the tree on 2026-07-19. Paths are relative to `sas-app/` unless they name a sibling repo.

---

## 1. Problem & threat model

S&S projects depend on state that lives **outside** the project bundle: third-party
plugin binaries, drum-kit and sampler WAVs on disk, and the Surge XT install
itself. A professional musician's catalog must survive every one of these
scenarios; today none of them fully does:

| # | Scenario | What happens today |
|---|---|---|
| T1 | **Fresh machine restore** — open a `.sas` on a new laptop before reinstalling plugins | Third-party instruments auto-mute (`MissingPluginsBanner.tsx`); external FX vanish; drum kits are **silent** (kit WAVs were never in the archive) |
| T2 | **Same-machine plugin death** — uninstall, license lapse, broken update | Tracks that used the plugin fall silent; there is no frozen fallback, and one path actively destroys state (F1 below) |
| T3 | **The app itself is gone** — open the archive in 10 years without S&S | The v2 bundle has WAV previews only if the agent-only freeze flag was used; no per-track audio, no human-readable map of what's inside |
| T4 | **Sample library drift** — user moves/renames sample folders | `track:file-missing` fires but there is **no relink UI**; audio-texture and sampler paths are absolute strings |

### The ranked fragility surface (what actually eats data)

Ordered by severity; F1 is an active data-loss bug, not just a gap:

| Rank | Fragility | Where |
|---|---|---|
| **F1** | `refreshTrackExternalFxBlob` has **no empty-guard**: on a machine where the plugins are missing, the engine reports zero external FX, and the refresh **deletes the saved patch bytes** (`store.del()` on empty list). Opening the FX panel on the wrong machine destroys the patch you were trying to protect. | `src/main/services/track-external-fx-service.ts:~291` |
| **F2** | External-FX blob keys plugins by engine itemID while lookups elsewhere use `createIdentifierString` — a namespace mismatch that can orphan saved state | `track-external-fx-service.ts` |
| **F3** | AU↔VST3 cross-format raw state blobs are silently dropped (a VST3 blob won't load into the AU build of the same plugin) | `apply-plugin-state.ts` routing |
| **F4** | Drum-kit + instrument-sampler WAVs are **never bundled** — they exist only as absolute path strings inside `plugin_data`, so a fresh machine gets silent drums with no warning | export path has no kit-asset pass |
| **F5** | Bound-project audio-texture files can be dropped by export: `project-export-service.ts:210-238` calls `fs.access` on the raw DB path strings without applying `resolveAudioPath` (`audio-texture-service.ts:498`), so project-relative paths fail the check and degrade to a warning |
| **F6** | `offset_samples` / `cue_points_json` are not exported — a restored sample track loses its trim/cue edits |

The **instrument** preset path already has the empty-guard and is preserved on
missing-plugin machines — proof the safe pattern exists in-tree; F1 is the FX
path failing to copy it.

---

## 2. What exists today (the foundation is real)

The proposal is mostly *composition of existing machinery*, not greenfield:

### The portable file: `.sas` ZIP, formatVersion 2

`project-export-service.ts` / `project-import-service.ts`. Atomic writer,
md5 checksums (`bundle-integrity`), generated `DEPENDENCIES.md`, provenance
stamp, and the `project_verify_backup` agent tool
(`src/main/tools/project-integrity-tools.ts`) all exist on main.
`formatVersion: 2` is stamped at `project-export-service.ts:301`. (The
extension inversion is deliberate: `.sasproj` is the hidden engine edit file,
`.sas` is the user-facing portable bundle.)

### The freeze embryo: per-scene mixdowns

`exportProject({ freeze: true })` (`project-export-service.ts:88, 438-467`)
renders every scene via `ensureSceneRenderCached` under the global render lock
(kind `freeze-export`, 30-minute timeout) and bundles `frozen/<sceneId>.wav`.
Import attaches these and mutes the editable tracks when dependencies are
missing. Limitations: agent-tool-only (no UI), **per-scene only** (all-or-nothing
per scene, no per-track granularity), and **import-time only** (an in-place open
after same-machine plugin death gets no fallback).

### Per-track stems: the render substrate

`LayerRenderService` → `engine.sceneRenderOnly(sceneId, { trackIds })`; the C++
`trackIds` filter lives in `sas-audio-engine/src/SceneRenderer.cpp:62-68` and is
load-bearing. Stems cache in `layer_stems` (migration 053), keyed by content
hash. **Why this cache cannot simply be promoted to "freeze":**

- Per-stem RMS-normalize to −14 dBFS is default-ON (`layer-render-service.ts:55`) and a per-stem limiter runs — both destroy exact-what-you-hear fidelity (hard requirement 2).
- Bus FX are dropped from stems.
- The cache hash is blind to MIDI/preset/mix changes; the *correct* hash model already exists in `src/main/services/content-hash-service.ts:~295-330` (role, plugin type, volume, pan, preset-state hash, MIDI hash per track) and is what freeze adopts.
- `audio_tracks` have **no render path at all** today.

So: freeze **shares the render plumbing** but gets its own artifacts, its own
render recipe, and its own table.

---

## 3. Design principles

1. **Never destroy state.** Missing ≠ deleted. No code path may delete saved plugin/patch/sample state because a dependency is absent (F1 is the anti-pattern). Unfreeze keeps the freeze artifacts until the user explicitly discards them.
2. **Observe, don't block.** Same philosophy as project binding: degraded states are detected and surfaced, never gates. A project with missing plugins opens and *plays* (frozen), instantly.
3. **The archive outlives the app.** A deep export must be useful with nothing but a zip tool: browsable WAVs, a generated `README.md`, a manifest that explains itself.
4. **Exact-what-you-hear fidelity.** Freeze artifacts are bit-honest: no RMS normalize, no limiter, no loudness "help". Acceptance tests assert this numerically (§11).
5. **The DB is the source of truth.** `track_freezes` rows are authoritative; the engine is reconciled to match at open (pattern: `ensureTrackExternalFx`). Never parse display names; the manifest, not folder names, drives restore (house rule).

---

## 4. The freeze model

### 4.1 Dual artifacts

| Artifact | Recipe | Purpose |
|---|---|---|
| **Per-scene mixdown** (`frozen/scenes/…`) | Byte-identical to today's render-cache path — playback-faithful, **includes bus FX** | Whole-scene playback fallback; feeds the *existing* import attach path unchanged; the "10-years-later" listenable artifact |
| **Per-track freeze stem** (`frozen/tracks/…`) | `sceneRenderOnly({trackIds: [one]})` with `normaliseByRMS: false`, **no limiter**, exact bar length, **fader-neutral** (§4.2) | Per-track degrade + seamless freeze/unfreeze substitution (§5) |

Two artifacts because they answer different questions: the mixdown is *"what
did this scene sound like?"* (fidelity including bus processing), the stem is
*"what did this track contribute?"* (substitutable on the original track).
Transitions are covered for free — a transition IS a scene
(`scene_type='transition'`, Migration 073).

`audio_tracks` get a **first-ever render path** via the same `trackIds`
mechanism — which also fixes the known Ableton-export fidelity gap for texture
tracks.

Format: WAV in v1. The manifest carries a `format` field per artifact so a
later phase can switch to FLAC via an engine transcode RPC without a schema
change.

### 4.2 The fader model — DECIDED 2026-07-19: fader-neutral stems

Stems are rendered with volume **and** pan neutralized, via a new C++
`neutralizeVolume` render guard mirroring the existing pan guard
(`SceneRenderer.cpp:352-353`, `panGuard` / `options.neutralizePan` — save,
neutralize, restore in RAII).

**The slider invariant (Steve's 20%/20L example):** a track sitting at volume
20% / pan 20L shows **20/20 in both frozen and live states**. Freeze/unfreeze
only swaps *what feeds the fader* — frozen stem clip vs MIDI→plugin chain —
and never moves the fader itself. Consequences:

- Toggling freeze is **audibly seamless** (when the freeze isn't stale).
- The user keeps live mix control over frozen tracks (Volume & Pan plugin stays active — §5.2).
- For out-of-app use, the manifest and generated `README.md` record the vol/pan values beside each neutral stem, so a DAW user can reconstruct the mix.

### 4.3 Per-track-type matrix

| Track kind | Freeze source | Notes |
|---|---|---|
| Synth/MIDI (`tracks`) | MIDI → instrument → insert FX, fader-neutral | Covers Surge XT and third-party instruments; plugin-owned tracks (ensemble, arp, bass, pad voices) freeze identically — ownership is app-level metadata, the render doesn't care |
| Sample (`sample_tracks`) | Same render path | Kit/sampler WAVs additionally bundled as assets (§6) so unfreeze works on the new machine too |
| Audio/texture (`audio_tracks`) | **New**: `trackIds` render | First render path for this table |
| Transition scenes | Same as scenes | Free — transitions are scenes |

---

## 5. Restore representation: `track_freezes` + same-track substitution

### 5.1 Migration 077: `track_freezes`

Shape modeled on `layer_stems` (latest migration today: `076_plugin_panel_order.ts`):

```sql
CREATE TABLE track_freezes (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL,
  scene_id      TEXT NOT NULL,
  track_id      TEXT NOT NULL,          -- DB UUID; kind disambiguates the table
  track_kind    TEXT NOT NULL CHECK (track_kind IN ('synth','sample','audio')),
  freeze_hash   TEXT NOT NULL,          -- content-hash-service inputs, EXCLUDING vol/pan
  wav_path      TEXT NOT NULL,          -- <userData>/audio/<projectId>/frozen/tracks/…
  plugin_deps_json TEXT NOT NULL,       -- [{identifier, name, format}] for the dep report
  is_active     INTEGER NOT NULL DEFAULT 0,  -- 1 = track currently playing its stem
  created_at    TEXT NOT NULL,
  UNIQUE (scene_id, track_id, freeze_hash)
);
```

No cross-table FK (track_id spans three tables). Rows travel inside
`project-data.json` and are ID-remapped on import like every other table.
Every query is scoped `AND project_id = ?` per the house rule.

**Freeze hash excludes vol/pan** deliberately: moving a fader must NOT mark a
fader-neutral stem stale (the stem doesn't contain the fader). Everything else
uses the `content-hash-service` inputs — MIDI hash, preset-state hash, sample
md5 — so any *sound-changing* edit flips the freeze to stale (⚠️❄️).

### 5.2 Same-track substitution (no sibling tracks, no mute burning)

Freezing a track in place:

1. `engine.audio.addClip` places the stem on the **same engine track** (`src/audio-engine/engine-mixins/audio.ts:30`, engine RPC `audio.addClip`, `IPCServer.cpp:2242`).
2. The instrument + insert FX chain is **disabled** (not removed — state untouched).
3. Volume & Pan stays live → the slider invariant (§4.2) holds.
4. `m_userMutedTracks` (`sas-audio-engine/src/TrackManager.h:389`) is **untouched** — freeze never burns the user's mute state, unlike today's import-attach path which mutes editable tracks.

Unfreeze is the exact inverse. `is_active` in the DB is authoritative; a
**DB-authoritative open-time reconciler** (pattern: `ensureTrackExternalFx`,
`src/main/services/track-fx-copy.ts`) makes the engine match the DB at every
project open — which is also what makes the same-machine degrade path (§7)
fall out for free.

### 5.3 Fallback ladder

Per-track stems are primary. The per-scene mixdown attach path (today's
behavior) is **retained** as the fallback for old archives and
damaged/missing stems. Worst case remains today's behavior: editable tracks,
missing plugins muted.

---

## 6. Deep Export format: `.sas` v3

One archive type. `formatVersion: 3` + `freezeLevel: 'full'` marks a deep
export; regular exports stay v2, and the Phase-0 asset fixes (§8.2) land
additively **under v2** so they ship without waiting for v3.

```
MyAlbumTrack.sas (ZIP)
├── manifest.json            # source of truth (never parse folder names)
├── project-data.json        # all tables incl. track_freezes (ID-remapped on import)
├── README.md                # generated, human-facing: track map, vol/pan table, restore notes
├── DEPENDENCIES.md          # existing v2 report, now incl. per-plugin freeze coverage
├── checksums.json           # md5 — MUST cover frozen/ and assets/ (not just DB + audio-tracks)
├── frozen/
│   ├── scenes/<slug>-<id8>.wav
│   └── tracks/<sceneSlug>/<trackSlug>-<id8>.wav
├── assets/<md5>.wav         # drum-kit + sampler WAVs, content-addressed
└── audio-tracks/…           # existing v2 raw/processed texture files
```

New manifest sections (sketch):

```jsonc
{
  "formatVersion": 3,
  "freezeLevel": "full",
  "freeze": {
    "scenes": [{ "sceneId": "…", "archivePath": "frozen/scenes/…", "format": "wav" }],
    "tracks": [{
      "trackId": "…", "sceneId": "…", "trackKind": "synth",
      "archivePath": "frozen/tracks/…", "freezeHash": "…",
      "faderNeutral": true, "volume": 0.2, "pan": -0.2,
      "pluginDeps": [{ "identifier": "…", "name": "Diva", "format": "VST3" }]
    }]
  },
  "assets": {
    "referencedFiles": [{
      "md5": "…", "archivePath": "assets/<md5>.wav",
      "originalPath": "/example/samples/kick.wav", "referencedBy": ["plugin_data:…"]
    }]
  }
}
```

Asset restore is deliberately dumb: files unpack to
`<userData>/user-samples/restored/<slug>/` where the existing
`reRootSamplePath` (`src/main/services/drum-kit-service.ts`) already resolves
them — **zero new resolution logic**.

Slugs + 8-char id suffixes make `frozen/` browsable by a human; the manifest
remains the only thing restore reads. zip64 (archives > 4 GB — plausible with
per-track WAV stems) is flagged as a **Phase-2 validation work item**; the
writer must fail loudly, not truncate, until verified.

---

## 7. Restore & degrade flows

**Fresh machine (T1):** import unpacks stems into the local freeze store,
inserts `track_freezes`, and the reconciler activates stems for every track
whose `pluginDeps` are unavailable. The project opens *playing correctly*,
frozen. A **Restore Report** banner summarizes: n tracks live, m frozen
(missing: Diva, Serum), k assets restored — with an expandable per-track table.

**Same-machine plugin death (T2):** nothing special happens at the moment of
death. At next project open the reconciler finds `pluginDeps` unsatisfied,
activates the stored stems, and shows the same Restore Report. The app
**never auto-renders at open** (a render takes minutes and holds the global
render lock) — it only *activates stems that already exist*. Local-first
freeze (§9, P4) is what makes stems likely to exist before disaster.

**Old archives / damaged stems:** per-scene mixdown attach (today's path),
then editable-only. Each rung is strictly better than the one below it; no
rung destroys anything.

---

## 8. Unfreeze & safety rails

### 8.1 Unfreeze (explicit, never silent)

- After a plugin (re)install, `rescanAvailableFx` re-evaluates `pluginDeps`; satisfied frozen tracks get a "ready" ❄️→✅ badge and the banner offers **"Unfreeze N tracks"**. One click per track, or bulk.
- Unfreeze re-enables the plugin chain, removes the stem clip, flips `is_active` — and **keeps** the freeze row + WAV (principle 1). "Discard freeze" is a separate, explicit action that reclaims disk.
- **Never silent auto-unfreeze on RESCAN**: a rescan alone must not change what's audible. The user chose frozen playback; only the user un-chooses it.
- **REVISED 2026-07-26 — sound edits auto-unfreeze.** Editing a frozen track's *sound* (MIDI write/clear/generate, preset/patch apply, instrument or drum-kit swap, role change, external-FX add/remove/bypass, built-in FX chain edits) **lifts the freeze first** so the edit is audible — the edit IS the user un-choosing frozen playback; leaving the stem playing would make the edit inaudible. When the freeze *cannot* be lifted (original plugins provably missing) the **edit is refused** with the plugin names + install/rescan/discard remedy, and the frozen audio keeps playing unchanged. Implementation: `autoUnfreezeForSoundEdit` in `track-freeze-service.ts`, wired at the tool gate (`findTrackBySelector` + `SOUND_EDIT_TOOL_ACTIONS`), the shared host/panel services (`writeMidiClipToTrack`, `applyDrumKit`, external-FX writes, `setPluginState`/`setRawPluginState`/`setTrackRole`/`loadSynthPlugin`/`removePlugin`/`setTrackInstrumentSampler`, `clearMidi`), and the UI preset-apply IPC. Renderer is poked via `freeze:auto-unfrozen` (toast + ❄ badge refresh). Staleness (⚠️❄️) remains as the belt for edits that bypass every gate (direct DB writes, undo, import). Guard test: `src/main/services/__tests__/freeze-edit-guard.test.ts`.

### 8.2 Phase-0 safety rails (ship first, independently)

These fix active data-loss regardless of whether freeze ever ships:

1. **Preserve-missing merge guard** in `refreshTrackExternalFxBlob` (F1): when the engine reports a plugin absent, keep its saved blob entry; never `store.del()` because the list came back empty. Regression test required.
2. **Session read-only capture** for tracks that failed to load — their persisted state is not rewritten by any refresh during that session.
3. **Blacklist-vs-missing disambiguation** in the scan cache + dependency report ("Serum: not installed" vs "Serum: blacklisted after crash" — different user actions).
4. **Store `createIdentifierString`** in the external-FX blob (F2) so identity survives itemID churn.
5. **Bundle kit/sampler WAVs, fix audio-texture export via `resolveAudioPath`, export `offset_samples`/`cue_points_json`** (F4-F6) — additive under v2.

---

## 9. UX surfaces

- **File → Deep Export…** (alongside Save As): freeze-freshness check → render-what's-stale (progress per scene/track, cancellable) → write → auto-verify → "✅ Verified · 14 tracks frozen · 212 MB".
- **Track chips:** ❄️ frozen · ❄️! frozen-because-missing (dep names on hover) · ⚠️❄️ stale · ✅❄️ ready-to-unfreeze.
- **Scene freeze = a batch of track freezes** (decided with Steve 2026-07-25).
  There is exactly ONE freeze primitive — the track. The scene header shows a
  **derived** aggregate ("3/5 ❄️" — all / some / none frozen; it stores no
  freeze state of its own) and offers **"Freeze scene" / "Unfreeze scene"**,
  which simply fan out to the same per-track freeze service the drawer tab
  calls (skipping tracks already in the target state; per-track failures
  report individually, never all-or-nothing). Same shape at the agent surface:
  a scene-scoped tool composes the track tool. Transition scenes get this for
  free — they ARE scenes.
- **Track-drawer "Freeze" tab** (decided with Steve 2026-07-25 — the
  per-track granular surface alongside the scene batch): the drawer's tab row becomes
  **FX · History · Import · Edit · Freeze**. The Freeze tab is the per-track
  freeze surface — status + the toggle in one place:
  - **Status block:** live / ❄️ frozen (date, stem duration) / ❄️! frozen with
    missing deps (plugin names + install-vs-rescan remedy) / ⚠️❄️ stale (what
    changed: MIDI, preset, sample — from the freeze-hash diff).
  - **One primary action:** "Freeze track" ⇄ "Unfreeze track" (unfreeze
    disabled with the remedy note while deps are missing). Secondary:
    "Re-freeze" when stale, "Discard freeze" (explicit disk reclaim, §8.1).
  - **Frozen tracks lock their sound-editing surfaces:** the FX and Edit tabs
    (and the 🎲 preset shuffle) render disabled with a "❄️ Frozen — unfreeze
    to edit" notice while the freeze is active — the plugin chain is disabled,
    so those edits would be inaudible; offering them frozen is a lie. The
    **mixer surface stays fully live** (volume, pan, mute, solo): freeze only
    swaps what feeds the fader (§4.2/§5.2 — V&P plugin stays active,
    `m_userMutedTracks` untouched), so mixing a frozen track needs no special
    handling at all. Agent-driven sound edits AUTO-UNFREEZE the track first
    (§8.1 revision 2026-07-26; refused with the remedy when deps are
    missing); anything that slips past every gate still
    marks the freeze ⚠️❄️ stale via the hash (§8.1) — the lock is UX, the hash
    is the invariant.
- **Restore Report banner** on degraded open (one line + expandable table; dismissable, re-openable from the project menu).

```
┌────────────────────────────────────────────────────────────┐
│ ❄️ Restored frozen: 4 of 9 tracks playing from freeze      │
│    (missing: Diva VST3, Serum VST3) · 12 samples restored  │
│                                  [Details ▾] [Dismiss]     │
└────────────────────────────────────────────────────────────┘
   Bass        ❄️! Diva missing      [frozen 2026-07-19]
   Lead        ❄️! Serum missing     [frozen 2026-07-19]
   Drums       ▶ live (kit restored from assets/)
```

Local-first freeze (P4) additionally allows *manual* freeze as a CPU lever —
same chips, same machinery, user-initiated per track/scene.

---

## 10. Verification & trust

- **Auto-verify after every deep export**: re-open the just-written zip (yauzl) + full `bundle-integrity` checksum pass. Costs seconds after minutes of rendering; a backup that fails verification is reported as a **failed export**, not a warning.
- **`project_verify_backup` deep mode**: freeze coverage per track (which tracks would be silent on a plugin-less machine), asset completeness (every `plugin_data` sample reference resolved into `assets/`), and a per-machine dependency report (what THIS machine is missing to fully unfreeze).
- **`project_restore_drill`**: scratch-import the archive into a temp project and diff against the live DB — the "actually test your backups" tool. Explicit/occasional by design, not part of every export.
- One-line result in the UI, expandable table for detail; agent surface gets the full structured report.

---

## 11. Testing strategy (hard requirement: not just unit tests)

| Layer | What | Key assertion |
|---|---|---|
| Unit | hash exclusion rules, manifest build, guard logic | freeze_hash ignores vol/pan; F1 guard preserves blobs |
| **Component round-trip** | real in-memory SQLite + real zips: export → import → re-export | table-for-table equality after ID remap; checksums cover `frozen/` + `assets/` |
| **Real-engine (`test:engine`)** | render → freeze → substitute → unfreeze on the live engine | **numeric loudness**: `sas-audio-tool loudness`/`analyze` (`sas-audio-tool/src/cmd_loudness.cpp`, `cmd_analyze.cpp`) asserts stem RMS/peak within tolerance of the live track (fader-neutral: stem + fader ≈ live), and NO −14 dBFS normalization fingerprint. Null-style test: frozen vs live scene renders match within tolerance. ⚠️ port-collision gotcha: never run `test:engine` while a dev app instance is up |
| **Missing-plugin simulation** | new structural seam: env-gated plugin-hiding in the scan/list path (e.g. `SAS_TEST_HIDE_PLUGINS="Diva,Serum"`), honored at the enumeration chokepoint | CI can exercise T1/T2 flows with no plugin uninstalls; **structural** seam, per the no-error-string-matching house rule |
| Playwright E2E | export → wipe store → import → Restore Report → unfreeze | chips/banner appear; audio state via engine RPC |
| **Errantry** | specs for new agent tools (`project_deep_export`, `track_freeze`/`unfreeze`, verify deep mode) | friction baselines; tools discoverable + envelopes legible on both surfaces |

New tools register through `ToolRegistry` (both surfaces atomically), use
`mkRemediation` categories, `requireProjectAsync` gates, and get coverage-ledger
entries — the standard obligations.

---

## 12. Phasing (each phase ships standalone)

| Phase | Size | Contents | Standalone value |
|---|---|---|---|
| **P0 — stop losing data** | S | §8.2 rails: F1 empty-guard + regression test, kit/sampler WAV bundling, audio-texture `resolveAudioPath` fix, cue/offset export, blacklist-vs-missing, `createIdentifierString` in blob | Data loss stops even if freeze never ships |
| **P1 — freeze foundation** | M | Migration 077, freeze hash, `track-freeze-service`, C++ `neutralizeVolume` guard, agent tools + ledger entries | Agent-driven per-track freeze works locally |
| **P2 — deep export v3** | M | `freezeLevel`, manifest v3, `assets/`, `README.md`, auto-verify, File-menu entry + progress, `project_verify_backup` deep mode | The single-file total backup exists |
| **P3 — per-track restore + unfreeze** | M | import remap, same-track substitution, open-time reconciler, Restore Report, chips/badges, unfreeze flow | Fresh-machine + same-machine degrade both work |
| **P4 — parity + polish** | S–M | local-first in-place degrade, manual freeze UX (the drawer **Freeze** tab, §9 — an SDK panel-core surface + host freeze/unfreeze/status methods with ledger entries), `project_restore_drill`, FLAC via transcode RPC, cancel wiring | Freeze becomes a daily tool, not just insurance |

### Honest limitations (known, accepted for v1)

- Loop-boundary tails: effects tails at the loop seam are cut at exact bar length (same as today's renders).
- zip64 unverified until the Phase-2 work item lands (writer must fail loudly meanwhile).
- Export progress is a single string channel (no per-artifact progress bars in v1).
- Render cancel is not wired end-to-end today; P4 item.

---

## 13. Explicitly out of scope

- **Plugin binaries in the archive** — licensing prohibits it; `pluginDeps` + the dependency report are the answer.
- **Auto-unfreeze on plugin RESCAN** — rejected on principle (§8.1). (Sound EDITS auto-unfreeze as of the 2026-07-26 revision — see §8.1; the edit is the user un-choosing frozen playback.)
- **FLAC in v1** — manifest is ready for it; transcode RPC is P4.
- **Relink UI for arbitrary user files** — T4 is narrowed by asset bundling (F4/F5); a general relink browser is a separate feature.
- **Freezing MIDI/automation data to audio permanently** — freeze is always reversible by construction; there is no "flatten" mode.

## 14. Open questions for Steve

1. **Deep-export scope selector** — always whole-project, or allow scene-subset deep exports (e.g. just the album track you're archiving)?
2. **Freeze-store retention** — keep how many stale freeze generations per track before pruning? (Proposal default: latest fresh + latest stale.)
3. **Menu naming** — "Deep Export…" vs "Backup Project…" vs "Export Archive…"? (README/manifest say "deep export" regardless.)
4. **P4 manual freeze surface** — per-track freeze buttons in every panel drawer, or scene-level freeze only (per-track stays agent-only)?
5. **Verify cadence nudges** — should the app suggest a `project_restore_drill` occasionally (e.g. after N deep exports), or stay fully passive?
