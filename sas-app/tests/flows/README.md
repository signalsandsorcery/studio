# Studio authoring tests

Use a fresh test profile and synthetic projects. Run from `sas-app` against a local Studio build with a guest configuration and no account credentials. The workflow uses the default Web build. To reproduce production audio behavior stage the sampler-enabled build described in [the Web test guide](../e2e-web/WEB_VS_ELECTRON.md) and set `WEB_STUDIO_SAMPLER=1`.

## Regression runs

All six authoring suites run by default. A missing capability, empty reply or wrong readback fails the run. Run these in Chromium for a quick check or add Firefox and WebKit for cross-browser coverage. The drum and pitched-sample comparison also needs the sampler build and its packs. The [architecture plan](ARCHITECTURE.md) explains how these tests inform the design.

```sh
# Start the local guest server in a separate terminal after building the browser bundle.
STUDIO_E2E_GUEST=1 node_modules/.bin/vite preview --config vite.browser.config.mts --host 127.0.0.1 --port 12865 --strictPort

# Run the checks in another terminal.
export WEB_LAB_URL=http://127.0.0.1:12865/studio/
unset WEB_LAB_CLERK_TEST_TOKEN SAS_E2E_EMAIL SAS_E2E_PASSWORD PLAYWRIGHT_CHANNEL
node_modules/.bin/playwright test -c playwright.web.config.ts --reporter=list \
  project-files project-writers adapter-capabilities edit-history-flow arranger-flow stem-freeze
node_modules/.bin/playwright test -c playwright.web.config.ts --browser=all --reporter=list \
  project-files project-writers adapter-capabilities edit-history-flow arranger-flow stem-freeze
```

The second command requires Playwright Chromium, Firefox and WebKit. For one local Chrome run use `PLAYWRIGHT_CHANNEL=chrome` and omit `--browser=all`. In the **Web Studio E2E** workflow choose **authoring_parity** for the manual cross-browser run. The normal build runs the authoring suites in Chromium. A mobile viewport measures layout and interaction only.

## Where to put behavior

