# Local Samples — importing your own sample packs

> **Status:** Phase 0 + Phase 1 (drums) shipped on branch `local-samples`; Phase 2 (pitched
> instruments) and Phase 3 (management, backup/restore) designed below and in progress.
> **Scope:** Let an owner of commercial sample packs (Splice/Loopmasters-style WAV folders)
> use them in the **drum** and **instrument** plugins, **strictly separated** from the
> distributed S&S packs.
> **Audience:** maintainers. File paths are cited against this repo.

---

## 0. The one-paragraph version

You own big sample collections; you want them in S&S without them ever getting tangled up with
the packs we ship. The design: a separate on-disk root `<userData>/user-samples/` (a sibling of
the stock `sample-packs/` dir and the `samples/` clip library — neither of which ever touches
it), an **app-level import wizard** that bulk-imports a whole folder at once (not one file at a
time), mapping *your* folders onto *our* roles/categories with smart suggestions you can correct,
and a **copy-on-import** model so deleting your originals never breaks anything. Imported packs
are materialised in the **exact on-disk layout the plugin resolvers already read**, so they show
up as additional sample roots with zero special-casing. The whole `user-samples/` tree is
self-contained (audio + manifests + learned mappings), so backing it up is just zipping one
folder.

---

## 1. Answers to the six requirements

| # | You asked | Answer |
|---|-----------|--------|
| 1 | **Slick import to existing categories** | App-level wizard: pick a folder → fast scan → review table mapping *your* folders onto our 24 drum roles (28 instrument categories in Phase 2), auto-suggested via an alias table + learned corrections, with per-folder dropdown overrides → commit. |
| 2 | **One sample at a time?** | **No.** Whole-folder bulk import, grouped by sub-folder, with a single per-folder role choice covering every file in it. |
| 3 | **Never mixed with distributed** | Separate root `<userData>/user-samples/` — a sibling of `sample-packs/` and `samples/`. Pack installs (`rm -rf` + rename) and library sync never look there. Provenance is *which root a sample came from*. |
| 4 | **No missing-file errors if removed** | **Copy-on-import** — originals become disposable. In-app removal runs a usage check first (Phase 3) and warns "N tracks across M projects will fall silent." The engine sampler already degrades to silence (no crash) as a backstop. |
| 5 | **Pitched samples or only one-shots?** | **Both.** Drums = one-shots (Phase 1). Pitched = single-zone key-mapped instruments (Phase 2) — the engine's `SamplerPlugin` repitches a root note across the keyboard. Multi-zone (SFZ) is v2. |
| 6 | **Can I back up a painstaking import?** | **Yes.** `user-samples/` is fully self-contained. "Back Up My Samples…" zips it; "Restore…" merges with md5 dedupe (Phase 3). The zip is portable across machines. |

---

## 2. Architecture

### 2.1 On-disk layout

```
<userData>/user-samples/                  ← owned by UserSampleLibraryService; nothing else writes here
  _alias-overrides.json                    ← learned folder→role corrections (rides with backups)
  drums/<pack-slug>/                       ← ONE imported pack = ONE resolver root
    _pack-version.json                     ← marker: { "version": "1", "userPack": true, "packId": ... }
    _import-manifest.json                  ← THE pack registry (no DB table)
    kick/VB_Kick_01.wav   + VB_Kick_01.txt ← generated prompt sidecar (semantic pick)
    snare-standard/...
  instruments/<pack-slug>/                 ← per-pack root (Phase 2)
    _pack-version.json
    _import-manifest.json
    pianos/vb-grand/manifest.json + VB_Grand_C3.wav
```

Why a **sibling**, never nested:

| Dir | Owner | Lifecycle |
|-----|-------|-----------|
| `<userData>/sample-packs/` | `PackDownloadService` | **`rm -rf` + atomic rename on every (re)install** — anything nested here is destroyed |
| `<userData>/samples/` | `sample-ingestion-service` | walked + mutated by library sync |
| `<userData>/user-samples/` | `UserSampleLibraryService` | **only** this feature touches it |

