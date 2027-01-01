# Export to Ableton

Send a Signals & Sorcery **scene** (or a whole **project**) into Ableton Live's
**Session view** as a row of clips — one per layer, audio + MIDI — so you can
arrange, mix, and master in Live.

A scene, the whole project and the arrangement can be sent. A cloud mix (`arranger_export_ableton`) cannot yet.

---

## What you get

With one track per layer, a scene exports as **8 clips** in one Session row:

| S&S layer | Ableton track(s) | Clip(s) |
|---|---|---|
| Drums | Audio track **+** MIDI track *(no instrument)* | rendered WAV + MIDI notes |
| Instruments | Audio track **+** MIDI track *(no instrument)* | rendered WAV + MIDI notes |
| Synths | Audio track **+** MIDI track *(no instrument)* | rendered WAV + MIDI notes |
| Loops | Audio track | WAV |
| Stems | Audio track | WAV |

The rendered WAV is S&S's exact sound (drag-and-mix ready). The MIDI track holds
the **raw notes with no instrument selected**, so you can drop your own
instrument/rack on it and re-voice the part. A whole-project export creates **one
Session row per scene**.

---

## How to export (S&S side)

- **One scene:** click the **▦ Export to Ableton** button on a scene card (next
  to the ⤓ audio-export button).
- **Whole project:** **Project menu → Export to Ableton…**
- **The arrangement:** **Export → Ableton Live**. Its stems arrive as full-length clips at 0 dB with a locator at
  every section (in Live: *Import S&S mix…*).

What is sent is what is heard: every track with its fader, pan, bus fader and scene level in the WAV. The audio of a
muted track or of an alternative that is not chosen is left out, effects on a panel's bus are not in the tracks of a
scene, and a track that cannot be rendered is named with the reason; the notice after the export lists all of these.
The same three exports from the command line: `sas ableton export-scene`, `sas ableton export-project` and
`sas run arrangement_export -p ableton=true`.