| Flow | Observable result | Shared ownership and host responsibilities |
|---|---|---|
| [Concurrent edits](../e2e-web/project-writers.spec.ts) | Only one tab can commit competing takes. A stale tab cannot overwrite a newer melody or remove its freeze. Scene, tempo and track views agree after reload. | Check the document revision at commit time. Recheck ownership after asynchronous work. |
| [Adapter responses](../e2e-web/adapter-capabilities.spec.ts) | Unsupported hardware and tool calls fail explicitly. An invalid clip, empty scene or missing track cannot cause an edit. | Validate inputs and capabilities before performing writes. Verify effects by reading the result back. |
| [Project files](../e2e-web/project-files.spec.ts) | Save As updates Current Project, assigns a distinct identity and preserves the original. Cancel and malformed imports preserve existing notes. A clean context must recover the exact melody. | Bind display name, project ID, scene, tracks, notes and revision together. The host chooses its storage and picker. Desktop writes a Core package. Browser Save As currently also downloads a portable ZIP. Verify both manifest and project with an independent reader. |
| [Save As onto an existing project](save-as-replace.ts) | The exact name the picker confirmed is replaced without a second question. When the app adds the extension and that name exists, the app asks, and Cancel keeps the project that is there. The open project's own name is refused in words. A headless call replaces only when it says so. The copy has its own identity and the source is kept. | The host supplies its picker, the question's window, an independent read of stored identity and its headless call. Desktop runs it in [the native case](../e2e-electron/save-as-replace.spec.ts). The browser adapter is not written yet. |
| [Edit history](../e2e-web/edit-history-flow.spec.ts) | A deleted track undoes before an earlier bar edit. A new edit clears redo. A → B → A restores the right notes even when both projects contain scene-1. | Use a document-scoped history for musical edits. Reject replies for a superseded document. Avoid separate track and undo stores with different notions of project identity. |
| [Freeze](../e2e-web/stem-freeze.spec.ts) | Two parts enter on different beats. Require track-level freeze state, independent decoded WAVs, frame onset, repeat skipping, unfreeze and stable audio after reopening. | Use the shared Rust render path with the same event plan, presets and sample revisions as live playback. The host stores bytes and resolves opaque artifact handles. The Web reader currently supports origin-local OPFS and blob URLs. |
| [Arranger](../e2e-web/arranger-flow.spec.ts) | A seeded two-scene timeline renders in order. Label and length edits undo together, survive reopen and produce track levels during transport. | Keep the existing arrangement contract and operation semantics. Reuse the Core render clock for playhead and audio. Normalize JSON-RPC replies and events at the host boundary. Keep focus, row layout and chooser actions in the renderer. |
| [Tracks from outside the page](track-tools.ts) | Two tracks are made, muted, soloed, switched off and one deleted. After each step the rows on screen (id, name, Mute, Solo) equal the document's track list. | Desktop's adapter calls the agent tools and the page follows by itself. Web has no tool door: its adapter calls the page's plugin API. On both hosts every edit is shown without a reload (the flow fails if the page is loaded again on the way; the same holds for the transport and scene flows below). |
| [Tempo, Play and Stop](transport-tools.ts) | Two tempo changes reach the display and the document. Play and Stop are read from the engine's own state, the Play button and the active scene's playing mark. Second case: Add Scene while the deck plays lists the scene and leaves the playing scene active. | Desktop: `dsl_set_tempo`, `dsl_play`, `dsl_stop`. Web: `saveTempo` and the Play button, since a browser starts audio only from a gesture. Each adapter supplies its own engine read. |
| [Scenes and tempo from outside the page](orchestration.ts) | A new scene is listed with its length and does not become the active scene by itself. A scene made active moves the document and the page together, three times. The musician's own Add Scene, deck stopped, adds one scene that becomes the active one and is not announced, with the Contract section open and its input focused; a description typed there straight away is asked for that scene only and arrives on it whole (key, chords, genre, prompt) with no other scene changed. A second case: the store refuses the description's prompt, and the scene is left as it was with the artist told once (a contract is written whole or not at all); a third: the same when the description had also set the length and the meter. A fourth: one description is one Undo. In a new project it sets eight bars, 3/4, the tempo, the key with chords and genre, and the prompt; one Undo restores all of it and one Redo returns all of it. The contract generator and the prompt's save are replaced at the host's seam, so no account is needed. Every edit is shown without a reload. | Desktop announces an agent's edit (toast, Scenes section opens); Web's page API has no announcer. One Undo: the page names the step with a token it passes with every save of the description (`src/shared/utils/page-undo-step.ts`). Desktop gives the token to the Core as the group of those writes. Web's store must join saves that carry one token into one recorded step; until it does, the third and fourth cases are red on Web. |
| [Own fonts](own-fonts.ts) | With every outside host blocked, a start loads JetBrains Mono and Rye and asks no outside host for anything. Skipped until the font files are in `src/renderer/assets/fonts`. | None: the page alone decides. |

A project copy is distinct from in-place rename. A scene flag plus audible live MIDI is insufficient evidence for a frozen stem. Time advancing without the selected track producing audio is insufficient evidence for Arranger playback. Record the first failing operation in each scenario. Unreached downstream assertions remain unverified.

## Desktop and device coverage

The [native bridge regression](../e2e-electron/NATIVE-BRIDGE.md) exercises the actual preload and IPC messages with a synthetic main process. It can run separately from the full app and Core.

[Desktop authoring](../e2e-electron/authoring-flow.spec.ts) uses the existing native fixture. It shares the project menu, Arranger and missing-scene assertions with the browser. It covers a Core Save As using the actual IPC handler with only the native picker substituted. Native freeze rendering and playback require a separately qualified synthetic instrument fixture. No desktop results can be inferred from the browser shim.

Only use a disposable dedicated CI host with an isolated HOME, blank app data, a compatible test build, no user plugins or running application, dummy audio, scan suppression and dedicated test ports. The stock fixture resets its test data folder. The native file checks the additional opt-in environment before setup. To check registration without launching Electron use `node_modules/.bin/playwright test -c playwright.electron.config.ts authoring-flow --list`.

On macOS, Windows and Linux record the browser engine or Electron version, component revisions, sample rate and artifact identity. For mobile, verify supported flows on actual WebViews and validate exported notes and markers through each native reader. Track native iOS and Android separately from browser engines and viewport tests.