`getConsistentUserDataPath()` (`src/shared/paths.ts`) is the root resolver; `user-samples/` sits
right next to the other two.

### 2.2 Why "one pack = one resolver root"

The drum resolver (`sas-drum-plugin/src/kit-resolver.ts`) treats the **immediate parent folder of
each `.wav`** as the role, and the instrument resolver
(`sas-instrument-plugin/src/instrument-resolver.ts`) scans `<category>/<id>/manifest.json` and is
**cache-keyed per root by `_pack-version.json`**. Neither tolerates an extra "pack-slug" path
level wedged in. So instead of one root holding many packs, **each imported pack is its own
root**, and the plugin scans *all* roots (stock + every user pack) and merges them. This was the
Phase 0 change:

- `SampleRootSource` widened to `string | string[] | (() => Promise<string | string[] | null>)`.
- `getCache()` scans each root independently and merges by-folder pools (distributed first, user
  after); one root failing is skipped, not fatal; identical roots de-duped.
- The drum panel builds the root list from `getSamplePackRoot('sas-drum-pack')` +
  `host.getUserSampleRoots?.('drums')`.

Downstream code (generate, shuffle, role discovery) is **origin-agnostic** — it just sees bigger
role pools. Pinned by `sas-drum-plugin/__tests__/kit-resolver-multiroot.test.ts`.

### 2.3 The host API (SDK 2.20.0)

Two optional `PluginHost` methods (both type copies — `sas-plugin-sdk/src/types/plugin-sdk.types.ts`
and `sas-app/src/shared/types/plugin-sdk.types.ts`):

```ts
getUserSampleRoots?(kind: 'drums' | 'instruments'): Promise<string[]>;  // per-pack roots, [] when none
openSampleImportWizard?(kind: 'drums' | 'instruments'): void;           // renderer dispatches a CustomEvent
```

Main impl in `plugin-host-mixins/host-services.ts`; the renderer proxy dispatches
`OPEN_SAMPLE_IMPORT_WIZARD_EVENT` so the app-level wizard (mounted once in `WorkstationPage.tsx`)
opens. Library changes are broadcast on the **existing `pack:progress` channel** with synthetic
packIds `user:drums` / `user:instruments`, so plugin panels refresh through the same subscription
they already hold for stock packs — no new event plumbing.

### 2.4 Schemas

