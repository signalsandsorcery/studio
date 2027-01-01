# Web Studio vs. Electron Desktop — Differences & Test Split

Signals & Sorcery Studio runs the same React renderer and shared pure TypeScript logic on both **Web Studio** (`https://signalsandsorcery.com/lab/`) and **Electron Desktop**. This document lists the intentional platform differences and how the Playwright test suite splits into a **common base suite** plus **platform-specific additions**.

[Authoring regression and strict parity runs](../flows/README.md) cover project files, edit history, stem freeze and Arranger behavior. The guide separates shared assertions from Web and native execution requirements.

## Intentional Platform Differences

| Area | Electron Desktop | Web Studio (Browser) |
|---|---|---|
| **Plugins & Synths** | Native VST3 / AU plugins & Surge XT via local host child process | No native VST3 / AU plugins; Web Audio poly-synth (18 curated presets across 6 categories), GM drum synth, chord pad synth, browser metronome (`browserMetronome.ts`, toggled via `"Enable Click"` in `RecorderPanel`), & browser Master FX chain |
| **Audio Engine & Devices** | Native Rust audio engine + OS hardware audio device selection / multi-channel routing | Browser Web Audio API (`AudioContext`) with default stereo output |
| **File Storage & Projects** | Local OS filesystem (`.sasproj` packages, Save / Open OS dialogs, local sample directories) | Browser `localStorage` project state + `.sasplay` ZIP download/upload; `opfs://browser-packs` sample cache + BYOS `Load Sample` / `Clear` (15 MiB cap). A Desktop project can use plug-ins installed on that computer, so it can't be opened in Studio Web, not even in part. Planned split: `Save As` → server-side project clone (pending approval); `Export / Download .sasplay` → local ZIP download |
| **Song export** | Mix, master, stems, editable stems, stem package and Ableton hand-off, into a folder | Mix, master and stems through the browser's downloads: one WAV, or a ZIP. The master is made by the same steps as the desktop audio tool's (`src/shared/audio/master.ts`); only the random numbers of the dither differ. Songs up to 20 minutes, files up to 2 GB together |
| **External Tools & Bridge** | Local `sas` CLI HTTP door, DAW bridge, Ableton export, local app logs / Open Folder | Hidden in browser mode; cloud/gateway calls only (`/v1/gemini/chat/completions`, etc.) |
| **Window Chrome** | Frameless desktop window controls (`—`, `□`, `×`) and macOS 80px traffic-light padding | Standard browser chrome; desktop window controls & macOS padding hidden |
| **Settings Sections** | Full desktop settings (Audio In/Out, `sas` CLI, Diagnostics, Troubleshooting, File Locations, App Logs, Open Folder, AI Agent Workflows) | Desktop-only sections hidden; browser-relevant settings shown |
| **Responsive Layout** | Desktop window sizing | Desktop + mobile `390×844` responsive layout (`overflowX=false`, a green dot for `Connected`, `>= 36px` tap targets) |
| **Auth Flow** | Desktop OAuth / Clerk callback via deep link | Browser Clerk JS session with in-place `clerk.signOut()` and `TitleBar` Account / `Logout` dropdown |
| **Offline / Unauthenticated Generation** | Requires signed-in gateway session | Contract prompt supports deterministic offline fallback when signed out; drum/panel `Create` uses deterministic offline MIDI pattern fallback |
| **Undo / Redo** | Native core document history stack | Bounded 50-entry browser snapshot stack synced to Web Audio & `edit:undo-changed` |

## Sound & Asset Parity Gap

