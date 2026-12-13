# Findings — sas-audio-engine C++ (W6, completed S5 2026-06-09)

W6a = IPC/lifecycle (ENG-010..049) · W6b = audio/deck path (ENG-050..089). Seeds ENG-001 (FIXED: OE pinned, 245a27d9), ENG-002→deepened by ENG-011/022, ENG-003→deepened by ENG-012/013/014, ENG-004→answered by ENG-053.

## Headline

The audio path has a cluster of REAL RT-safety violations (verified verbatim by orchestrator): std::cout, std::mutex locks, std::string copies, and a SpinLock-vs-file-I/O contention all reachable from `processBlock`. These produce audible xruns exactly at the most musically-sensitive moment (loop-b queue transitions). Fix batch: `audit/batches/B-006-engine-rt-safety.md` (Tier C — needs OK + native rebuild/restage).

## P1 — RT-safety cluster (audio thread; all verified)

### ENG-050 std::cout in processBlock (inline queue transition + post-swap diagnostics)
- Files: src/SimpleLoopPlayer.cpp:483-485, ~935-937. Allocates + locks on the RT thread at transition moments. Fix: delete or #ifndef NDEBUG.

### ENG-056 std::mutex lock in processBlock (transition-event recording)
- Files: src/SimpleLoopPlayer.cpp:474-479 (m_transitionEventMutex; UI thread holds same lock in getAndClearTransitionEvent). Fix: seqlock/atomic flag + POD snapshot or SPSC ring.

### ENG-052 std::string copies + m_queueMutex lock inside processBlock
- Files: src/SimpleLoopPlayer.cpp:420-431. Fix: publish queue metadata as pre-built POD via atomic pointer swap.

### ENG-060 queueLoop holds SpinLock across buffer alloc + disk read
- Files: src/SimpleLoopPlayer.cpp:722-795 (setSize + reader->read under m_queuedBufferLock; audio thread try-locks the same → transitions deferred for the whole I/O duration on slow disks). Fix: load into local buffer, swap pointers under the lock.

### ENG-051/065 Queue metadata consumed/cleared independently of buffer-swap success
- Files: SimpleLoopPlayer.cpp:872-876, 414-487, 910-941. Deferred swap can strand/lose queued-loop metadata (flag cleared pre-swap in the inline path). Fix: single source of truth — clear metadata only after a committed swap.

## P1 — correctness/robustness (engine process)

### ENG-055 Cache WAV deleted in-place while the performance deck may be playing it
- Files: DeckManager.cpp:~1549 + SimpleLoopPlayer loadFile. POSIX inode semantics save the common case; Windows delete would fail unchecked; re-create race remains. Fix: render to temp + atomic rename; never std::remove a possibly-playing path.

### ENG-062 Offline render removes audio callback but doesn't stop decks/transport
- Files: DeckManager.cpp:1555-1567. Render races live transport position. Fix: stopAllDecks()/transport stop around the offline render (match freePlaybackContext pattern used elsewhere).

### ENG-061 setPluginState: no size/sanity bounds on decoded base64 blob
- Files: PluginManager.cpp:394-420. Corrupt/oversized blob → plugin crash/hang (Surge XT especially). Fix: reject size==0 or >10MB; try/catch around setStateInformation.

### ENG-011/022 Windows file-lock stub (deepened): two instances can corrupt the same project
- Files: ProjectManager.cpp:16-53 (#ifdef _WIN32 returns true; macOS flock path is correct incl. EWOULDBLOCK → PROJECT_LOCKED). Fix: CreateFileA exclusive-share HANDLE. (Moot while macOS-only; REQUIRED before any Windows port — keep P2-now/P1-for-port.)

### ENG-018 Non-std exceptions escape the request dispatch
- Files: IPCServer.cpp:399-432 (inner catches std::exception + SasIpcError; catch(...) only at main loop — client gets NO response, connection left hanging). Fix: catch(...) in processMessage → generic error response.

### ENG-021 ~IPCServer/job-queue shutdown may not await running jobs
- Files: IPCServer.h:183-197. Running render/loadAsync lambdas can dangle manager pointers at teardown. Needs runtime confirmation of BackgroundJobQueue::shutdown semantics; fix = drain-with-timeout before destruction.

### ENG-010/019 Socket write robustness: broadcast ignores send() result; sendResponse breaks on error mid-frame
- Files: IPCServer.cpp:476-492 (single unchecked send per client), 435-451 (break leaves partial frame, connection kept). Fix: shared sendAll helper; on hard error close + mark disconnected (a half-written newline-framed stream is unrecoverable).

## P2

- ENG-012/013/014 sleep-poll trio (deepened): loadAsync 10ms message-thread wait (worker-thread, adds ≤10ms/RPC-step), AudioRecorder writer 5ms drain poll, main-loop 10ms tick (busy-ish; runDispatchLoopUntil returns immediately when empty). Fix: condition variables / select()-with-timeout (ENG-015). Real but modest; batch together.
- ENG-017 10MB line buffer: parse of giant payload stalls the IPC tick; per-message cap (1MB) + parse guard.
- ENG-020 m_running plain bool (atomic), ENG-025 closed-socket entries linger until end-of-pass.
- ENG-023 AudioRecorder FIFO overflow drops frames silently → chunk metadata inconsistent with WAV length; surface a dropped-frames counter.
- ENG-053 (answers ENG-004): the deck render cache is DELETED ON EVERY LOAD ("no content hash yet") — so no staleness exists today; the cost is a full re-render on every scene→deck load (slow loads, the TODO's real meaning). Decide: implement content-hash keying (the TS side already has content-hash patterns: layer_stems) or delete the dead cache pathway honestly.
- ENG-057 cloneSceneToDeck partial-failure leaves orphan tracks (matches historical "accumulation bug" comment); add rollback.
- ENG-058 per-layer render: a deduped-out duplicate track that was IN trackIds is silently omitted → warn when dedupe intersects the filter.
- ENG-059/064 defense-in-depth contract ambiguity (C++ stops vs TS mutes; Solo-mode only) — document the contract + assertion; don't let the two diverge.
- ENG-063 isCacheValid check is cosmetic while ENG-053 stands.
- ENG-066 bar-boundary integer math edge (needs runtime confirmation).
- ENG-069 command-queue overflow logged but unrecovered → latest-command-wins flush per deck.
- ENG-016 recursive m_clientsMutex + handler→broadcast nesting — document lock hierarchy (latent).

## P3 / minors

- ENG-054 PluginManager verbose logging on state restore; ENG-068 per-track stderr in findSceneTracks → debug-gate.
- ENG-024 m_projectLockFd initializer hygiene.
- ENG-026 outer-catch scope comment.
- ENG-070 built-in-plugin state restore path untested/undocumented.

## Highest-value missing tests (stub-mode Catch2 where possible)

1. Queue-transition state machine: metadata never lost/double-consumed across deferred swaps (ENG-051/065).
2. IPC robustness: oversized line, malformed JSON, non-std exception from a handler → error response + connection survives (ENG-017/018).
3. cloneSceneToDeck failure-path rollback leaves zero orphan tracks (ENG-057).
(+ W6a's broadcast partial-write test; Windows-lock test when a port happens.)

### ENG-001 OE not pinned — FIXED
- Status: fixed (245a27d9) — pinned submodule @ d5dbd51f; .gitignore rule removed; README updated.
