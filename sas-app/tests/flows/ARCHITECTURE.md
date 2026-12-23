# Studio authoring and engine plan

Use Electron's observable workflows as the reference. Keep the host responsible for permission, files, UI and device access. Move musical decisions into shared code only when both hosts can verify their behavior. No automatic project conversion.

## Target boundary

Replace independent project writers with one command path. A renderer submits the project ID, expected revision, operation ID and edit. The host checks capabilities and admits the edit to the current document. Shared Rust computes the musical result. A successful durable commit publishes one new revision and updates the read models. Undo, export and the next playback plan consume that same revision. A conflict preserves the unsaved draft and offers a reload or a separate copy.

The command vocabulary can cross Electron IPC and JSON-RPC or call WASM in process. Keep serialization and persistence off the audio thread. Submit immutable, prevalidated event plans to the audio callback at a defined sample frame. Allow the device and transport to continue using the previous plan if the next plan misses its deadline.

| Area | First implementation | Next acceptance test |
|---|---|---|
| Project identity | One page owns a document and revision. The deck follows the selected scene. | Simultaneous signed-in edits preserve both versions or report a recoverable conflict. |
| Adapter capabilities | Refuse unowned MIDI, missing mixer tracks, unsupported hardware and desktop tools. | Inventory remaining deck, setup, panel bus and effects methods. Reject success without a changed readback or a verified idempotent result. |
| Persistence | Serialize Web writers and compensate failed multi-key saves. Revalidate the exact sound inputs inside the stem publication lock. | Kill a synthetic writer at every publication boundary. A second reader must recover one complete version with all referenced audio. |
| Engine | Grimoire resolves clip length on its own tick grid, including the last onset. | Compare native and WASM event frames for tempo, meter, scene boundaries and seek, then compare decoded audio. |

Keep these changes separable. A storage migration can ship independently of a new transport when the revision contract is stable. Before enabling either by default, verify a read-only import, a rollback and a clean reopen from a synthetic old-format document.

## 1. Make the open document authoritative

Start with an account-scoped Web editing session. Bind a page to its project and revision. A storage pointer is a resume hint, never authority to write a different song. A stale page must refuse an edit, keep the current song intact and explain how to reload. A reopen must restore the correct active scene, track IDs, notes, tempo and arrangement together.

Next, move each independently cached copy of these fields behind a single document API. Project it into the renderer, playback and archive writers. Compare those projections after every create, edit, undo, switch, import and reload. Keep audio meters and transient playback position outside the persisted document.

## 2. Report what the host actually did

Require a visible effect for every successful mutation. Start with MIDI ownership and validation, empty freezes and unavailable tool execution. Preserve the existing native IPC contract. An unsupported operation must fail explicitly and leave state unchanged. Test both a supported control and refusal through each adapter.

Next, audit panel routing, effects, monitoring and hardware setup with the UI callers. Hide unavailable controls or surface a useful reason. Verify that a rejected change rolls the control back without an unhandled promise.

## 3. Protect every commit

Serialize competing document writes, check the expected revision inside the lock, reserve unused IDs and reject corrupt indexes. Commit a track's voice and MIDI together. Keep undo entries, user notifications and downloads behind a successful write. Test a forced collision, two writers, A to B to A, a refused write and a clean reload. Exercise browsers without Web Locks separately.

The current IndexedDB transaction only coordinates writers. The account-scoped project keys still live in local storage. The first implementation may refuse a second tab even when two edits could be merged. It cannot protect against an older Studio build that ignores the revision. Keep the last good snapshot and report the conflict instead of retrying blind.

Compensating synchronous writes cannot recover a process killed halfway through a save. Move the index, document, revision and asset references into one IndexedDB transaction. Write immutable audio first, then publish its reference. Retain old storage until a verified readback succeeds. Test interruption at each boundary, quota exhaustion, recovery of an unsaved copy and signed-in server revision conflicts.

## 4. Share the musical decisions

Start with clip duration and trailing rests in Grimoire, using the same Rust transport rules for live playback and offline freeze. Check rendered PCM at multiple sample rates and tempos. Keep WASM version compatibility explicit. Web Audio schedules and delivers audio. UI timers may only observe the sampler transport.

The optional WASM export is `transport_clip_beats`. The plain build and older bundles retain their compatibility calculation. The rounded-onset sampler test requires the new export. Run it with a matching Grimoire build before moving the release pin.

Next, compare native and WASM event plans for scene changes, tempo, meter, seek, note release, arrangement spans and offline renders. Port one rule at a time. Require equal frame offsets and measured audio through main-thread stalls before retiring a fallback. Budget worklet memory and measure underruns with high polyphony.

## Regression and release evidence

Run focused tests before and after each change. Use a synthetic guest browser with clean storage and independent readers. Run the full browser suite at integration. A disposable Electron process with the actual preload and test IPC handlers can catch renderer integration regressions. Full desktop project and audio checks require a separately isolated Studio and Core fixture. Record which process and engine actually ran. Keep public releases and production tests separate from local qualification.
