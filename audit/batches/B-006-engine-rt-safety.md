# B-006 — Engine RT-safety + robustness fixes (Tier C) [AWAITING APPROVAL]

Phase 1 (highest value, smallest blast radius — all verified findings):
1. ENG-050: remove/debug-gate std::cout in processBlock paths (SimpleLoopPlayer).
2. ENG-056: transition-event publication → atomic snapshot (no mutex in processBlock).
3. ENG-052: queue-metadata POD publication (no string copies/mutex in processBlock).
4. ENG-060: queueLoop loads outside the SpinLock; pointer-swap under lock.
5. ENG-051/065: queue metadata cleared only on committed swap.
6. ENG-061: bounds + try/catch on setPluginState blob.
7. ENG-018: catch(...) in processMessage → error response.
8. ENG-019/010: sendAll helper; close on hard send error; checked broadcasts.
9. ENG-062: stop decks/transport around offline render.
10. ENG-055: render-to-temp + atomic rename for deck cache files.

Each lands with: stub-mode Catch2 coverage where feasible (queue state machine, IPC robustness), `ctest` green, `npm run build:native:engine` + `verify-resources` restage, and a manual audio smoke (loop-b queue transition while playing).

Phase 2 (separate, after Phase 1 soaks): sleep-poll → condvar/select trio (ENG-012/013/014/015), FIFO overflow surfacing (ENG-023), clone rollback (ENG-057), cache decision (ENG-053: content-hash vs delete the pathway), queue-overflow flush (ENG-069), shutdown drain (ENG-021).

Explicitly deferred until a Windows port is real: ENG-011/022 (file lock), ENG-057 Windows delete semantics.

Risk note: these touch the live audio path — Phase 1 changes are mechanically small but each gets its own commit so any audible regression bisects in one step.
