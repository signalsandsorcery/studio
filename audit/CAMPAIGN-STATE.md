# Campaign State — Audit & OSS-Prep (fable-refactor)

> Resume protocol: read this file, then `00-INDEX.md`. Verify branch `fable-refactor`, `git status` clean apart from the user's auth WIP. Full plan: `~/.claude/plans/this-dir-sas-app-is-spicy-volcano.md`.

## 🎉 AUDIT PHASE COMPLETE (S7 2026-06-09)

All waves W0–W10 done: ~190 findings recorded across 13 area files; ~30 already FIXED (P1 blockers, B-002, B-006-1A, B-007, Tier-A rides); 3 false claims refuted before recording; 2 recon errors corrected by later verification (BLD-002 direction, SEC-003 tracked-env). Every test baseline green.

## Now — execution phase. Queued by readiness:

1. **READY when user answers** (decision queue below): B-008 (SDK/plugins, submodules), B-009 (gateway security), B-010 (release/build portability incl. conversation-tracker packaging-or-retire), texture-plugin disposition, GA4 secret rotation (user-side action).
2. **READY when auth WIP lands**: B-004 (layers 12.4k) + B-005 (renderer 5k) + orphan-scripts deletion sweep (BLD-020 list + B-003 candidates) — one combined gate.
3. **B-006 Phase 1B** (dedicated session): SimpleLoopPlayer lock-architecture cluster + ENG-062 render-stop decision + sleep-poll trio + ENG-053 cache decision.
4. **Phase 4 OSS mechanics** — OPENED S9: ✅ THIRD_PARTY_NOTICES.md (2 provenance TODOs flagged inside), ✅ PLUGIN-LICENSING.md, ✅ in-tree license fields (sas-cli/push-bridge/ableton-extension), ✅ history secret inventory (ROTATION LIST: GROQ_API_KEY, GOOGLE_CLIENT_SECRET, DB_PASSWORD, GA4_API_SECRET — see SEC-002). REMAINING: gitleaks completeness pass (needs brew install or fresh-history makes it moot); topology decision packet (binaries→Release assets, drop dawnet-docs, gateway in/out, fresh-history, v3.2.0 tag, branch consolidation); CI (pr.yml + native-nightly + dependabot); B-010b release-machinery consult.
5. **Phase 5 docs** (last): root README rewrite, BUILDING.md (W10 friction map feeds it), CONTRIBUTING→root, drum/instrument READMEs, CLAUDE.md accuracy passes, CHANGELOG release entry. Then P6 release readiness (clean-clone smoke, Errantry full runs, merge to main).

## Decision queue (user)

1. B-008 — SDK + plugin fleet fixes (all submodule commits).
2. B-009 — gateway security (admin auth hardening, dep pins, py3.13 test fix).
3. B-010 — release/build portability (signing env-drive, bucket no-fallback, arch assert, conversation-tracker package-or-retire, un-arched-binary removal, .env.development untrack + example).
4. Texture-plugin: ship / finish / **archive-with-header (rec)**.
5. **Rotate the GA4 API secret** (SEC-003 — it's tracked + in history; rotation is user-side in GA admin).
6. Standing: commit auth WIP → unblocks the ~17.4k-LOC deletions.

## Baseline freshness

| Repo | Date | Result |
|---|---|---|
| sas-app | 2026-06-09 S7 | GREEN 9925 passed (incl. new FK + error-persistence + plugin-host tests) / tsc clean |
| sas-audio-engine | S5b | GREEN 155/155 + B-006-1A binary restaged |
| sas-audio-tool | S6 | build GREEN + smoke 23/23 (new canonical gate) |
| sas-stem-splitter | S6 | build GREEN + restaged (B-007) |
| sas-gateway | S3 | GREEN 112 (bare pytest both env paths) |
| sas-cli | S1 | GREEN 80 |

## Wave ledger (all done)

W0 tracker/baselines · P1 blockers · W2 main-process (30) · W3 music-engine/DB (25) · W4 tools/API/layers (17; layers=12.4k dead) · W5 renderer (18; 5k dead) · W6 engine C++ (35; RT cluster fixed) · W7 tool/stem (21; B-007 shipped) · W8 SDK/plugins (20) · W9 cli/gateway/Errantry (16) · W10 build/release (18; 15 orphan scripts; BLD-002/004 verdicts).

## Session log

- **S7 2026-06-09**: W9+W10 done — AUDIT PHASE COMPLETE. Tier-A shipped: FK-constraint regression net (4 tests, DB-018), preload-parity tripwire script (APPM-080 — zero direction-1 drift confirmed), setup.sh "the old DAW Chat"→S&S. Corrections: SEC-003 filed (.env.development IS tracked w/ real GA4 secret — W10 right, S1 recon wrong; secret value kept OUT of tracker); BLD-025 superseded; BLD-002/004 verdicts recorded. Gateway security cluster → B-009; release portability cluster → B-010; sas-cli port-list captured (CLI-012). ABI gotcha hit + handled (rebuild:jest after native restages).
- (S1–S6 entries: see git log of this file; condensed at S7 to keep the resume file scannable.)