There's **no destination picker** — S&S renders the audio (reusing the normal
render pipeline), writes the MIDI, and drops the bundle into the extension's
handoff folder (its sandboxed storage dir; see [§ Use it](#use-it)). The bundle:

```
<Project> - <Scene> (Ableton)/
  scene.json              ← manifest (tempo, key, bars, track list)
  01-<scene>/
    audio/Drums.wav  audio/Bass.wav  audio/Lead.wav  audio/Loop 1.wav  audio/Texture.wav
    midi/Drums.mid   midi/Bass.mid    midi/Lead.mid
```

### Without the extension (manual)

The bundle is plain WAV + `.mid` files, so you can also drag them into Live by
hand (it warps the WAVs to the manifest tempo and turns each `.mid` into its own
track) — but the extension below automates it into a single Session scene.

---

## The Extension (auto-create)

The `sas-ableton-extension` turns the bundle into a **Session-view scene
automatically**: right-click → *Import S&S scene…* → tracks, clips, notes, audio,
and tempo are created for you (it imports the newest export).

### Requirements (one-time)

1. **Ableton Live 12 Suite**, **beta build 12.4.5 or later**. The Extensions SDK
   is Suite-only and beta-only.
   - Join the beta: <https://www.ableton.com/en/beta/> (Centercode program).
   - Install the beta build, then enable Extensions in **Settings → Extensions**.
2. The **Extensions SDK** is vendored in `sas-ableton-extension/sdk/` (no separate
   download needed); `npm install` resolves it from the bundled tarballs.

### Build & install the extension

The SDK + CLI are **vendored** in `sas-ableton-extension/sdk/*.tgz`, so this works
offline:

```bash
cd sas-platform/sas-ableton-extension
npm install            # SDK/CLI from sdk/*.tgz + build deps
npm run package        # → sas-ableton-extension-1.0.0.ablx
```

Install it one of three ways:

- **Automatic (recommended):** S&S installs/updates the extension itself on launch
  (macOS), copying it into Live's user-extension folder
  `~/Library/Application Support/Ableton/Extensions/signals--sorcery.sas-ableton-extension/`
  (idempotent; only when Ableton is present). Just restart Live after S&S has run once.
  See `src/main/services/ableton-extension-installer.ts`; the payload is staged into
  `resources/ableton-extension/` by `scripts/sync-ableton-extension.mjs`.
- **Dev (hot reload):** `npm start` loads it into the running Live via the
  Extension Host (`.env` is pre-pointed at 12.4.5b3). Needs **Node ≥ 24.14.1**.
- **Manual:** in Live, **Settings → Extensions**, add the generated `.ablx`.
  (Building/packaging works on older Node; only the dev `run` loop needs 24.)

### Use it

Ableton extensions are sandboxed and can't read `~/Music`/Documents/etc., so S&S
writes export bundles into the extension's own **storage directory** and the
extension imports the newest one — nothing to browse for. (Audio still imports
from anywhere via the host-side `Resources.importIntoProject`.)

1. In S&S, click **Export to Ableton** (scene ▦ button or Project menu).
2. In Live's Session view, **right-click a scene → Import S&S scene…**.
3. The most-recent export materializes as a row of clips at the right tempo.

---

## Bundle format (`scene.json`)

The S&S↔extension contract (TypeScript types:
`sas-app/src/shared/types/ableton-export.types.ts`). All paths are relative to
the bundle folder.

```jsonc
{
  "schemaVersion": 1,
  "generator": "Signals & Sorcery 3.0.0",
  "exportedAt": "2026-06-06T12:00:00.000Z",
  "project": "My Set",
  "tempoBpm": 128,
  "scenes": [
    {
      "name": "Verse",
      "bars": 8,
      "tempoBpm": 90,
      "timeSig": [4, 4],        // project-level pair (Set meter)
      "timeSignature": "6/8",   // THIS scene's meter (loop_sections.time_signature)
      "key": "G major",
      "tracks": [
        { "name": "Drums",  "layer": "drums",       "role": "kicks", "audio": "01-Verse/audio/Drums.wav", "midi": "01-Verse/midi/Drums.mid" },
        { "name": "Bass",   "layer": "instruments",  "role": "bass",  "audio": "01-Verse/audio/Bass.wav",  "midi": "01-Verse/midi/Bass.mid"  },
        { "name": "Loop 1", "layer": "loops",        "role": null,    "audio": "01-Verse/audio/Loop 1.wav" },
        { "name": "Texture","layer": "stems",        "role": null,    "audio": "01-Verse/audio/Texture.wav" }
      ]
    }
  ]
}
```

A track with both `audio` and `midi` becomes **two** Ableton tracks (an audio
track + a device-less MIDI track). Loops/stems have `audio` only.

**Per-scene meter:** each scene entry carries its own `timeSignature`
("N/D", additive in schemaVersion 1), its audio stems are rendered at that
meter, and its `.mid` files embed the matching SMF `FF 58` time-signature meta
event — so dragged-in MIDI clips land on the right grid in any DAW.
*Limitation:* the extension currently applies only the **Set-level** meter
(`timeSig`); Ableton's Extensions SDK exposes no per-Session-clip meter, so a
scene whose meter differs from the project imports with correct notes/files but
the Live Set keeps the project meter until the extension learns arrangement
meter changes.

---

## Implementation map (for maintainers)

| Piece | Location |
|---|---|
| Bundle producer (render + MIDI) | `sas-app/src/main/services/ableton-core-export.ts`; the arrangement's: `ableton-arrangement-bundle.ts` |
| Bundle writer (files, manifest, folder) | `sas-app/src/main/services/ableton-bundle.ts` |
| Manifest types | `sas-app/src/shared/types/ableton-export.types.ts` |
| IPC handlers (`ableton:exportScene` / `ableton:exportProject`) | `sas-app/src/main/ipc-handlers/ableton-export.ts` |
| Preload methods (`binding.exportSceneToAbleton` / `exportProjectToAbleton`) | `sas-app/src/preload/index.ts` |
| Per-scene button | `sas-app/src/renderer/components/VerticalSceneNavigator.tsx` (`onExportSceneToAbleton`, wired to `handleExportSceneToAbleton` in `LoopWorkstation.tsx`) |
| Global menu item | `sas-app/src/renderer/pages/WorkstationPage.tsx` |
| The extension | `sas-platform/sas-ableton-extension/` |

**Reuse:** audio is rendered via `coreBounceTrack` (the same per-track bounce as a track's own export); MIDI via
`coreMidiBundleTracks` + `encodeTrackToSMF` (the same path as the MIDI bundle).

### Re-export & re-import behavior
- **Re-export the same scene** → the same bundle folder. The new one is built beside it and takes its place whole, so
  no file of a renamed or removed track lingers, and an export that fails leaves the last one as it was.
- **Different exports accumulate** as separate bundle folders in the handoff dir;
  the extension imports the **newest** (by `scene.json` mtime).
- **Re-import is additive** — each import appends a fresh block (new scene rows +
  new tracks at the end) and never renames or reuses your existing scenes. So
  re-importing an updated scene leaves the previous block in place; delete it by
  hand if you don't want both. (A "replace last import" mode would require tagging
  and deleting prior imported tracks — deferred as too destructive for v1.)
- Bump the extension's `manifest.json` `version` when its code changes so the
  version-gated auto-installer re-copies it on the next S&S launch.

### Known limitations / follow-ups
- The extension makes MIDI clips in the project's meter; a scene in another meter gets clips of the wrong length, and
  the notice after the export says which length to set.
- The extension is reconciled against the real SDK 1.0.0 API
  (`ClipSlot.createAudioClip/createMidiClip`, `Song.tempo/createScene/createTrack`,
  `Resources.importIntoProject`) and builds/packages — see the extension README.

## Arrangement (mix) bundles — "Export Mix to Ableton"

The app writes this bundle for the open project's arrangement (**Export → Ableton Live**, `arrangement_export` with
`ableton`): `source: 'local'`, stems from the first bar to the end of what rings on, every fader, pan and bus effect in
them, 0 dB in Live, and a locator per section. A cloud mix is not available yet (`arranger_export_ableton` says so);
what follows describes that older kind, which the extension still imports.

The cloud kind, written by the cloud-arranger flow (select a mix in the
Arranger panel → **→ ABLETON**, or `sas run arranger_export_ableton -p
draftId=<uuid>`). Manifest filename is **`arrangement.json`** (`kind:
'arrangement'`, own `schemaVersion`), so pre-1.3.0 extensions are safely blind
to these bundles. Import in Live 12 via the **"Import S&S mix…"** context-menu
action (right-click a Session scene; extension ≥ 1.3.0 — auto-installed on the
next S&S launch; restart Live if the menu item is missing).

Layout: `arrangement.json` + `stems/<ref>.wav` (one clean stem per layer;
byte-verified local copies or cloud downloads) + `master/master.m4a` (the
draft's true rendered master).

What the import builds — the **skeleton + reference** shape:
- `Song.tempo` is set FIRST (stems are rendered at exactly that tempo).
- One audio track per layer, in contract order, plus a muted
  **"S&S Reference Mix"** track on top carrying the rendered master.
- Clips at exact beat positions with source-region markers. Loop-spanning
  runs are Beats-warped looping clips (the SDK forbids unwarped looping —
  at 1:1 tempo the warp is transparent); exact-fit runs and stutter slices
  are unwarped one-shots. Seam stutter fills arrive as 8 half-beat clips.
- Bar loops (the `loop` treatment) are exact: the layer's clip splits around
  the looped bars and each repeat is an unwarped one-shot whose markers select
  the source window — unlike other treatments, never reference-only.
- A locator (cue point) per arrangement block, labeled with its form role.
- Per-layer mix trims map onto the track fader via an approximation anchored
  at 0 dB → 0.85 and +6 dB → 1.0 (Live's fader curve is undocumented).

Not representable in the Extensions SDK — listed as warnings on import and
audible on the reference track: clip fades/crossfade curves, stutter
crescendos, per-clip gain, automation (filter sweeps etc.). Redraw them with
Live's own clip fades where wanted.

Caveats: `createAudioTrack()` inserts after Live's current selection, so the
import block's position depends on what was selected (its internal order is
stable). On an unsaved Set, `importIntoProject` may fall back to referencing
the bundle folder directly — save the Set before deleting exports.
