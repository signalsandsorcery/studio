# Arranger Blueprint — the Arrange Half of the Platform

**Status: approved blueprint (2026-08-05). Phase 0 in progress.** This document is the durable reference for the Arranger program — the cloud arrangement phase that complements the desktop Compose phase. It spans `sas-app`, `sas-gateway`, `sas-audio-tool`, and the new `sas-arranger` repo.

---

## 1. Vision

The Compose half (loop workstation: scenes, MIDI, plugins, samples) is mature. The Arrange half is the next ~50% of the platform:

1. The user hits **Freeze & Push**: every layer of every scene renders to an audio stem and uploads — with ALL musical metadata — to the cloud.
2. A cloud generator produces **arrangement drafts**: DJ-style arrangements over the project's scenes — chop, mute layers, stutter, reverse, crossfade, filter-sweep, tape-stop — operating on per-layer stems with full knowledge (roles, families, chords, keys, BPM, onsets, MIDI, loudness). A DJ has cue points; this generator has *everything*.
3. A **responsive web app** (phone browser; later embedded in the desktop side panel as a plain webview with zero IPC; later an Android TWA) plays a draft, takes **GOOD / BAD / LOCK** feedback anchored to structural blocks, and **Remix** regenerates honoring it.
4. Arrangements are NOT final mixes, but auto-mix (per-stem LUFS alignment + master limiter) is included.
5. The arrangement **contract** reconstructs a draft with 100% determinism: `render(contract, bundle)` is bit-stable. Generation may be stochastic (seed recorded) — the contract is the durable record.

## 2. Decisions (locked)