`_import-manifest.json` (`UserImportManifest`, `schemaVersion: 1`) **is** the pack registry — no
DB table, no migration. Deleting the folder removes the pack cleanly on the next scan. Key fields:
`packId` (`user-<kind>-<slug>`), `kind`, `displayName`, `slug`, `mapping` (source folder → role),
`files[]` (`relPath`, `originalPath`, `md5`, `sizeBytes`, `target`, + pitched-only `rootMidi` /
`rootSource`), `stats`. `_pack-version.json` is bumped on every mutation (the instrument
resolver's cache key). `_alias-overrides.json` stores per-kind learned folder-token → role maps
so a correction you make once is suggested forever (and rides with backups).

---

## 3. Import flow (scan → review → commit)

1. **Scan** (`UserSampleImportService.scanSource`): recursively walk the chosen folder (skipping
   dot/underscore/symlinked dirs), hash every importable file (bounded concurrency), group by
   immediate parent folder, suggest a role per group (`sample-import-classifier.ts`), flag md5
   duplicates against already-imported packs, and **report what was skipped** (non-WAV audio +
   counts + formats; non-audio). The heavy per-file detail stays main-side keyed by a `scanId`;
   the wizard gets a small display payload.
2. **Review** (`UserSampleImportWizard.tsx`): a table of *your folders ↔ role dropdowns*, with
   file counts/sizes, duplicate badges, a "skip" option for folders that don't map, a pack-name
   field, a "skip duplicates" toggle, and a banner naming any non-WAV files that **can't** be
   imported (so nothing drops silently).
3. **Commit** (`UserSampleImportService.commitImport`): stage the whole pack under a sibling
   `.staging-*` dir, copy WAVs into `<role>/`, write `.txt` prompt sidecars + `_import-manifest.json`
   + `_pack-version.json`, then **atomically `fs.rename` staging → final**. Any failure before the
   rename leaves the library untouched (the staging dir is removed). Role corrections are persisted
   as learned aliases. A `user:<kind>` broadcast tells panels to re-scan.

**Atomicity guarantee:** a commit either fully publishes or leaves the prior library byte-for-byte
unchanged. Covered by `user-sample-import-service.integration.test.ts`.

---

## 4. Pitched samples (Phase 2 — shipped)

The engine's `SamplerPlugin` is multi-zone, key-mapped, root-note-repitched and polyphonic, but
has **no velocity layers and no loop points**. v1 imports a pitched sample as a **single-zone
instrument**: one sample stretched across the whole keyboard from a root note. The root note is
resolved by a chain (first hit wins), each recorded in the pack manifest's `rootSource` for
debuggability:

1. WAV **`smpl`** chunk `MIDIUnityNote` (the authoritative tag pro packs embed).
2. WAV **`inst`** chunk `UnshiftedNote`.
3. WAV **ACID** chunk root (only when NOT a pure one-shot — a one-shot's root is nominal).
4. **Filename note token** — `C3`, `F#2`, `Ab4`, `C-1` (octave convention **C4 = 60**).
   Pitch-class-only tokens (no octave) are deliberately NOT auto-matched — too many false
   positives from stray single letters.
5. Opt-in **"Analyze pitch"** toggle in the wizard — `sas-audio-tool detect-key` per unresolved
   file (pitch class only; octave snapped nearest 60; confidence < 0.4 → default). Off by
   default since it spawns the tool per file.
6. Default **60** (middle C).

The chunk parsing is a hand-rolled RIFF walker (`wav-chunk-reader.ts`, `readWavChunks`) — no new
dependency, tolerant of truncated/malformed files. The import writes a single-zone `manifest.json`
exactly per `sas-instrument-plugin/src/manifest-types.ts` (`zones: [{ sample, root_midi,
min_midi: 0, max_midi: 127 }]`, `loop: null`, `open_ended: false`) inside
`<category>/<instrument-id>/`, which is the resolver's manifest-folder shape (the flat shape
would force `root_midi: 60` and lose detection). The instrument resolver gained a multi-root
`loadLibraries(roots[])` that loads each root via the existing per-root cache and merges + tags
origin. Per-file manual root-note override in the wizard is a v2 refinement; v1 relies on the
detection chain + the recorded `rootSource`.

---

## 5. Management, removal, backup (Phase 3 — shipped)

- **Manage Imported Packs** (Settings → "Sample Library"): table of name/kind/counts/size/date;
  Remove → usage-confirm.
- **Usage check** (`user-sample-usage-service.ts`): an app-level query over `plugin_data`
  (`key LIKE 'track:%:samplePath' OR 'track:%:soundHistory'` AND `value LIKE '%'||?||'%' ESCAPE
  '\'`, escaping `%`/`_` in the pack-root param), split in JS into currently-armed vs history-only,
  joined to `projects` for names → "N tracks across M projects will fall silent." Any `tracks`-table
  join carries `project_id` per the scoping rule.
- **Backup / Restore**: "Back Up My Samples…" zips `user-samples/` via `archiver`; "Restore…"
  unzips to a staging dir, merges with md5 dedupe, slug-suffixes on conflict, broadcasts. The
  cross-machine absolute-path caveat is handled by a **re-root fallback** in
  `plugin-host-mixins/instrument.ts`: if a sample path is missing but contains `/user-samples/`
  (or `/sample-packs/`), re-join the suffix onto the current machine's root. One choke point fixes
  restore for both plugins.

---

## 6. Format research verdict

This is the part you asked us to dig into: *what sample-pack formats are standardised enough to
support, and should we extend the sampler for any of them?*

### 6.1 What the engine can already play vs. what we can ingest

The engine's `SamplerPlugin` decodes **WAV, AIFF, FLAC, MP3, OGG** at playback (its
`AudioFormatManager`). So at the *playback* layer, format is mostly a non-issue. The constraints
are entirely in the **ingest/resolver** layer:

| Constraint | Where | Detail |
|---|---|---|
| Drum resolver lists **`.wav` only** | `kit-resolver.ts` (`listAudioFiles({ extensions: ['.wav'] })` + `\.wav$ → .txt` sidecar regex) | A non-WAV in a role folder is never listed → never picked |
| Instrument resolver lists **`.wav` / `.flac`** | `instrument-resolver.ts` | Slightly wider, still not universal |
| The bundled CLI **`sas-audio-tool convert` is WAV-only** | `sas-audio-tool/src/cmd_convert.cpp` → `sas::wav::read` → **`dr_wav`** | It cannot *read* aiff/flac/mp3/ogg, so it can't transcode them |

### 6.2 WAV and FLAC are imported, the rest is reported

A FLAC file is written into the pack as a WAV with the same samples (`sas-audio-tool decode`), so the resolvers' `.wav`
filters find it. One that cannot be read is named and left out; the others are imported. What follows is why the first
version took WAV only.

The original plan assumed we'd transcode non-WAV → WAV on import via `sas-audio-tool convert`.
**That is impossible:** the tool is built on `dr_wav` (a WAV-only decoder). And bringing in ffmpeg
or a Python transcoder is explicitly off the table (runtime bloat). So:

- **v1 imports WAV only.** Commercial *one-shot* drum packs are overwhelmingly WAV, so this covers
  the common case.
- The scanner **reports** every non-WAV audio file it skipped (count + extensions) in the review
  table, so nothing drops silently — you see exactly what was excluded and why.

### 6.3 The v2 path is *not* transcoding — it's widening the resolver

Because the engine **already decodes** aiff/flac/mp3/ogg at playback, supporting them needs **no
transcode and no quality loss** — only two small resolver changes:

1. Widen `listAudioFiles` extensions in each resolver.
2. Generalise the drum sidecar regex `\.wav$` → `\.[^./]+$`.

That's strictly better than the original transcode plan (no extra disk, no re-encode artifacts).
It's deferred from v1 only because it touches shared resolver behaviour for *stock* packs too and
deserves its own regression pass. (If a CLI decoder is ever wanted anyway, `dr_libs` already ships
header-only `dr_flac.h` / `dr_mp3.h` next to `dr_wav` — a low-cost `sas-audio-tool` extension.)

### 6.4 Multi-sample instrument formats

| Format | What it is | Verdict | Why |
|---|---|---|---|
| **SFZ** | Open text format: `<region>` opcodes (`sample`, `lokey`, `hikey`, `pitch_keycenter`, …) | **v2 — supported subset** | Maps ~1:1 onto our existing `InstrumentZone`/manifest model. A parser that reads the core opcodes and **materialises** zones into our `manifest.json` (collapsing velocity layers, since the engine has none) is the natural multi-zone path. No engine change. |
| **DecentSampler** (`.dspreset`) | XML, SFZ-like | **v2 — maybe** | Similar zone model; XML instead of opcodes. Lower priority than SFZ (smaller install base). |
| **SF2 / SF3** (SoundFont) | Binary RIFF; samples + generators + modulators + built-in effects | **Skip** | Heavy binary parse; encodes envelopes/filters/LFOs our sampler can't honour, so import would silently lose most of the instrument's character. Poor fidelity-to-effort ratio. |
| **EXS24 / Kontakt (NKI/NKS) / Battery** | Proprietary, closed, DRM-adjacent | **Skip** | Undocumented / encrypted; legally and technically out of scope. NKS is a metadata standard *around* Kontakt, not a sample format we can read. |
| **REX / REX2** (ReCycle) | Sliced-loop format | **Skip** | A *loop-slice* format, not a multisample instrument; overlaps the loops plugin's domain, needs the proprietary REX SDK. |
| **MPC / Maschine programs** | Pad-kit mappings (`.xpm`, etc.) | **Skip (v1)** | Pad→sample maps could in principle drive a *drum* import, but the formats are fragmented across HW generations; the folder-of-WAVs path already covers the same content. Revisit only on demand. |