- **Current Web Studio capabilities:** Built-in Web Audio poly-synth with 18 curated presets (`bass`, `lead`, `pad`, `keys`, `arp`, `ensemble`), synthesized GM drum kit, opt-in metronome click (`browserMetronome.ts` + `RecorderPanel` `"Enable Click"` via Plugin SDK, default off with `localStorage` persistence), browser Master FX chain (`EQ`, `Compressor`, `Limiter`, `Reverb`), `opfs://browser-packs` sample caching, and BYOS local sample `Load Sample` / `Clear` (`loadLocalSampleIntoEngine()` / `removeLocalSampleFromEngine()`). No stored MIDI clip = silence (no phantom drum groove or chord pad).
- **Gap vs. Electron Desktop:** Web Studio does not include the desktop sampled drum/instrument sample libraries or native Surge XT `.fxp` preset patches.
- **Optional roadmap:** Compact compressed `small` web sample packs (Opus/OGG/QOA, ~1–5 MB per kit) distributed from the existing Google Cloud Storage bucket (`PACK_BASE_URL = https://storage.googleapis.com/docs-assets`, `PackVariantName = 'small'`, indexed via `fetchWebSamplePackIndex()`) and cached once in OPFS (`opfs://browser-packs`) via `fetchAndCacheSamplePack()`, plus an optional `surge-common` WASM `AudioWorklet` for native Surge patch parity.

## Shared Architecture (Single Source of Truth)

Both targets share:
- React UI components (`sas-app/src/renderer/`)
- Contract prompt building, parsing, validation & beat-chord expansion (`src/music-engine/services/contract-prompt-pure.ts`)
- Music theory constants, note lookup & chord intervals (`src/shared/utils/music-theory-constants.ts` / `music-theory`)
- Time signature parsing & formatting (`src/shared/utils/time-signature.ts`)
- BPM clamping & safe engine bounds (`src/shared/utils/bpm-clamp.ts`)
- Musical key comparison & normalization (`src/shared/utils/key-compare.ts`)
- CRC32 checksum calculation (`src/shared/utils/crc32.ts`)
- Shared browser/audio status type guards (`src/renderer/services/browserConnectionStatus.ts`)
- Audio file extension helpers (`src/shared/utils/audio-extensions.ts`)
- MIDI note/velocity clamping (`src/shared/utils/midi-clamp.ts`)
- dB / linear gain conversion & metering floor (`src/shared/utils/db-linear.ts`)
- MIDI note-number to scientific pitch-name conversion (`src/shared/utils/midi-note-names.ts`)
- Bar count clamping (`src/shared/utils/bars-clamp.ts`)
- Prototype-safe object key guards (`src/shared/utils/safe-object-keys.ts`)
- Error-to-message normalization (`src/shared/utils/error-message.ts`)

## Test Suite Split

Playwright uses two configs over the shared specs:
- **Electron:** `playwright.electron.config.ts`
- **Web:** `playwright.web.config.ts` (sets `grepInvert: /@desktop-only|@cli-http|@native-vst|@os-fs/`, supports `PLAYWRIGHT_CHANNEL=chrome`)

### 1. Common Base Suite (no platform tag — runs on BOTH)
Every shared UI and music-workflow behavior:
- Starter `Scene 1` loads with all 4 bars populated (`0` `-` dashes)
- Contract generation (8-bar `"minor funk"` → all 8 bars filled, persists across reload)
- 0-track Play stays silent
- Add track + `Create` in every generator panel of the host (on the Web: Drums and Synths) — zero `"reading"` errors, zero `ErrorBoundary`
- Scene CRUD (`Add`, `Duplicate`, `Rename`, `Delete`, last-scene guard, independent 16-beat chords)
- Undo / Redo & keyboard shortcuts (`Escape` closes Project menu, Settings dialog, inline rename)
- Project menu lifecycle (`New` → `Save` → `Save As` → `Open` → `Delete`)
- `Master FX` drawer opens cleanly (no `ErrorBoundary`)
- `TitleBar` Account menu & `Logout` flow (when signed in)

### 2. Electron-Only Additions (`@desktop-only`, `@cli-http`, `@native-vst`, `@os-fs`)
- Native VST3 / AU scanning, loading, and parameter automation
- Surge XT installation/status & local audio engine start/restart
- OS filesystem dialogs, `.sasproj` disk persistence, Ableton export, and sample root scanning
- Local `sas` CLI HTTP door & DAW bridge parity tests
- Desktop window controls (`minimize` / `maximize` / `close`) & macOS traffic-light padding

