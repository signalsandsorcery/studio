# Signals & Sorcery Lab

<p align="center">
  <img src="docs/images/studio.png" alt="A mixing desk and keyboard beneath a crescent moon and an oscilloscope" width="100%">
</p>

Signals & Sorcery Lab is a desktop digital audio workstation for arranging, recording, mixing and rendering music. Its desktop panels and command-line tools share the same project and audio services. [Lab download and system requirements](https://signalsandsorcery.com/downloads/)

Lab is part of [Signals & Sorcery](https://signalsandsorcery.com/), a platform for creating and playing interactive music. It is the desktop authoring app: set a key, chords and tempo, generate MIDI and audio parts that fit, then arrange and export the song.

[Compile from source](#compile-from-source) · [Run synthetic tests](#run-synthetic-tests) · [Grimoire](https://github.com/signalsandsorcery/grimoire-daw-engine)

For music interchange formats, see the [Arrangement export contract](https://github.com/signalsandsorcery/sas-arrangement-export-contract) and [Interactive music contract](https://github.com/signalsandsorcery/runepact-contract).

## From fixed songs to interactive music

Lab exports fixed performances and stems. Interactive music comes in two phases. The first keeps the familiar Track Arranger for scene order and adds a dedicated Transitions view for fades and other joins. Define every directed scene pair plus entrances from silence and exits to silence. Interactive export renders the scenes and transitions into a `.sasplay` bundle for Minstrel.

The second phase will let a Lab project hold multiple songs, with transitions between songs and, where authored, direct links between scenes in different songs. [Try Web Lab](https://signalsandsorceryapi.com/lab/) · [Lab overview](https://signalsandsorcery.com/app/)

## Compile from source

Use Git, Node 22.14 or later on the Node 22 line, and npm 10 or later. A native dependency that builds from source also needs Python and a C++ toolchain. Start in a fresh checkout with no existing `sas-app/node_modules` or `sas-app/dist`.

Run these from the repository root, one at a time, in any shell. The helper builds the pinned workspace packages in dependency order.

```sh
node scripts/build-workspace-deps.js --in-tree
cd sas-app
npm ci
node scripts/ensure-electron.js
npm run build
```

Check the four outputs in `sas-app/dist`: `main/main-entry.js`, `preload/index.js`, `renderer/index.html` and `cli/sas.js`. The compile has been verified on Linux x64 and Windows x64. It uses the npm registry and the platform archive of the pinned Electron release. A native build may obtain headers for the running Node version and, separately, for the pinned Electron version. For a compile-only run on macOS, setting `SKIP_PLATFORM_DEV_DEPS=true` before `npm ci` skips the optional DMG development tool while retaining native dependency setup.

Source compilation and the synthetic tests below work without a Lab account. For playback, recording, plugin hosting and project audio workflows, use a matching Lab installation with its native runtime and resources. Some cloud and generation workflows require a configured account. Stem separation requires compatible model weights. The optional Ableton extension needs the vendor SDK, and the Gateway render worker needs a separately supplied Linux audio-tool artifact.

### Linux x64 first clone

The Linux source compile was verified on Ubuntu 22.04 x64 with Node 22.23.5 and npm 10.9.9. Install Git, Python 3, make and a C++ compiler before running the compile commands above. Ubuntu's `build-essential` package supplies make and g++.

Start with a fresh checkout and use the workspace helper in in-tree mode. The compile needs access to the npm registry, the pinned Electron archive and native build headers. After the four build outputs are present, run the synthetic tests below.

## Run synthetic tests

From `sas-app` after the workspace and application installs, run the command below or `npm run test:source`. From the repository root, `make test-smoke` runs the same two suites.

```sh
node ./node_modules/jest/bin/jest.js --runInBand --runTestsByPath src/plugins/sdk/__tests__/synth-history-continuous.test.tsx src/main/services/__tests__/stem-model-setup.test.ts
```

These suites use synthetic fixtures to exercise preset recall across freeze, thaw and reopen, and to check stem model setup in the app and CLI. Run the focused suites for any other changes. [App contributor guide](sas-app/CONTRIBUTING.md)

### Where the other tests run

No checks run by themselves on GitHub for this repository, so a pull request shows none. The maintainers run the tests that a change touches on their own machines before it reaches `main`. The page tests in `sas-app/tests/e2e-web` need a build with the audio engine, which is not in this source. Without it they stop and say so, or run with `WEB_STUDIO_SAMPLER=0`, which proves nothing about the sound ([guide](sas-app/tests/flows/README.md)). In a pull request, name the suites you ran and their result.

To package an unsigned macOS app from this source on Apple silicon, build first, then run `npx electron-builder --mac --arm64 --dir -c.mac.identity=null` in `sas-app`. The audio engine, ffmpeg, the synth presets and the stem splitter are not in this source; the packager names each one that is missing. An app packaged without the engine cannot start: it says so and closes.

Installer builds, release and docs version checks, site publication and sample pack regeneration use their producer workspaces and exact inputs. Use the focused command above for a source checkout. The broad `npm test` suite and native Core integration require their producer inputs and fixtures. The tests in `sas-app/src/__tests__/integration/core` also need a lab build of the engine and a runner that is not in this tree, so `npm test` leaves them out.

On Windows, native add-on builds need Python and the **Desktop development with C++** workload in Visual Studio or Visual Studio Build Tools. In PowerShell, use `npm.cmd` for the npm commands if PowerShell blocks the `npm.ps1` script. On Windows, keep the dependency install scripts enabled so Electron can rebuild native add-ons as needed. Use `npm run build` and `npm run test:source` for the compile and focused tests. This contributor checkout omits `dist:win` and `verify-resources`. The Windows producer workspace supplies those commands and the staged native payload they require.

## Native development

`npm run build:native:tool` builds the audio tool from its Rust workspace. The splitter and `build:all` require the native producer checkout with the exact Demucs C++ source and CMake prerequisites. Use the corresponding-source archive for the particular shipped splitter when inspecting a release. Runtime model weights require separate approval and setup.

## Component sources

| Component | Source |
| --- | --- |
| Desktop app, command-line client and arrangement code | [sas-app](sas-app/) with its [`sas` command](sas-app/cli/), [sas-arranger](sas-arranger/) |
| Panel SDK, panels and agent test workspace | Pinned source workspaces included in this tree, built by [build-workspace-deps.js](scripts/build-workspace-deps.js) with `--in-tree` |
| Realtime primitives, process isolation and shared audio contracts | [Runecraft Audio Core](https://github.com/signalsandsorcery/runecraft-audio-core) |
| Tempo, meter, transport and musical time | [Orrery Musical Time](https://github.com/signalsandsorcery/orrery-musical-time) |
| Out-of-process VST3 and Audio Unit hosting | [Summoner Plugin Host](https://github.com/signalsandsorcery/summoner-plugin-host) |
| File-to-file audio tools and splitter wrapper | [sas-native-tools](sas-native-tools/), [sas-stem-splitter](sas-stem-splitter/), [demucs.cpp](https://github.com/sevagh/demucs.cpp) |

## Releases and source provenance

Start with the version for your platform on the [Lab downloads page](https://signalsandsorcery.com/downloads/). Use the platform, version and SHA-256 in the [download manifest](https://signalsandsorcery.com/downloads.json) to identify the installer. When a release lists a corresponding-source archive, use the link for that exact installer. The component repositories above have independent release histories and are useful for component development.

The source tree records build inputs in its lockfiles, the included workspace source, and [FFmpeg pins](sas-app/scripts/ffmpeg-pins.json). For license and attribution information, see [Lab's GPL-3.0-only license](LICENSE), the [MIT license of the Rust audio tools](sas-native-tools/LICENSE), [third-party notices](THIRD_PARTY_NOTICES.md) and the [plugin licensing policy](PLUGIN-LICENSING.md). For contributions and security reports, see the [contributor guide](sas-app/CONTRIBUTING.md), [code of conduct](CODE_OF_CONDUCT.md) and [security policy](SECURITY.md).
