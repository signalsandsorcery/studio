# Web Studio vs. Electron Desktop — Differences & Test Split

Signals & Sorcery Studio runs the same React renderer and shared pure TypeScript logic on both **Web Studio** (`https://signalsandsorceryapi.com/lab/`) and **Electron Desktop**. This document lists the intentional platform differences and how the Playwright test suite is split.

[Authoring regression and strict parity runs](../flows/README.md) cover project files, edit history, stem freeze and Arranger behavior. The guide separates shared assertions from Web and native execution requirements.

## Intentional Platform Differences

| Area | Electron Desktop | Web Studio (Browser) |
|---|---|---|
| **Plugins & Synths** | Simulacrum is built in and is what a new synth track gets; native VST3 / AU plug-ins run in a child process | Simulacrum too, as WebAssembly (3,369 presets in 24 categories); no VST3 / AU. The small Web Poly Synth (18 presets in 6 categories) is there beside it. Effects for tracks and panels are built in: equalizer, compressor, limiter, reverb, delay, chorus, drive, filter, tremolo |
| **Audio Engine & Devices** | Native Rust audio engine + OS hardware audio device selection / multi-channel routing | The Grimoire engine as WebAssembly in an AudioWorklet, through the browser's `AudioContext` and its default stereo output. A page built without it falls back to Web Audio synths and a timer |
| **File Storage & Projects** | Local OS filesystem (`.sasproject` folders, Save / Open dialogs, local sample directories) | The browser's `localStorage`; signed in, Save and `Save As` also store the song in the account. Signed out, `Save As` makes the copy in the browser and downloads it as `.sasplay`. Export and import of `.sasplay` are separate actions. Sample packs are kept in `opfs://browser-packs`; own sounds come in with `Load Sample` (15 MiB at most). A Desktop project can use plug-ins installed on that computer, so it can't be opened in Studio Web, not even in part |
| **Song export** | Mix, master, stems, editable stems, stem package and Ableton hand-off, into a folder | Mix, master and stems through the browser's downloads: one WAV, or a ZIP. The master is made by the same steps as the desktop audio tool's (`src/shared/audio/master.ts`); only the random numbers of the dither differ. Songs up to 20 minutes, files up to 2 GB together |
| **External Tools & Bridge** | Local `sas` CLI HTTP door, DAW bridge, Ableton export, local app logs / Open Folder | Hidden in browser mode; cloud/gateway calls only (`/v1/gemini/chat/completions`, etc.) |
| **Window Chrome** | Frameless desktop window controls (`—`, `□`, `×`) and macOS 80px traffic-light padding | Standard browser chrome; desktop window controls & macOS padding hidden |
| **Settings Sections** | Full desktop settings (Audio In/Out, `sas` CLI, Diagnostics, Troubleshooting, File Locations, App Logs, Open Folder, AI Agent Workflows) | Desktop-only sections hidden; browser-relevant settings shown |
| **Responsive Layout** | Desktop window sizing | Desktop + mobile `390×844` responsive layout (`overflowX=false`, a green dot for `Connected`, `>= 36px` tap targets) |
| **Auth Flow** | Desktop OAuth / Clerk callback via deep link | Browser Clerk JS session; Account / `Logout` in the `TitleBar` |
| **Generation without an account** | Requires a signed-in gateway session | `Create` and the chord prompt make an example without the AI, and the page says that it is one |
| **Undo / Redo** | Native core document history stack | Bounded 50-entry browser snapshot stack synced to Web Audio & `edit:undo-changed` |

## Sounds

- **Drums:** seven packs (533 sounds) are served from `/lab/sampler/`, loaded when needed and kept in the browser. A drum track
  whose sample is not there plays a synthesized hit.
- **Only on Desktop:** the sampled instruments and the loops (their panels are not on the Web), and plug-ins with their presets.
- **The master:** its listening effects are the built-in ones (equalizer, dynamics, reverb), with the same controls as on a track. They are no
  part of a song and in no export.
- A track without notes is silent: no drum pattern or chord pad is played in its place.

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

Playwright uses two configs, each with its own folder. Steps that both use are in `tests/flows/`:
- **Electron:** `playwright.electron.config.ts`
- **Web:** `playwright.web.config.ts` (supports `PLAYWRIGHT_CHANNEL=chrome`; `WEB_STUDIO_SAMPLER=1` or `0` must be set, see `require-engine.ts`)

