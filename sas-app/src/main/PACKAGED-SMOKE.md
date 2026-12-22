# The packaged smoke

A bounded, headless start of the packaged macOS app inside a sandbox that the launcher sets up first. An ordinary start is not affected.

## How it starts

1. `scripts/release-headless-smoke.js` checks the reviewed receipt against the source, the candidate's file list and the macOS release. It creates the private folders and copies the receipt, read-only, into the control folder.
2. The packaged app starts in `main-entry.ts`. With `SAS_PACKAGED_SMOKE=1` it does not load `index.ts`.
3. `packaged-smoke-contract.ts` checks the environment, the folders, the contract file and the identity of the running app. Any difference refuses the start.
4. `packaged-smoke-review.ts` requires a passed sandbox review: all seven controls passed, for this macOS release. Without one the start is refused with `PACKAGED_SMOKE_CUTOVER_PENDING`.
5. `packaged-smoke-runtime.ts` starts the engine it owns, the API and the MCP server, and then writes the ready file.

The ready file says that the app started. It is not a release receipt.

The launcher needs release scripts that are not part of this repository, so it cannot be run from this source alone.

## What refuses a start

| Message | Meaning |
|---|---|
| `PACKAGED_SMOKE_ISOLATION_REFUSED` | The switch is malformed, or a path, port or inherited variable is not the fixed layout. |
| `PACKAGED_SMOKE_CONTRACT_REFUSED` | The contract file, its folders or the app's identity do not match. |
| `PACKAGED_SMOKE_CUTOVER_PENDING` | There is no passed sandbox review for this macOS release. |
| `PACKAGED_SMOKE_WRONG_ENTRY` | A smoke request reached `index.ts`, which loads the whole app and never runs a smoke. |

`main-entry.ts` prints one fixed line for each of these, so that nothing from the contract reaches the log.

## Rules

- The layout is fixed: a new folder `/private/tmp/sas-packaged-smoke-<32 hex digits>`, owned by the user, mode 0700, and ports 21843, 21850 to 21862 and 21870.
- The sandbox comes from the launcher, before Electron starts. An environment variable is never proof of it.
- The app starts and stops only the engine it owns. It never attaches to, or stops, another process.
- No plugins, hardware playback or rendering are admitted.
