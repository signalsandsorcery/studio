# sas-ableton-extension

A one-shot **Ableton Live extension** (Extensions SDK 1.0.0) that imports a
Signals & Sorcery export bundle into Live's **Session view** as a row of clips —
one per layer, audio + MIDI. Companion to the S&S "Export to Ableton" feature
(`sas-app/docs/ableton-export.md`).

> **Status: builds, typechecks, and packages.** Reconciled against the real
> `@ableton-extensions/sdk` 1.0.0 (from Ableton, not in this repository). `npm run package`
> produces `sas-ableton-extension-1.0.0.ablx`. What remains is the in-Live smoke
> test (install + import a real bundle).

> **Not available yet.** The Signals & Sorcery app does not export to Ableton
> Live at the moment, so there is no bundle for this extension to import.
> Export audio from the app instead.

## What it does

On trigger (right-click a Session **scene** → **Import S&S scene…**), it reads the
most-recent bundle from the shared handoff folder and builds it into the current
Live Set:

- sets the Set **tempo** (`Song.tempo`)
- creates one **scene (row)** per bundle scene (`Song.createScene`)
- creates an **audio track** per audio layer + a device-less **MIDI track** per
  MIDI layer (`Song.createAudioTrack` / `createMidiTrack`)
- fills each Session slot: `ClipSlot.createAudioClip({ filePath })` for audio
  (imported into the project via `Resources.importIntoProject`), and
  `ClipSlot.createMidiClip(length)` + `MidiClip.notes = …` for MIDI

## Requirements

- **Ableton Live 12 Suite, beta ≥ 12.4.5** (installed here: 12.4.5b3 at
  `/Applications/Ableton Live 12 Beta.app`).
- **Node.js ≥ 24.14.1** to run the dev CLI (`npm start`). Building/packaging
  works on older Node (done here on v20 with only `EBADENGINE` warnings), but the
  dev `run` loop and the Extension Host want 24.

The SDK and its CLI belong to Ableton and are **not in this repository**: their licence
does not allow passing them on. Get them from Ableton's beta programme and put the two
`.tgz` files in `sdk/`. `npm install` fails without them.

## Commands

```bash
npm install        # SDK/CLI from sdk/*.tgz + esbuild/tsx/typescript
npm run typecheck  # tsc --noEmit against the real SDK types
npm test           # planner unit tests (node:test via tsx) — no Live needed
npm run build      # tsc --noEmit + esbuild → dist/extension.cjs (manifest.entry)
npm run package    # build + extensions-cli package → sas-ableton-extension-1.0.0.ablx
npm start          # build:dev + extensions-cli run → hot-load into Live (needs .env + Node 24)
```

`.env` (gitignored) sets `EXTENSION_HOST_PATH` to Live's Extension Host module so
`npm start` can launch — already pointed at the installed 12.4.5b3 build.

## Install into Live

- **Dev (hot reload):** `npm start` (Node 24) loads the extension into the running
  Live via the Extension Host. Fastest iteration.
- **Packaged:** `npm run package`, then in Live **Settings → Extensions** add the
  generated `.ablx`.

## The handoff folder

The SDK has **no folder-picker API**, so S&S and this extension share a fixed
root and the extension imports the most-recent bundle there:

```
~/Music/Signals & Sorcery/Ableton Exports/
```

This must match `ABLETON_EXPORT_ROOT` in
`sas-app/src/main/ipc-handlers/ableton-export.ts` (S&S defaults its export dialog
there). Export a scene in S&S → run **Import S&S scene…** in Live.

## Architecture

| File | Role | SDK? |
|---|---|---|
| `src/bundle-types.ts` | Manifest shape (mirror of `ableton-export.types.ts`) | No |
| `src/plan.ts` | **Pure** planner: manifest → scenes/tracks/clips ops | No (unit-tested) |
| `src/extension.ts` | `activate` entry: command + context menu + materialize | Yes |
| `build.ts` | esbuild bundler (→ `dist/extension.cjs`) | — |
| `manifest.json` | `{ name, author, entry, version, minimumApiVersion }` | — |

## In-Live smoke test (remaining)

1. In S&S, **Export to Ableton** (scene ▦ button or Project menu) → bundle lands
   in the handoff folder.
2. `npm start` (or install the `.ablx`).
3. In Live's Session view, right-click a scene → **Import S&S scene…**.
4. Confirm: tempo set, one row per scene, audio + device-less MIDI tracks, clips
   present and playing.

## Keep in sync

`src/bundle-types.ts` ↔ `sas-app/src/shared/types/ableton-export.types.ts`
(`schemaVersion` guards mismatches). The handoff root is duplicated in the S&S
IPC handler — change both together.

## License

[MIT](LICENSE). Ableton's SDK keeps its own licence.
