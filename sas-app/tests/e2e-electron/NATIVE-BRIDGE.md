# Native bridge regression

Run this opt-in Playwright test when changing the Web shim or the Electron preload. It starts a hidden, sandboxed Electron window with Studio’s actual preload, then loads the bundled Web shim. It checks that the original bridge survives, no Web project appears in local storage, and the renderer has no Node globals.

The test compares IPC channels, argument order and replies for Save As, undo, redo, Arranger edit refusals and transport, batch freeze and individual unfreeze. It also waits for the Play and Stop events and checks listener removal.

## Scope

The disposable main process provides synthetic responses. The test exercises real Electron IPC and context isolation. It does not launch Studio, its engines, plugins, authentication or a project database. It cannot verify file persistence, rendering, audio output or full desktop UI behavior. Those require the separate isolated authoring suite.

The window uses an in-memory session and permits only the two local test resources. Playwright uses ephemeral local debugger ports. The fixture removes its own temporary profile on exit. The operator owns the disposable executable, runner directory and platform-specific cleanup.

## Rerun on macOS

From `sas-app`, use installed dependencies and a separately staged, ad-hoc signed copy of Electron under `/private/tmp`. Set `STUDIO_BRIDGE_ELECTRON` to its absolute `Electron.app/Contents/MacOS/Electron` path. The clone needs a unique bundle ID of `com.signalsandsorcery.Regression` followed by an alphanumeric run tag. Each helper ID must begin with that ID and a dot. macOS can write preferences by bundle ID outside the scratch home. Use the disposable runner’s cleanup for those exact domains. Never modify or launch the original bundle for this test.

Run only this spec. The general Electron command builds and launches the full app.

```sh
(
  set -eu
  test -x "$STUDIO_BRIDGE_ELECTRON"
  run=$(mktemp -d /private/tmp/sas-bridge-run.XXXXXX)
  mkdir "$run/home" "$run/tmp"
  printf 'Runner directory %s\n' "$run"
  env -i PATH="$PATH" HOME="$run/home" CFFIXED_USER_HOME="$run/home" TMPDIR="$run/tmp" \
    SAS_REQUIRE_ISOLATED_HOME=1 STUDIO_NATIVE_BRIDGE=1 \
    STUDIO_BRIDGE_ELECTRON="$STUDIO_BRIDGE_ELECTRON" \
    node_modules/.bin/playwright test --config=playwright.electron.config.ts \
      --reporter=list --output="$run/results" tests/e2e-electron/native-bridge.spec.ts
)
```

Expect one passing test. A skipped test means the native check did not run. After reviewing the result, remove only the disposable files created for this run.