- **Storage: Tigris** (Fly-native S3-compatible; gateway + worker live on Fly). Fly connects to S3 natively via Tigris, or any external bucket via SDK.
- **Delivery: download, not stream.** The worker renders each draft to one encoded file (AAC-LC `.m4a` ~192 kbps — iOS-Safari-safe) + `peaks.json` + draft metadata; the client downloads via presigned GET. No HLS/range infrastructure.
- **Feedback binds to structural blocks** (the generator's section units, stable `block_id`s in the contract). Raw tap time is also recorded for later re-interpretation.
- **v1 client: responsive web SPA** in a new repo; desktop embed = the same URL in a webview; Android TWA later.
- **No MIDI/plugins in the cloud, ever.** Audio-domain DSP over pre-rendered stems only.
- **The LAYER is the atomic unit — everywhere, from the first demo on.** Arrangements and transitions chop/blend individual layer stems, never full-scene mixdowns. Sections build by layer accumulation across loop repeats (a scene loops 4×: drums-only pass 1, +bass pass 2, +harmonic pass 3, full by pass 4); blends treat each layer independently (its own crossfade/band-swap/filter/entry). Sole mixdown exception: user-authored transition scenes pass through as authored audio (their fades are baked automation). Feedback therefore always rates a *layer recipe* — which is what makes remix learning rich.
- **No time-stretch v1**: BPM is per-project (`projects.tempo`, actively locked once 2+ scenes exist), so all stems are grid-aligned by construction. Time signature is per-scene.
- **Generator brain: hybrid, procedural-first.** The seeded procedural core owns everything that must be stable, instant, and free (block lattice, LOCK carry-forward, energy ladder, auto-mix, plain remixes). Gemini advises at exactly two rare joints, behind a per-arrangement flag: one call at NEW-arrangement creation (pick/parameterize the form from the scenes' character) and optional re-thinks of BAD-rerolled blocks. Plain remixes never cost an LLM call. Rationale: remix is the hot loop; reroll/LOCK stability is trivial with seeds; the deleted autonomous transition pipeline (8c8b2a50) showed LLM *structure* planning underperforms even where the LLM excels at *content*.
- **Transitions are auto-generated — in the cloud, audio-domain** (see §8). Desktop auto-generation of MIDI transitions at freeze time is explicitly NOT v1; it is the designed v2 escape hatch for key-distant seams if listening demands it.

## 3. Architecture

```
┌─────────────────────────┐        ┌─────────────────────────────────────────────┐
│ sas-app (Mac)           │        │ Fly app: sas-gateway (ONE image, 2 procs)   │
│ Freeze & Push:          │  JSON  │ ┌────────────┐        ┌───────────────────┐ │
│  render stems (lock) ───┼───────►│ │ app        │        │ worker            │ │
│  stage + manifest       │  only  │ │ FastAPI    │Postgres│ Python poller     │ │
│  upload client ────┐    │        │ │ /arranger/*│◄──────►│ + node (generator)│ │
└─────────────────────────┘        │ └────────────┘  jobs  │ + sas-audio-tool  │ │
                     │ presigned   │                       │ + ffmpeg static   │ │
                     │ PUTs        │                       └───────▲───────────┘ │
                     ▼             └───────────────────────────────┼─────────────┘
              ┌─────────────────────────────────────────────┐  /data volume (blob LRU
              │ Tigris: u/<user>/p/<project>/blobs/<sha256> │   cache + job scratch)
              │         u/<user>/p/<project>/drafts/<id>/…  │
              └───────────────▲─────────────────────────────┘
                              │ presigned GET (audio + peaks + contract)
              ┌───────────────┴───────────────┐    same URL in desktop webview;
              │ sas-arranger (new repo)       │    Android TWA later
              │ packages/contract | generator │
              │ packages/web (SPA)            │
              └───────────────────────────────┘
```

**Language split:** Python = plumbing (gateway routes, worker orchestration); **TypeScript = musical brain** (contract schema/validator/canonicalizer + generator — importing the platform's role sets and family resolver rather than porting them, honoring the single-source-of-truth rule); **C++ = DSP** (`sas-audio-tool` extended with `mix`, `concat`, `peaks` — one versioned static binary as the determinism anchor; the orphaned TS wav utils are its parity-test spec, not production code). The worker shells to `node` (generate) and `sas-audio-tool`/`ffmpeg` (render/encode), all in one Docker image.

**Why a Fly pod can run the DSP/MIR workload:** Fly Machines are plain Linux VMs running our own Docker image. All worker audio work (chop/splice via `trim-range`/`concat`/`mix`; FX via `filter-sweep`/`tape-stop`/`eq`/`compress`/`reverb`/`limit`; MIR via `analyze`/`onset`/`detect-key`/`loudness`) is **offline file→file** through the static ~532 KB C++ CLI — no audio device, no GUI, no realtime constraints, no GPU. Production precedent: the gateway pod already runs native onnxruntime CLAP inference (`/v1/embed/text`). Most MIR happens at freeze time on the Mac and ships in the manifest, so cloud MIR is the exception. Sizing: a few minutes of 48 k/24 audio across 10–20 lanes renders in seconds-to-tens-of-seconds on shared-cpu-2x/4 GB. The only true cloud "can't" is by design: plugin/MIDI rendering. (The tool has no `delay`/`echo` command; if the generator wants delay throws — desktop uses a plugin preset — that's a small C++ addition.)

## 4. The three artifact classes

1. **Bundle** — immutable, content-addressed snapshot. `bundle_hash = sha256(canonical manifest)`; the manifest embeds per-file sha256 → transitively pins every byte. Canonical sample rate forced at push (desktop `convert`, SINC_MEDIUM; the cloud never resamples). Includes the metadata every pre-existing exporter drops: `scene_type` + transition edges, per-scene `chord_progression` blob (the one the runtime actually reads), `layer_family`, roles joined onto stems, `performance_stacks/nodes` (the user's own song order — a strong generator prior), MIDI as SMF blobs (analysis/display only), and per-stem freeze-time LUFS/peak/onsets.
2. **Contract** (`arrangement/1`) — blocks tile the timeline (no overlap; all blending inside a block). Block kinds: `section` (one scene) | `blend` (exactly two — generalizes the old `TransitionABPlan`). Within blocks: lanes (one per `stem_ref`, non-overlapping events) using the proven grammar from `src/shared/types/transition-plan.types.ts` — chop (`bar/start_beat/duration_beats/source_bar`), fades, reverse, stutter, volume (0 = mute) — plus processors (`equal_power_fade`, `band_gain`, `filter_sweep`, new `tape_stop`) on lanes and on block `master_processors`. Stems referenced by content hash via `stem_refs` indirection, never names. Coordinates are block-relative → a LOCKed block is a byte-identical JSON subtree wherever it sits. `block_id` is stable across the draft lineage (form frozen per-lineage in v1); each block carries a `content_digest`; JCS-canonical serialization → `contract_hash` (a non-hashed `annotations` subtree holds volatile data). A `mix` section carries per-stem LUFS-trim `stem_gain_db` and master `{target −14 LUFS-I, limiter ceiling −1.0 dBFS}`.
3. **Feedback** — append-only `feedback_events` (draft_id, block_id, verdict good|bad|lock|unlock, tap_time, payload JSONB; `signup_events` precedent). Effective state = latest event per (draft, block). Because every block is a per-layer recipe, one tap rates a specific **layer combination**: rejected-pattern sigs and preference counters key on exactly that (mute-shape hash = sorted (role, on/off) roster + fx technique + energy bucket), and the contract preserves the full per-lane detail behind the block_id. `payload` JSONB reserves room for finer per-layer signals later (e.g. long-press a layer chip) with no schema change.

## 5. Determinism regime

Invariant: `render(bundle_hash, contract_hash, renderer_version) → master_wav_hash`, scoped to the production linux-x64 binary (cross-platform equality tested, not promised). Single-threaded DSP, fixed summation order, double accumulators, no dither, no wall-clock inputs. The lossy encode and peaks are derived artifacts OUTSIDE the guarantee — the WAV master hash is the record. Golden-file CI in `sas-audio-tool` (micro-bundle + contract suite → committed hashes; regeneration only via explicit script + version bump). The generator is also deterministic given seed: sha256-path RNG `rng("block", block_id, …)` keyed by block_id (not index), so rerolling one block never reshuffles others.

## 6. Generator v1 (all pure TS)

- **A — scene profiling**: energy from onset density / stem count / hasKick / hasBass / LUFS.
- **B — form template pick**: three shipped (club-arc, ambient-arc, radio-arc), scored vs genre + scene energy spread; scene→slot assignment minimizes inversions vs the performance-stack order.
- **C — block skeleton**: + 4-bar blends between differing scenes; blend strategy from circle-of-fifths key distance (overlay vs mask; bass always low-band swap; two kicks never overlap).
- **D — per-block mute matrix**: role-bucket energy ladder (intro = no kicks/snares; breakdown = no kicks/bass; drop = everything), entries/exits quantized to loop boundaries.
- **E — event placement**: in-phase tiling; incoming lanes ride their loop's TAIL bars so the next section lands on source bar 1; stutter/reverse fills snapped to the onset grid; hp-sweep into drops, lp-sweep into breakdowns, occasional tape-stop.
- **F — auto-mix**: role LUFS targets → `stem_gain_db`; master normalize + limit.
- **G — remix**: LOCK/GOOD-kept blocks copied verbatim (digest-verified); BAD → reroll with sub-seed epochs avoiding a `PatternSig` rejected-set (hash of form_role + mute shape + fx tags + energy bucket); GOOD promotes counters in a rebuildable `preference_state` biasing future seeded draws.
- **LLM policy (hybrid, procedural-first)**: stages D–E sit behind `proposeBlockPlan(BlockContext)`. The Gemini advisor (existing gateway proxy) is called only (1) once at new-arrangement creation to pick/parameterize the form from the scenes' character and (2) optionally for BAD-rerolled blocks, behind a per-arrangement flag. LLM output is validated JSON (validate-and-repair), snapshotted into the contract like any other decision; plain remixes never call the LLM.

## 7. Freeze & Push UX — two channels

Computing a track's deep freeze-hash needs NO rendering (its inputs — MIDI hash, preset state, FX blob, role — are all DB-side), so sync splits:

1. **Metadata heartbeat** (cheap, continuous): for arranger-connected projects (opt-in at first push), every mutation — hooked at the ToolRegistry chokepoint, debounced ~30 s — POSTs a tiny project snapshot: scene/track structure + per-track freeze hashes + musical metadata. KBs of JSON, never the `.sas` file. The cloud always knows what the project IS now and exactly which stems it lacks.
2. **Stem sync** (explicit, expensive, incremental): render + upload — but incremental by construction. The freshness check reuses on-disk freezes with matching hashes (tracks already frozen via the ❄ workflow cost zero render time); only changed tracks re-render; only missing hashes upload. First push is the big one; later pushes are proportional to change.

Push implies save-first (existing dirty-tracking), proceeds with exclusions surfaced rather than all-or-nothing (silence-belt/failed layers excluded with a warning), and requires the app + engine open. The **arranger view renders precise staleness** from the snapshot-vs-bundle diff: *"Arrangements use audio from push #4 (Aug 3) — 4 layers changed since (bass in Dusk, lead in Pulse…). Open the app on your Mac to push."* A web-side "request push" nudge (surfaced in the desktop app on next focus) closes the loop; idle-time opportunistic freezing is a flagged later option (global render-lock contention).

## 8. Transitions — mapping the local model to the cloud

The desktop transition-as-scene model (dedicated bars, authored in the TARGET key, a strategic pivot-chord change, NEW LLM-generated MIDI rendered through VSTs) does **not** translate to the cloud — that is *compositional* transition-making and requires plugins. The cloud takes the *DJ* paradigm, as a ladder:

1. **Blend blocks** — per-lane crossfades, bass/kick band swaps, filter sweeps, stutter/reverse fills, tape-stops.
2. **Chord-aware chop selection** — the bundle carries every scene's per-beat chord grid, so the generator chooses WHICH bars/chops of *existing* harmonic material sit at the seam for the best voice-leading path into the target's opening chord (`conforms_to` in the event grammar — the deleted v1 pipeline's chop-conformity machinery, revived). Sparing micro `pitch-shift` (±1–2 st, filtered, in motion) is available as spice.
3. **User-authored transition scenes** bundled as full-scene mixdowns, used verbatim when their from/to edges match a seam (they can't be per-track frozen — live fade automation).

**v2 escape hatch**: freeze-time AUTO-generation of MIDI transitions, restricted to key-distant adjacent performance-stack pairs, rendered as mixdowns on the Mac during push — triggered only if listening shows distant-key seams sound thin.

## 9. Harmonic single-source rule (no drifting rule engines)

Exactly ONE harmonic brain, in TypeScript. Three structural guarantees:

- (a) The renderer (C++) and worker (Python) are **theory-free** — the contract contains only resolved decisions (sample offsets, gains, curves), never harmony.
- (b) The bundle ships the **app's own** chord grids/keys/roles as data — the server never re-derives harmony from audio.
- (c) The generator **imports the app's theory code, never ports it**: extract the pure theory layer into a shared package **`@signalsandsorcery/music-core`** — chord grammar (`parseChordString`/`buildChordString` + `CHORD_TYPES` from `music-theory-constants.ts`), per-beat grid expansion (`chord-timing.ts`, `chord-grid.ts`), key-relationship/circle-of-fifths distance, `harmonic-rules-engine.ts`, `instrument-classification.ts` role sets, `layer-family-resolver.ts` — consumed by sas-app (mechanical move + re-export from old paths, zero behavior change, existing jest suites gate; CLAUDE.md canonical-role pointer updated deliberately; plugins unaffected — they use `host.getValidRoles()` at runtime) and by `sas-arranger/packages/generator`. Same publish muscle as the plugin SDK.

Where cross-language duplication is ever truly unavoidable, shared golden test vectors are the fallback (the C++-vs-Python DSP parity pattern) — but harmony stays TS-only by construction.

## 10. Project changes after push — bundle versions & arrangement rebase

The desktop remains the sole source of truth; every Freeze & Push seals a NEW immutable bundle version under the same project (a bundle chain per `document_id`). Existing drafts stay pinned to the bundle they were rendered from — **a draft never mutates**. Change detection is free (deep freeze hashes): push N→N+1 classifies every stem as *unchanged* (not re-rendered, not re-uploaded), *modified* (same scene_id+track_id, new hash), *added*, or *deleted*.

Carrying an arrangement forward is an explicit **rebase**, never automatic — "this arrangement is on push #3, latest is #5 — Update?" creates a new draft whose contract re-binds `stem_refs` by (scene_id, track_id) → new hash:

- **unchanged** → blocks byte-identical, LOCKs fully preserved
- **modified** → *structure-lock*: a locked block keeps its events verbatim but renders with the new audio, badged "lock kept · audio updated"
- **added** → offered to the generator in non-locked blocks only ("weave in new layers")
- **deleted** → lanes dropped, affected locks surfaced as degraded
- **structural invalidation** (scene deleted/re-barred) → those blocks regenerate, locks reported unpreservable

**Feedback carry-forward (2026-08-30, `sas-gateway/app/services/arranger/feedback_carry.py`).** `block_id` is positional and renumbered per draft, so feedback does NOT carry by id (the "for free" claim that used to stand here was never true — every child draft started with an empty log, so a LOCK lapsed after one remix and a re-push stranded every verdict). Every child draft — remix, edit, restyle, refresh onto a re-pushed bundle, duel-apply — now inherits its parent's verdicts as copied `feedback_events` rows (`payload.carried_from`), decided per target by a strict classifier in the worker once the child's contract is final:

- targets match by `block_key`: sections `sec:<scene_id>#<n>` (n = that scene's ordinal instance, the A1/A2 numbering), blends and seams by the adjacent section keys, zones append `:tail`/`:head`;
- a verdict carries ONLY if the block's layer roster — every `(scene_id, track_id, content_hash)` it references — is byte-identical; any re-rendered, added or removed layer drops ALL of that block's verdicts and the report names the layers (`GET /drafts/{id}/feedback` → `carry.dropped[].reason` = `audio_changed` | `block_gone` | `consumed`);
- LOCK and GOOD are sticky generation after generation until an explicit UNLOCK; BAD is consumed once the block's recipe changed (rerolled / redesigned / edited) or, for a seam, once that seam was rerolled — it carries only while nothing was done about it;
- carried rows are compacted (≤1 lock + ≤1 good|bad per target) and never touch the contract or its hash.

Duel priors are content-hash keyed and project-scoped, so they survive pushes on their own; refresh now forwards them to the lowering like every other mode. Known limits: the SPA's unsent staged items stay keyed to the old draft id after a push; prior items keyed on a re-rendered stem's hash go silently inert (no decay).

## 11. Multi-tenancy, deletion & limits (first-class)

- **Isolation:** object keys prefix-scoped `u/<user_id>/p/<project_id>/…`; the blob dedup ledger is scoped **per project** (PK user_id+project_id+sha256). Dedup where it matters (re-pushes of the same project) is preserved; cross-project dedup is deliberately sacrificed so **delete project = one S3 prefix delete + one DB cascade** — no refcounting for correctness. **Delete user = the `u/<user_id>/` prefix + CASCADE from `users`**; Clerk `user.deleted` webhook triggers the full purge.
- **Query scoping rule** (mirror of sas-app's project_id rule): user identity comes ONLY from the verified Clerk JWT, never a request body; every arranger lookup joins through `projects.user_id = :jwt_user`.
- **Deletion surfaces:** `DELETE /v1/arranger/projects/{id}`; bundle retention keep-latest-N per project PLUS any bundle still referenced by a kept draft, then in-project GC of blobs unreferenced by kept bundles; draft retention drops master WAVs first; janitor reaps expired never-finalized pushes.
- **Limits:** tier columns `arranger_storage_bytes_limit`, `arranger_max_bundle_bytes`, `arranger_max_projects`, `arranger_renders_per_day`. The manifest declares total bytes up front, so begin-push **atomically reserves** (audio-usage reserve pattern) and refuses oversize pushes before any byte moves; finalize reconciles to actual. Usage surfaced in `/v1/me/usage`.

## 12. Gateway schema & routes

**Migration `008_arranger_core`:** `projects` (user_id + document_id unique) · `project_snapshots` (project_id, snapshot_hash, payload JSONB, created_at — latest = the cloud's live view; retain last few) · `bundles` (project_id, bundle_hash uq, manifest JSONB, state uploading|sealed|expired|failed) · `blobs` (PK user_id+project_id+sha256) · `bundle_files` · `arrangements` (lineage root) · `drafts` (arrangement_id, bundle_id, parent_draft_id, contract JSONB, contract_hash, seed, generator/renderer/orchestrator versions, master_wav_hash, status, audio/peaks keys) · `render_jobs` (state machine, FOR UPDATE SKIP LOCKED, heartbeat + reaper) · `feedback_events` · `preference_state` · tier columns + `user_arranger_usage`.

**Routes (`app/routes/arranger.py`, Clerk-authed):** `POST /v1/arranger/bundles` (begin/resume push: manifest in → dedup plan + presigned PUTs out; idempotent by bundle_hash; reserves storage quota) · `POST …/bundles/{id}/finalize` (HEAD-verify blobs, seal) · `GET …/projects[/{id}]` (incl. freshness report) · `POST …/projects/{id}/snapshot` (heartbeat) · `POST …/projects/{id}/drafts` (reserve render quota → draft+job → 202) · `GET …/drafts/{id}` (status; when ready: presigned GETs + contract + per-block times + dispositions) · `POST …/drafts/{id}/remix` · `POST/GET …/drafts/{id}/feedback` (batch) · `DELETE …/projects/{id}`. Worker talks only Postgres + Tigris. CORS gains the web origin. Web polls draft status (2–5 s); no websockets v1.

**Upload protocol (desktop):** render + stage under `withLock('arranger-push')` into a dedicated staging dir (immune to stem-cache eviction) → release lock → POST manifest → parallel presigned PUTs (concurrency ~4, per-file retry, sha256 checksums) → finalize (409 lists missing → re-put). Resume = re-POST the same manifest (idempotent). Content-hash dedup ⇒ incremental re-push uploads only changed stems. **The skip list is storage-verified, never ledger-trusted:** begin HEADs every skip candidate against Tigris and prunes dead ledger rows (releasing their quota bytes) so their blobs land back in the upload list — a blob missing from storage can reopen even a sealed bundle rather than silently sealing over a hole; the desktop client answers an incomplete finalize by re-beginning (idempotent) and re-uploading exactly the missing blobs. Freeze-side incrementality mirrors it: muted layers are skipped outright, unchanged layers are `layer_stems` cache hits, and per-stem analysis (file sha256 + BS.1770 loudness, migration 079) persists on the cache row so a 100%-cached re-push does no hashing or loudness subprocess work at all.

## 13. Phases

- **Phase 0 — Walking skeleton.** Freeze & Push → QR code → phone plays a continuous LUFS-aligned arrangement that BUILDS layer by layer. Per-layer stems from day one (existing `LayerRenderService.renderSceneLayers` recipe; `audio_tracks` join in Phase 1); flat generator = one section block per performance-stack node with a naive additive layer build + per-lane equal-power blends, emitted in Contract v1 shape. Deliverables: `sas-audio-tool` linux target + `mix`/`concat`/`peaks` + goldens; gateway migration/routes/worker + Tigris; desktop push service + `arranger_push` ToolRegistry tool; this doc.
- **Phase 1 — Real bundle + incremental push.** Bit-honest stems for all three track tables; full dropped-metadata list travels; freeze-time analysis; quotas; progress UI + resume; metadata heartbeat + freshness report.
- **Phase 2 — Web app v1.** New repo `sas-arranger` (`contract`, `generator` (stub), `web`): Vite + React + TS + TanStack Query + Clerk web SDK + `<audio>` + canvas waveform + Media Session; staleness banner; desktop webview embed.
- **Phase 3 — Generator v1 (riskiest musically — budget iteration).** Contract schema frozen + validator/canonicalizer/hashing; stages A–F; block chips in web; authored-transition reuse.
- **Phase 4 — Feedback + Remix.** GOOD/BAD/LOCK bar (offline outbox), remix endpoint (dispositions + rejected-sigs + preferences), digest-verified lock carry-forward, lineage switcher, LLM advisor behind its flag, arrangement rebase.
- **Phase 5 — Hardening & ops.** Golden CI gating deploys; TS↔C++ parity suite; janitor; worker scale-to-zero; FLAC/multipart flags; PWA/offline; TWA; request-push nudge; opportunistic freezing (flagged); `explore` mode; LLM-advisor expansion only if the Phase 4 A/B earns it.

## 14. Risks

1. **Generator musicality** (Phase 3) — mitigated by contract-first design (quality iterates with zero infra churn), seeded determinism, fast remix loop, performance-stack prior, ear-calibration culture.
2. **Phase 0 deploy mechanics** (per-process mounts, static ffmpeg, Tigris checksum headers) — fallback Content-MD5 verified at finalize.
3. **Auto-mix ceiling** (no sidechain v1) — role LUFS targets + limiter = "credible draft"; UI copy says "Draft".
4. **Upload robustness on flaky networks** — idempotent begin + per-file resume by design.
5. **Form-frozen-per-lineage** — a user who hates the *form* starts a new arrangement (cheap); form-mutation ops are the designed v2 extension (block-relative coords already permit).
6. **Non-4/4 + 2-bar scenes** — blends only between same-signature scenes, hard-cut fallback; a 3/4 fixture in tests from day one.

## 15. Verification

- Per-repo suites per CLAUDE.md; `sas-audio-tool` smoke + new golden determinism suite (fixture bundle + contract corpus → committed master hashes, linux-x64 + mac-arm64); TS↔C++ parity tests (wav-mix/lane-gain-envelope fixtures → `mix` bit-equality for sums, ≤1 LSB for curves).
- End-to-end Phase 0 script: push seed project → poll draft → download m4a → assert duration/LUFS/master_wav_hash stable across two renders.
- Errantry: unaffected initially; when `arranger_push` registers, run the friction diff per the tool-authoring skill.

## 16. Reuse map (verified foundations)

| Need | Existing asset |
|---|---|
| Bundle spec precedent | `docs/deep-freeze-and-export.md` §6 ("P2b Deep Export" — this program completes it) |
| Bit-honest stems | `src/main/services/track-freeze-service.ts` + `track_freezes` (mig 077) |
| Per-layer render (Phase 0) | `src/main/services/layer-render-service.ts` + `layer_stems` (mig 053) |
| Exporter template | `src/main/services/ableton-export-service.ts` |
| Content-addressing + checksums + atomic zip | `src/main/services/project-export-service.ts` |
| Op grammar | `src/shared/types/transition-plan.types.ts` (orphaned v1 types) |
| Multi-lane mixer + envelopes (parity spec) | `src/main/utils/wav-concat.ts`, `wav-mastering.ts` (`wav-mix.ts` and `lane-gain-envelope.ts` were used by nothing and are gone; git history has them) |
| Server DSP kernel | `../sas-audio-tool` (18 commands; license-clean; Windows port proven) |
| Role taxonomy + family resolver | `src/music-engine/constants/instrument-classification.ts`, `src/music-engine/services/layer-family-resolver.ts` |
| Cloud auth | `sas-gateway/app/auth.py` Clerk JWT dependency |
| Quota pattern | `sas-gateway/app/services/audio_usage_service.py` atomic reserve |
| Desktop→gateway auth | `src/main/auth/clerk-oauth.ts`, `src/main/services/gateway-client.ts` |
| Render lock | `src/main/services/transition-render-lock.ts` |
| Project identity | `projects.document_id` (mig 067) |

## Post-blueprint: Export Mix to Ableton (2026-08-06)

> **Unavailable on Core.** `arranger_export_ableton` is refused on Core projects (every project
> now): `no('arrangement')` in `src/main/tools/tool-core-classification.ts`, and
> its handler (`src/main/tools/arranger-tools.ts`) answers
> `legacyArrangementRefusal`. The music-DB mix exporter it used was
> unreachable and was removed in S-591C (#268). The section below is the
> design as it shipped on the legacy engine.

A finished draft exports into Ableton Live's Arrangement view as a
"skeleton + reference" bundle: clean per-layer stems with exact clip
geometry from the contract, plus the muted rendered master for A/B. See
`docs/ableton-export.md` § "Arrangement (mix) bundles".

## Post-blueprint: Phase 6 hardening (2026-08-08)

Shipped alongside the pan/hybrid-seam activation deploy:

- **BAD seams never reuse their old bed.** Seam verdicts + a per-generation
  `epoch` ride inside `contract.remix` (stamped by the worker before the
  contract becomes the immutable record — determinism holds); `seam_bed`
  salts the request seed with the epoch while the seam is marked reroll.
  GOOD/unrated seams keep their seed, so unrelated remixes never churn beds
  the user liked.
- **Acceptance line + WAV fmt probe.** `arranger.render_done` logs
  sections/blends/beds-fulfilled-vs-requested/lanes/treatments/panned-stems
  and a blob format histogram; non-integer-PCM stems warn loudly before a
  python-side reader dies mid-seam.
- **Validator words in LLM retries.** All three loops (matrix / edit /
  redesign) quote the brain's stderr — enforceLocks violations especially —
  in the retry prompt instead of a bare "rejected".
- **E2E sweep**: `sas-gateway/scripts/e2e_arranger.sh` (E2E_CONFIRM=1;
  consumes 2 renders) drives create → feedback (LOCK + seam BAD) → remix and
  verifies the epoch bump and the bed re-roll.
- **Stability AI attribution footer** in both web shells (Community License
  requirement for hosting Stable Audio).

## Post-blueprint: Alt-tracks — alternatives, not layers (2026-08-09, brain-0.12.0)

Everything above assumes each pushed layer is an independent voice that may
stack with every other. **Alt-tracks** add the other case: n tracks that are
interchangeable versions of ONE part (two leads, same role, different preset).
They are equally good and must NEVER sound together — the artist's intent is
*variety across time*, not density.

- **Wire**: two additive `bundle/0` stem fields, `alt_group_id` +
  `alt_group_order`, emitted only for grouped tracks (an alternatives-free
  project's manifest and bundle hash are unchanged). Validated in
  `sas-gateway/app/services/arranger/contract.py`.
- **All members ship.** Locally the non-playing members are engine-muted, never
  DB-muted, precisely because the push drops DB-muted layers and the brain
  needs the whole palette to alternate from.
- **Brain**: grouped rows are tagged `[ALTERNATIVE to Lnn …]` in the matrix
  prompt with a rule stating the constraint, and `lowerMatrix` then GUARANTEES
  it — per section it keeps one member and zeroes the rest, drawing the owner
  with the seeded "avoid the previous pick" rotation (the asset-variant
  pattern) so the part returns changed at the next section. Same doctrine as
  LOCK: the prompt asks, the lowering enforces; every silenced member lands in
  `plan.repairs`, which feeds the LLM retry prompt. The procedural path filters
  the roster the same way in `buildSectionLanes`.
- **Ordering inside `lowerMatrix`** is load-bearing: enforcement runs AFTER the
  empty-tile repair (which can force-enable both members) and BEFORE
  stem_refs/treatments (so no treatment lands on a silenced row).
- **Kill switch**: `ARRANGER_ALT_TRACKS=0` strips the fields in the brain CLI
  before ANY mode dispatches — one strip point, so byte-identical
  pre-0.12.0 output is provable for generate / lower-matrix / apply-ops /
  refresh alike.
- **Ableton export needs no change**: enforcement guarantees no two members
  share a bar, so alternating members simply materialize as clips on different
  tracks per section.

## Post-blueprint: Alt UNITS — multi-track alternatives (2026-08-21, brain-0.14.0)

Drum fills (sas-drum-plugin) introduced alternatives that are MORE than one
track: a fill borrowing two kit sounds is two `tracks` rows sharing one
`alt_group_order`. Members sharing an order form a **UNIT** that sounds
together as one alternative; rotation (app-side per-loop AND brain-side
per-section) steps between DISTINCT orders.

- **Wire format: unchanged.** `alt_group_id` / `alt_group_order` already ride
  each stem; duplicate orders were always representable and validate as-is in
  the gateway contract. No deploy coupling.
- **Brain (0.14.0)**: `pickOneAlternativePerGroup` (blocks.ts) and the
  lowerMatrix alt pass draw between unit REPRESENTATIVES (first ref/member of
  each distinct order) and keep/silence whole units. Unique-order groups make
  representatives === members, so the rng call sequence and output stay
  byte-identical for every pre-unit project (pinned by alt-tracks.test.ts).
- **Prompt**: same-unit companions are tagged `[plays WITH Lnn — same
  alternative]` and a give-them-identical-rows rule line appears ONLY when
  some group actually contains a multi-row unit; unique-order prompts keep
  their exact prior bytes.
- **Deploy order**: brain BEFORE the app release that ships multi-track fill
  units. Degradation while brain lags: each fill track is treated as its own
  alternative, so arrangements keep ONE track of a multi-track fill per
  section (a thinner fill — never two fills stacked). Local playback is
  unaffected (unit rotation is app-side).
- Kill switch unchanged: `ARRANGER_ALT_TRACKS=0` strips the fields.

## Post-blueprint: Fill + voice awareness (2026-08-22, brain-0.15.0)

Two semantic upgrades so the brain arranges what the panels actually make:

**Fills (`layer_kind: "fill"`, additive stem field).** Drum-fill member
tracks (sas-drum-plugin `track:<dbId>:fill` scene data) are tagged at push
time — `loadFillTags` in the desktop push service (removed in S-591C, #268:
the desktop no longer pushes), the exact `asset_kind` pattern
(defensive plugin_data read; untagged manifests byte-identical; permissive
gateway accepts the field with an additive value check). The brain stops
misreading them as groove foundation: excluded from energy/density/hasKick,
exempt from section-role exclusions, never thin-dropped, never a seam-roll
carving source or stutter-roll target, and placed BOUNDARY-LEANING — the
lane enters on the section's final loop repeat (one fill into the change),
every repeat in drops/choruses/swells (the live-app behavior). Prompt rows
carry `[FILL — audio only in the loop's final bars]` plus a gated rule
line; `layer_kind` rides contract `stem_refs` so remix rerolls keep the
semantics.

**Voice (`role: "vocals"`, no wire change).** Text2Voice lanes already push
`role: vocals`; the brain now treats them as the sung topline: prompt tag
`[VOICE — the sung topline]` + gated featuring rule, excluded from intros,
thin-drop removes them only as a last resort, and entries snap to loop-pass
(phrase) boundaries. Note: fresh Text2Voice lanes are born MUTED and muted
layers stay home — an un-unmuted choir ships no vocal stems.

Byte discipline as always: fill-free and vocal-free projects produce
byte-identical prompts and contracts (pinned in fills-and-voice.test.ts).
Deploy note: the vendored `sas-gateway/vendor/generator.mjs` was still
brain-0.13.0 when this landed — the next `npm run bundle` + gateway deploy
ships 0.14.0 (alt units) and 0.15.0 (this) together.

## Post-blueprint: Bar loops — chop & hold (2026-09-13, brain-0.19.0; built across the whole cycle, not yet deployed)

Steve's ear: looping one or two bars from a downbeat often sounds better
than playing a scene straight through. Until now nothing could express it —
every lane and every treatment reads its stem IN-PHASE (timeline bar N plays
source bar N mod the loop), so "bar 1, bar 1, bar 1, bar 1" had no contract
shape. The original contract grammar above planned a `source_bar` chop for
exactly this; arrangement/0 shipped without it.

**Contract (additive, no version bump).** A new carving treatment on section
blocks:

```json
{"stem_ref": "s_ab12", "bar": 9, "type": "loop",
 "params": {"bars": 4, "window_bars": 1, "src_bar": 1}}
```

- `bar` + `params.bars` — the block-local range the loop REPLACES (`bars`
  defaults to `window_bars`), clamped to the block; a loop that starts outside
  the block is ignored.
- `params.window_bars` — the source window length (default 1), clamped to the
  stem's loop.
- `params.src_bar` — 1-based bar inside the stem's loop where the window
  starts (default: the in-phase bar at `bar`, i.e. "freeze where you are"),
  clamped so the window never runs past the stem's end.
- Every repeat starts on a downbeat of the range; a range that is not a
  multiple of the window ends with a partial repeat (the window's head). When
  the range ends, the lane's plain audio resumes IN-PHASE at the right
  timeline bar (the existing carve/span machinery).

**Render** (`sas-gateway/app/worker/compiler.py`, `_loop_range` /
`_loop_window`): `loop` joins `_CARVING_TYPES`; lowering is one `trim-range`
per distinct repeat length plus one mix input per repeat at its downbeat.
**Hard cuts** — no render-only de-click envelope — so the render and Live play
identical samples.

**Ableton export** (the app's mix exporter, `loopRange` / `loopWindow` —
exact mirrors; removed with the legacy exporter in S-591C, #268, and not
available on Core): the lane's clip
splits around the looped bars
and each repeat is an unwarped one-shot whose markers select the source
window. Loops are NOT listed in `renderedOnly`: fills, stutters and sweeps
live only in the reference mix, but a bar loop is recreated exactly. Geometry
parity is pinned by one vector table shared verbatim by
`sas-gateway/tests/test_arranger_loop_treatment.py` and the app's
exporter test (deleted with the exporter in #268). The Live extension needs no change — it
already lays out one-shots with source markers.

**Brain (brain-0.19.0, `sas-arranger/packages/generator/src/loops.ts`).**
The block-level rules live in ONE module that the matrix lowering and duel
challengers both call (`enforceLoops`), so the compiler and exporter stay
theory-free (§9):

1. *Audible only* — a loop starts on a bar its layer plays and is clamped to
   that audible run; fill layers never loop; one loop per layer per bar.
2. *Harmonic hold* — while any harmonic layer loops, every harmonic layer
   playing across those bars replays the SAME source bar (a bass bar-1 loop
   under pads playing bars 1–4 would clash). The prompt asks; the lowering
   enforces (the alt-tracks doctrine): a harmonic loop that disagrees with an
   earlier hold is dropped with a repair note, and every other harmonic lane
   gets MIRROR pieces (`params.follows` = the stem_ref it follows), split at
   window boundaries so each piece is a plain loop. Mirrors live on blocks
   only — `plan.matrix` records what was authored, and `patchMatrixSection`
   skips mirrors, so they are regenerated on every lowering. "Harmonic" = the
   stem's `family` tag, else a pitched role (bass, keys, pads, lead, vocals …).
   Drum/neutral lanes loop independently.
3. *Carving* — fills, stutters and sweeps inside a layer's looped (or
   mirrored) bars are dropped; the automatic seam rolls stand down on bars the
   fill layer loops. Loops are not seam announcements (the blend's own
   stutter roll still plays).
4. *Authoring* — the matrix prompt teaches loops (builds, intros, breakdowns,
   bars before an arrival; 2–6 per piece); a bare loop defaults to the
   section's last 4 bars, a 1-bar window, frozen in phase. Verbal edits:
   `set_treatment` with type `loop` replaces overlapping loops on that layer
   and — for a harmonic layer — on the section's other harmonic layers (the
   newest hold leads); `clear_treatment` hits a loop from any bar in its range.
   Edit/redesign prompts list existing loops with their geometry, and the
   TRANSITIONS block names loops that reach a section's final bar.
5. *Duels* — a `hold` vary chip (explicit only; auto scheduling never picks
   it): the same lanes with the closing 2 or 4 bars looped (everything / the
   harmony / the drums; a 1- or 2-bar window, frozen or from bar 1), or — when
   the incumbent already loops — played straight through. Lane-changing
   challengers re-apply the loop rules, and duel-apply keeps a winning hold
   through `plan.matrix`. Duel previews (`duel_render.truncate_tail`) split a
   loop straddling the preview window so every previewed bar replays the same
   source bar as the full render.
6. *Web* — the grid paints a violet band per loop with a tick on each
   repeat's downbeat (mirrors fainter), from the contract package's shared
   geometry (`packages/contract/src/loops.ts`).

**Still open (ear-led):** *which bar* is structural in v1 (the in-phase bar or
bar 1) — the bundle carries every scene's `chords`, but the brain does not read
them yet (tonic bar to settle, pre-resolution bar for tension). *The wrap
click*: a mid-stem window jumps back at an arbitrary point, so sustained
material can snap at each repeat; parity rules out a render-only fade.
*Halving builds* (1 bar → 2 beats → 1 beat) need a beat-level window.

**The whole cycle is pinned by one golden fixture**
(`sas-arranger/packages/contract/fixtures/loop-cycle`, see its README): a
push-shaped manifest + an LLM-shaped matrix (including rule violations) →
`contract.json` (generator test; the gateway also runs the VENDORED
`generator.mjs` on the same inputs and requires byte equality) → the render
compiler vs `clips.json` (sas-app exporter test) bar for bar, and — with a
staged `sas-audio-tool` — sample for sample (≤ 2 LSB, outside reference-only
bars and render-side fade envelopes) → the Live importer
(`sas-ableton-extension`), where every loop repeat is an unwarped one-shot over
exactly its source bars. Stems are assumed to be exactly one loop long, as the
push bundles them. Loop geometry is mirrored four times (contract package,
compiler, exporter, web via the contract package) and pinned by the shared
LOOP_VECTORS table. (S-591C, #268: the app's push and mix exporter, and their
tests, are removed; the desktop exporter leg is unavailable on Core.)

**Deploy order:** gateway (compiler + duel previews + the `hold` vary pattern)
together with or BEFORE the brain bundle that emits `loop`; the desktop app
release (exporter) any time after. An older compiler ignores the unknown type
(whitelist) and the lane plays straight through; an older desktop exporter
lists the loop as reference-only. Neither fails a draft. Contracts without
loops compile to byte-identical plans.