**Bottom line:** WAV one-shots (drums) and single-WAV pitched instruments cover the vast majority
of commercial content today. **SFZ** is the one multi-sample format worth a real parser, and it
slots cleanly into the existing zone model as v2. Everything else is either skip-worthy
(proprietary/lossy) or better served by the resolver-widening described in §6.3.

---

## 7. Roadmap

| Phase | Scope | Status |
|---|---|---|
| 0 | Multi-root resolver + host API + spike validation | ✅ shipped |
| 1 | Drums end-to-end (scan/commit/wizard/panel wiring) | ✅ shipped |
| 2 | Pitched single-zone instruments (WAV chunk root-note chain) | ✅ shipped |
| 3 | Manage/remove + usage check + backup/restore + re-root | ✅ shipped |
| v2 | Non-WAV via resolver widening; SFZ-subset → multi-zone; reference-in-place mode; configurable library root; custom roles; per-file removal + root-note override | 🔵 future |

---

## 8. File index

| File | Role |
|------|------|
| `src/shared/constants/user-sample-import.ts` | Kinds, synthetic packIds, open-wizard event, drum folder-alias seed table |
| `src/shared/types/user-samples.types.ts` | Manifest / marker / scan / commit / summary schemas |
| `src/main/services/user-sample-library-service.ts` | Owns `user-samples/`: pack roots, listing, removal, version bump, alias overrides, broadcasts |
| `src/main/services/sample-import-classifier.ts` | PURE: folder→role/category suggestion, filename tokenisation, sidecar prompt synthesis, root-note helpers |
| `src/main/services/wav-chunk-reader.ts` | PURE dependency-free RIFF walker: `smpl` / `inst` / `acid` chunks |
| `src/main/services/user-sample-import-service.ts` | `scanSource` + atomic `commitImport` (drums → role folders + sidecars; instruments → `<category>/<id>/manifest.json` + root-note detection) |
| `src/main/services/user-sample-usage-service.ts` | "What breaks if I remove this pack?" — plugin_data query across all projects |
| `src/main/handlers/user-samples.ts` | IPC: scan / commit / list-packs / remove-pack / check-usage / backup / restore |
| `src/renderer/components/UserSampleImportWizard.tsx` | App-level import wizard modal (drums + instruments) |
| `src/renderer/components/Settings/SampleLibrarySection.tsx` | Settings → "Sample Library": import / manage / remove-with-usage-warning / backup / restore |
| `src/main/services/plugin-host-mixins/instrument.ts` | `reRootSamplePath` cross-machine fallback at the drum-kit + sampler chokepoints |
| `sas-drum-plugin/src/kit-resolver.ts` | Multi-root scan + merge |
| `sas-drum-plugin/DrumGeneratorPanel.tsx` | Panel wiring: user-pack gate, refresh, "Import Samples" button |
| `sas-instrument-plugin/src/instrument-resolver.ts` | `loadLibraries(roots[])` multi-root merge + origin tag |
| `sas-instrument-plugin/InstrumentGeneratorPanel.tsx` | Panel wiring: user-pack gate, cache-invalidate refresh, "Import Samples" button |
| `sas-app/src/shared/types/plugin-sdk.types.ts` + `sas-plugin-sdk/src/types/plugin-sdk.types.ts` | `getUserSampleRoots` / `openSampleImportWizard` (SDK 2.20.0) |