### 3. Web-Only Additions (`@web-only` / `@mobile`)
- Mobile `390×844` viewport (`overflowX=false`, the dot for `Connected` `<= 390px`, `FX +` unclipped, `>= 36px` tap targets)
- Hidden desktop-only chrome (`hasWindowControls=false`, `0` Ableton export buttons, desktop Settings sections hidden)
- `.sasplay` ZIP export/import round-trip & malformed ZIP rejection (`../evil.txt`, bad CRC32, duplicate entries, untrimmed `__proto__`)
- `opfs://browser-packs` empty-library handling (zero `TypeError`)
- Browser-mode `AudioContext` unlock (`interrupted` / `closed` recovery) & zero `usePanelBus` retry warnings
- `web-profile.spec.ts` — the panels (Scenes, Chords, Drums, Synths; Animate and the Recorder off) and no way to turn on another, and a scene card's Glyph with one layer for each track
- `web-synth-presets.spec.ts` — Web Poly Synth, the plain synth beside Simulacrum (6 categories, 18 presets, audition, and `RMS > 0` activity)
- `web-preset-reload.spec.ts` — Synth (`lead-bright-square`), Bass (`bass-sub-sine`), and Pad (`pad-shimmer-air`) preset persistence across reload
- `web-multitrack-clip.spec.ts` — 4 simultaneous tracks (Drums + Bass + Synth + Pad) finite output, `peak <= 1.05`, and silent stop
- `web-sample-pack-badge.spec.ts` — Drums/Instruments `BrowserSamplePackStatusBadge`, BYOS `Load Sample` button, `Clear` hidden when uncached, unclipped at `1440×900` and `390×844`
- `web-metronome.spec.ts` — Recorder panel `"Enable Click"` toggle (`recorder-click-toggle`, `aria-pressed`, `localStorage` persistence, responsive at `1440×900` and `390×844`)
- Optional live Clerk signed-in canary (`SAS_E2E_EMAIL` / `SAS_E2E_PASSWORD` from GitHub Actions Secrets or `~/.sas-secrets/e2e-user.env`)

## Publishing a song: the same song, by two ways

Both make the `.sasplay` and send it with the same code (`src/shared/sasplay/`: `song-publisher.ts`, `song-bridge.ts`,
`transition-book.ts`). They differ in what comes before the button. Tests: `tests/e2e-web/song-publish.spec.ts` and
`tests/e2e-electron/song-publish.spec.ts`.

| | Desktop | Web |
|---|---|---|
| Order of the scenes | The Arranger's timeline | The scenes as they stand in Compose (`auto-<projectId>`, `browserArrangement.ts`); no timeline. A project that came with an arrangement of its own keeps that order |
| A song without a transition | Can be published | Cannot: the button is off and its title says why, and the publisher itself refuses with `TRANSITIONS_REQUIRED` (unit test: `browserSongPublish.test.ts`) |
| A sound with broken samples | They become silence, with a warning in the log | The same up to 0.1 s in a scene; with more, it stops and names the scene |
| Fewest scenes | One | Two, since a transition stands between two |

Equal on both, and tested on both:

- Each scene is in the song once, whole and at full strength, whatever the arrangement does with it: fades, resting tracks, repeats.
  (`canonical-full-scenes.ts` on Desktop, `browserFullScenes.ts` on the Web.)
- Scenes that have no level of their own are equally loud in the song. Levels that an older version took from the kicks alone do not count.
- `POST /v1/songs` carries the song, its title and its visibility, `unlisted` unless one asks for more. (Only the Web test reads the content type, `application/vnd.sasplay`.)
- `X-Song-Glyphs` holds one Glyph for each scene in the song: the Glyph of its card. Desktop's
  test compares the whole recipe (`scene.getGlyphs`). The Web has no such call, so its test compares what the card shows: key,
  meter and layers.
- A transition's `approveGainDb` is at least -24 and below 0, or is not there. A transition is only ever made softer.
- The list of published songs is there after a reload. Take down asks first.

## Tests of what only Desktop shows

The Web shows Scenes, Chords, Drums and Synths, with Animate and the Recorder behind a switch in Settings
(`src/renderer/services/browserPanels.ts`). Its Arranger row makes, plays, publishes and exports the song and its
transitions, and has no timeline (`ArrangementPane.tsx`). The tests of the rest stay here and are skipped by one switch,
`WEB_HIDES_PANELS_AND_TIMELINE` in `helpers/web-surface.ts`. Set it to `false` and they run. Each one names the Desktop test
that covers the same thing (`tests/e2e-electron/`):