### 1. What both are tested for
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

### 2. Only on Desktop (`tests/e2e-electron/`)
- Native VST3 / AU scanning, loading, and parameter automation
- Surge XT installation/status & local audio engine start/restart
- OS filesystem dialogs, `.sasproject` disk persistence, Ableton export, and sample root scanning
- Local `sas` CLI HTTP door & DAW bridge parity tests
- Desktop window controls (`minimize` / `maximize` / `close`) & macOS traffic-light padding

### 3. Only on the Web (`tests/e2e-web/`; phone sizes carry `@mobile`)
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
- Optional live Clerk signed-in canary (`SAS_E2E_EMAIL` / `SAS_E2E_PASSWORD` from the environment)

## Publishing a song: the same song, by two ways

Both make the `.sasplay` and send it with the same code (`src/shared/sasplay/`: `song-publisher.ts`, `song-bridge.ts`,
`transition-book.ts`). They differ in what comes before the button. Tests: `tests/e2e-web/song-publish.spec.ts` and
`tests/e2e-electron/song-publish.spec.ts`.

| | Desktop | Web |
|---|---|---|
| Order of the scenes | The Arranger's timeline | The scenes as they stand in Compose (`auto-<projectId>`, `browserArrangement.ts`); no timeline. A project that came with an arrangement of its own keeps that order |
| A sound with broken samples | They become silence, with a warning in the log | The same up to 0.1 s in a scene; with more, it stops and names the scene |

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
| `long-song`, `song-export` (the end of one test each: the song's own Mute) | The timeline | `arranger-tools` |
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

Use `playwright.web.config.ts` with `WEB_LAB_URL` pointed at the local Studio build for repeatable offline coverage. The optional signed-in test uses `WEB_STUDIO_LIVE_MIDI=1` and the dedicated E2E credentials. This mode creates a disposable project and consumes real generation quota. Set `WEB_LAB_URL=https://signalsandsorceryapi.com/lab/` and optionally `WEB_STUDIO_LOCAL_BUNDLE=1` to serve the current dist/browser files in that test tab while retaining real authentication and gateway calls. Keep recording and tracing off during sign-in.

Electron's chord timing and tool option helpers supply the Web host's SDK context. The authenticated host uses the gateway. The offline path uses local patterns. These checks do not prove native sampler timbre, physical device output, or full-song musical quality.

## Rule for Every Bug Report
Every reported bug gets a permanent regression test in the suite of each platform that shows it before the fix is considered closed.

## The audio engine of the page

The page starts Grimoire from its `sampler/` folder: `worklet.js`, `grimoire_web_sampler.wasm` and `packs.json`, served from the same origin
(`/lab/sampler/`). Without them, or built with `VITE_STUDIO_SAMPLER=0`, it falls back to Web Audio, and the tests say nothing about how
Studio sounds. Build with `node_modules/.bin/vite build --config vite.browser.config.mts`, after `npm run build:web-modules`: the page is
not built without its loop and effects modules. Take the worklet and the WebAssembly file from the same Grimoire build. Keep media outside Git.

Run `WEB_STUDIO_SAMPLER=1 WEB_LAB_URL=http://127.0.0.1:18767/lab/ node_modules/.bin/playwright test -c playwright.web.config.ts wasm-sampler`
against an isolated server hosting that build. This tests the plugin API through
master output and rejects oscillator substitution.
Use track-combinations separately for the generation UI and mute combinations.

### Scene and synth verification

The same WASM file supplies the Grimoire JSON-RPC control instance and per-track
audio instances. Web calls `studio.scene.launch` with scene IDs and track ownership.
Rust returns the active track IDs. The presets of the Web Poly Synth are rendered by Cantrips.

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

The page with the engine
waits for each clip to be ready and launches all voices on one future
128-frame AudioWorklet boundary. Rust places each onset and release at its
offset within the block. The 50 ms UI poll can stop without starving playback.
New play, seek, scene and tempo commands still depend on the UI sending them.
Scene selection resets the previous voices and launches the selected scene
from beat zero once ready. This does not guarantee gapless scene transitions.

The clock drives the samples, the Cantrips synth voices and the metronome.
Mixing and the device callback use Web Audio. A page without the engine uses its own timer.

Run in an isolated Chrome profile with no live account against the staged build.

```sh
export WEB_STUDIO_SAMPLER=1 WEB_LAB_URL=http://127.0.0.1:18767/lab/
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
