# `.sasproj` — project archive format

> **Naming since migration 067.** The portable zip this page describes is now the **`.sas`** document: the file
> users saved, opened and shared (S-591C deleted its writer, `project-document-save.ts` / `project-export-service.ts`;
> a legacy `.sas` is refused before it is read, D-672, and the app saves only `.sasproject` packages). **`.sasproj`** now names the engine's hidden working file, the engine's Edit XML under
> `<userData>/projects/`, which users never see. The archive format is unchanged; the `SasProj*` type names and the
> `.sasproj` file names below are the old naming. The `project.sas` inside a v1 archive is the old engine backup,
> not a nested document.

A `.sasproj` file is the portable export/import format for a Signals & Sorcery
project: a **zip archive** containing a JSON manifest, the full project data as
JSON, and the binary audio assets. Import reconstructs the engine project from
the JSON (it does **not** replay an engine binary), so a `.sasproj` is
self-describing and portable across machines.

- **Types (source of truth)**: `src/shared/types/sasproj.types.ts`
- **Export**: project-export path (writes the archive)
- **Import**: none. The legacy importer (`project-import-service.ts`) was removed in #591 C; a `.sas` /
  `.sasproj` is refused before it is read (D-672).
- **Current format version**: `2`

## Archive layout

```
my-project.sasproj            (zip)
├── manifest.json             SasProjManifest — header, asset index, plugin deps
├── project-data.json         SasProjData — scenes, chords, tracks, MIDI, …
├── samples/…                 library sample files referenced by md5
├── audio/raw/…               per-audio-track raw recordings
├── audio/processed/…         per-audio-track processed audio
└── project.sas               (format v1 only — deprecated; see below)
```

## `manifest.json` (`SasProjManifest`)

| Field | Meaning |
|---|---|
| `formatVersion` | `1` original · `2` adds `pluginDependencies` + per-track `pluginId`, and stops writing the engine backup |
| `appVersion`, `exportedAt` | provenance |
| `project` | `{ name, originalId, tempo, timeSignatureNum, timeSignatureDen }` |
| `assets.samples[]` | `SasProjSampleAsset` — `{ originalId, displayName, archivePath, md5, category, bpm, keyTonic, keyMode, durationSeconds, fileSizeBytes }`. `archivePath` is **null when the file was missing at export time** (import tolerates this). |
| `assets.audioTracks[]` | `SasProjAudioTrackAsset` — `{ originalId, rawArchivePath, processedArchivePath }` (either may be null) |
| `assets.engineProjectBackup?` | `'project.sas'` — **deprecated in v2**; import rebuilds the engine from `project-data.json` and never reads it. Kept optional so pre-v2 archives still import. |
| `pluginDependencies?` | `SasProjPluginDependency[]` — `{ pluginId, displayName, version, sourceUrl, generatorType }`, so import can warn about missing plugins |

## `project-data.json` (`SasProjData`)

Holds the full musical content (see the types file for exhaustive fields):

- `scenes[]` (`ExportedScene`) — name, position, `lengthBars`, color, the LLM
  contract (`genre`/`extractedKey`/`extractedProgression`/`extractedBpm`/`contractPrompt`),
  and `chordProgressionId`.
- `chordProgressions[]` (`ExportedChordProgression`) — `keyTonic`/`keyMode`,
  `barsPerChord`, `seed`, and `chords[] { root, quality, position }`.
- `tracks[]` (`ExportedTrack`) — `sceneId`/`transitionId` ownership, `role`,
  `contentType`, `pluginType`/`pluginId`/`instrumentPluginId`, `presetState`,
  volume/pan/lock, and generation metadata (`seed`, `midiHash`, `bars`). MIDI is
  carried as `MidiClipData` (`{ startTime, endTime, notes: MidiNoteData[] }`,
  each note `{ pitch, startBeat, durationBeats, velocity, channel }`).
- `transitions?` — legacy, no longer written (the old transitions system was
  removed); archives that still carry it, with layer tracks keyed by
  `transitionId`, import as before.
- `arrangement?` (S-230) — the project's one arrangement as
  the arranger contract's document. Optional and additive, so archives without it
  still import.

## Import semantics (what `importProject` does)

1. **New identity, ID remap.** A fresh `projectId` is minted and every internal
   id (scene/track/chord/transition) is remapped, so importing the same file
   twice yields two independent projects.
2. **Stable document identity.** A `document_id` (migration 067) is preserved
   from the manifest so *re-opening the same file* recognizes the same document
   instead of duplicating it.
3. **Sample dedup by md5.** Samples already in the library (same `md5`) are
   reused rather than re-imported; the library is project-independent.
4. **Defensive normalization.** Legacy track roles are normalized (mirrors
   migration 056); out-of-range scene `lengthBars` are coerced to a supported
   value with a warning (mirrors migration 059).
5. **Missing-asset tolerance.** A null/absent `archivePath` is recorded as a
   warning, not a hard failure — the project imports with that asset flagged.
6. **Atomicity.** On any failure the import rolls back fully via
   `cleanupPartialImport()` — cascade-delete the partial project row and remove
   the new project's audio directory — so a failed import leaves no orphans.

## Versioning rule

`importProject` refuses archives whose `formatVersion` is **newer** than the
app's `CURRENT_FORMAT_VERSION` (with a clear "please update the app" error).
When adding fields, bump `CURRENT_FORMAT_VERSION`, keep readers tolerant of
older archives (optional/nullable), and document the bump in the
`formatVersion` row above.