| Skipped on the Web | What it needs | Desktop test |
|---|---|---|
| `arranger-finger` (all) | The timeline | `arranger-edits` |
| `arranger-flow` (the five that click on the timeline; the others run) | The timeline | `arranger-edits`, `playing` |
| `arranger-keys` (all) | The timeline | `menus-and-keys` |
| `arranger-takes` (all) | The timeline | `alternatives` |
| `line-where-heard` (all) | The timeline | `line-with-sound` |
| `scene-match` (all) | Match on the timeline | `match-levels` |
| `page-actions`, `web-actions` (one each: copy and paste a section) | The timeline | `menus-and-keys` |
| `long-song` (the end of one test: the song's own Mute) | The timeline | `arranger-tools` |
| `sample-track` (all) | The Loops panel | `library-tools`, `by-hand` |
| `no-dead-buttons` (one: an empty loop library) | The Loops panel | `by-hand` |
| `own-samples` (two: an instrument, a ZIP of loops) | The Instruments and Loops panels | `own-samples`, `library-tools` |
| `song-lyrics` (all) | The Lyrics tab | `lyrics-tab` |
| `transition-crud`, `transition-edge-cases` (all) | The button that makes a transition scene | `by-hand`, `transitions` |

A test that only needs the sound of a song or of a loop is not skipped: it plays the song (`playSong`) and brings the loop in
(`importLoop`) by the page's own calls. A test that measures loudness gives its track a fixed plain sound
(`meta: { presetId: 'bass-sub-sine' }`), because the usual sound of a new track may change.

## Playback of every panel

`track-combinations.spec.ts` creates a new project in an isolated browser, submits a contract and drives the panels that the Web shows, Drums and Synths, which are the same components as Electron's. It checks every track for valid MIDI and a Web voice before and after reload. Bass can split a line and Ensemble requires at least two voices, so the test counts actual tracks. Each nonempty subset must produce a signal on every selected track and at the master. The all-muted control must stay silent. The check samples the start of playback, up to 4.5 seconds for delayed entrances.

Use `playwright.web.config.ts` with `WEB_LAB_URL` pointed at the local Studio build for repeatable offline coverage. The optional signed-in test uses `WEB_STUDIO_LIVE_MIDI=1` and the dedicated E2E credentials. This mode creates a disposable project and consumes real generation quota. Set `WEB_LAB_URL=https://signalsandsorcery.com/lab/` and optionally `WEB_STUDIO_LOCAL_BUNDLE=1` to serve the current dist/browser files in that test tab while retaining real authentication and gateway calls. Keep recording and tracing off during sign-in.

Electron's chord timing and tool option helpers supply the Web host's SDK context. The authenticated host uses the gateway. The offline path uses local patterns. Web Instruments maps flute and piano to Web Audio synth voices. The drum panel writes sampler middle C, which the Web player maps to a synthesized hit by role. These checks do not prove native sampler timbre, physical device output, or full-song musical quality.

## Rule for Every Bug Report
Every reported bug gets a permanent regression test in the **common base suite** (or the matching platform-specific group) before the fix is considered closed.

## Web Roadmap
- **Server-side `Save As`:** Clone the active project to a new named project on the user's server account (`POST /v1/studio/projects` + commit cloned state) when signed in, falling back to local browser storage only when signed out — with no automatic file download.
- **Explicit `Export / Download .sasplay`:** Keep `.sasplay` ZIP download as a separate, user-initiated export action for offline backup and opening in Desktop Electron.

### Web sampler pilot

Build with `VITE_STUDIO_SAMPLER=1 node_modules/.bin/vite build --config vite.browser.config.mts`, after `npm run build:loop-web`: the page is not built without its loop engine.
After Vite finishes, stage Grimoire's `crates/grimoire-web/sampler` worklet.js and
grimoire_web_sampler.wasm (revision 710472b, Cantrips fc1ed51), packs.json and the five WAV bundles
in dist/browser/sampler/ for same-origin delivery at /studio/sampler/. Keep media
outside Git. The pilot uses the S&S v3 large drum and small instrument packs.
It includes 66 one-shots across 24 roles and three root zones per flute or piano.
The 12 MiB drum budget is a pilot choice. Each instrument downloads separately.

Run `WEB_STUDIO_SAMPLER=1 WEB_LAB_URL=http://127.0.0.1:18767/studio/ node_modules/.bin/playwright test -c playwright.web.config.ts wasm-sampler`
against an isolated server hosting that build. This tests the plugin API through
master output, checking all five downloads and rejecting oscillator substitution.
Use track-combinations separately for the generation UI and mute combinations.

### Scene and synth verification

The same WASM file supplies the Grimoire JSON-RPC control instance and per-track
audio instances. Web calls `studio.scene.launch` with scene IDs and track ownership.
Rust returns the active track IDs. The Synth panel supplies its existing patch
parameters to Cantrips for rendering. Keep the worklet and WASM from the same build.

Run the browser suite on the staged build with `WEB_STUDIO_SAMPLER=1`. Include
`scene-switching`, `wasm-synth`, `wasm-sampler` and `track-combinations`.
The first test exercises actual navigator clicks, including playback and restart.
The second verifies generated MIDI, Shuffle, all presets and preview using PCM
from the WASM worklet and checks that no Web Audio oscillators replace it.

Only use `WEB_STUDIO_LIVE_ENGINE=1` with the designated disposable E2E account
and the approved Studio origin. Live tests create projects and the synth test
uses generation quota. For candidate testing `WEB_STUDIO_LOCAL_BUNDLE=1`
substitutes local static assets including the worklet. Leave that flag off for
deployed verification.

### Render-clock transport

Use Grimoire `710472b` for the worklet and WASM together. The sampler-enabled
build waits for each clip to be ready and launches all voices on one future
128-frame AudioWorklet boundary. Rust places each onset and release at its
offset within the block. The 50 ms UI poll can stop without starving playback.
New play, seek, scene and tempo commands still depend on the UI sending them.
Scene selection resets the previous voices and launches the selected scene
from beat zero once ready. This does not guarantee gapless scene transitions.

In this build the clock drives the drum and instrument samples, Cantrips
synth voices and metronome. Bass, Pads, Arp and Ensemble use Cantrips patches,
so their sound can change. Mixing and the device callback use Web Audio.
The standalone build without the packaged WASM still uses the legacy scheduler.

Run in an isolated Chrome profile with no live account against the staged build.

```sh
export WEB_STUDIO_SAMPLER=1 WEB_LAB_URL=http://127.0.0.1:18767/studio/
node_modules/.bin/playwright test -c playwright.web.config.ts transport-stall transport-controls
WEB_STUDIO_STRESS=1 node_modules/.bin/playwright test -c playwright.web.config.ts transport-stall --grep stress --repeat-each=3
WEB_STUDIO_LONG_STALL=1 node_modules/.bin/playwright test -c playwright.web.config.ts transport-stall --fully-parallel --workers=2 --grep '4/4'
```

The timing test records actual per-track PCM before the master limiter.
A synthetic one-frame WAV provides the drum impulse. A second processor
detects Cantrips attacks. The test compares the launch frame and every onset
against independently rounded absolute positions at 123 BPM. It blocks the
main thread for 250 ms and one second, verifies that the audio frame counter
advanced during each stall and checks for stray triggers after stop. It also
compares elapsed audio frames to monotonic wall time over ten beats or more.
A run fails if the two differ by over 1%, even if every event lands at its
requested frame. This catches heavy workloads that make the entire audio
clock fall behind.

The optional stress cases use one drum impulse and 16-note chords on each
remaining track, at 48 kHz with 16 tracks and 96 kHz with 64 tracks. Run them
on a dedicated, idle machine to compare builds. For the offline DSP portion,
run `node transport-bench.mjs --dense` in Grimoire's sampler crate after a
release WASM build.

The 3/4 and 7/8 cases also capture the metronome. The long run checks ten minutes
at each rate in 4/4. The controls test covers a trailing silent bar, mute,
tempo change, seek, pause, resume and restart. These tests measure the browser's
rendered samples. They do not measure physical output latency or audio-device
underruns.
