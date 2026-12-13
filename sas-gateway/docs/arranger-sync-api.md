# Arranger sync API — the Local Arranger's cloud replica (S-064)

The desktop is the truth for its arrangements (`sas-app/docs/local-arranger-plan.md` §5, D11/D14). The
gateway holds a **synced replica**: a lineage of immutable drafts, moved only by compare-and-swap op batches.
The phone/web companion (S-066) reads it and pushes light edits as ops; the desktop's sync service (S-065)
pushes and pulls in the background. This file is the contract for both.

Everything is under `/v1/arranger`, authenticated with the Clerk JWT like the rest of the arranger API; every
lookup is scoped to the caller's projects (another user's ids answer **404**). The one exception is the public
share route (`GET /share/{token}`, [Share links](#share-links-s-075)), the arranger's only unauthenticated
route.

**Changes in S-075 (additive):**
- `GET /contract` now requires the Clerk JWT, as every other arranger route does.
- A `catalog` field on desktop draft views and on `GET /drafts/{id}/doc`.
- The share links section.

## Concepts

| Term | Meaning |
|---|---|
| **Desktop lineage** | An `arrangements` row with `origin: "desktop"` and `doc_id` = the desktop `ArrangementDoc.id`. One per doc per project. |
| **Draft** | One immutable checkpoint. A desktop draft carries `doc` (the ArrangementDoc), `doc_hash`, `ops` (the applied batch that produced it from its parent; `null` on the root), `contract_version`, and `contract` (the literal lowering, renderable). |
| **Head** | `head_draft_id` of the lineage. Only a successful `POST …/ops` moves it. |
| **Proposal** | A cloud-AI result (remix, duel apply, refresh, generate) on a desktop lineage: a branch off the head (`is_proposal: true`, `proposal_source`) that **never** moves it. Adopting one is a desktop-side action. |
| **contract_version** | The contract package's exported `CONTRACT_VERSION` (currently `"0.14.0"`) that the gateway's engine runs. It changes only when ops, lowering or geometry semantics change. 0.9.0 (S-270) added `doc.sceneGains` and the `set_scene_gain` op: per-scene level offsets ("Normalize kick levels"), folded into each lane's `gain_db` at lowering, so the render compiler needs nothing new. The gateway's op guard bounds `gainDb` to ±96 dB, `source` to 1–32 characters and requires `match` to be an object; the engine clamps to ±24 dB and carries unknown keys. 0.10.0 (S-284 / S-285) added `doc.layout` — the Arrange view's row order — and the `set_scene_order` / `set_track_order` ops: view state only, never lowered, so a reorder never changes a render. The guard requires each order to be null or a list of at most 1024 distinct safe ids, and `set_track_order` to name its `sceneId`. 0.11.0 (S-319) added take rotation per section: the catalog's tracks carry `altGroupId` / `altOrder` (from the manifest's `alt_group_id` / `alt_group_order`: tracks sharing a group are alternatives of one part, tracks sharing an order are one unit), an instance's `altPicks` ({groupId: unit}) and the `set_instance_alt_pick` op pin which unit plays there; lowering rests the other units, so exactly one take sounds per instance. The guard requires `groupId`, an `order` that is a whole number 0–1023 or null, and at most 64 `altPicks`. 0.11.1 (S-370) changed only the desktop's exact-edge (J15) frames after a phase jump: ops, lowering and the cloud compiler convention are unchanged, so the gateway needs nothing new beyond the pin. 0.12.0 (S-373) edits audio regions at beat resolution: a lane's `subBar` (`play` per beat in the bars that change inside them, clip starts and phase changes off the downbeat) and the `set_layer_sub_bar` op; lowering keeps each lane's covering whole bars and adds `enter_inset_beats` / `exit_inset_beats`, which the cloud render compiler plays (see **Limits**). A lowering without insets, every one before 0.12.0, compiles byte-identically. 0.13.0 (S-381, D-174/D-175) gives each clip its own fades and gain: a lane's `clips` and the `set_clip_fade` / `set_clip_gain` ops. Lowering puts them on the lane fields the render compiler already plays (`fade_in_beats` / `fade_out_beats` and their curves, `gain_db`; a clip edge with a fade or a gain change cuts the run there), so the gateway needs the pin and the op guard, nothing new in the compiler (see **Limits**). 0.14.0 (S-385, D-179/D-180) adds the song's pickup bars: `doc.pickupBars` and the `set_pickup_bars` op, bars before song bar 1 that lead in to the first section. Lowering gives them a block of their own (`block_id` `"pickup"`), first in the contract, built from lane fields the compiler already plays, so again only the pin and the guard change (see **Limits**). It is **not** the wire contract's `"arrangement/0"`. Clients send the `CONTRACT_VERSION` they run; any mismatch is `409 update_required` and nothing is applied. |
| **Catalog** | What the gateway knows of the composition: built from a sealed bundle's manifest (scenes → `{id, name, loopBars, meter}`, stems → tracks `{id: track_id, homeSceneId, role, name, stemRef: track_id}`). |

Cloud lineages (`origin: "cloud"`) are unchanged: every cloud flow works as before, and their head is simply
their newest draft.

## Endpoints

### `GET /contract` → 200

```json
{"contract_version": "0.14.0", "schema": "sas-arrangement/1"}
```
Authenticated (since S-075). Use it to check compatibility before syncing.

### Attribution headers (S-199, B4)

Every sync call may send `X-SAS-Client: desktop | web` and `X-SAS-Device: <label>`.
- The label is ≤ 32 characters: letters (any script), digits, spaces and `. ' ’ ( ) + - _`.
- The draft a call creates (first sync, relink, ops child, snapshot) stores them as `client_kind` / `device_label`, and
  draft views return them.
- An invalid value is **ignored**, never refused. Attribution is metadata and must not wedge a sync.
- `origin` keeps its meaning, the lineage kind.

### `GET /arrangements/{arrangement_id}/versions[?tz=<IANA>&limit=50]` → 200

The lineage's history for a versions panel, newest first:

```json
{"arrangement_id": "…", "head_draft_id": "…", "tz": "America/Los_Angeles", "versions": [
  {"draft_id": "…", "first_draft_id": "…", "count": 3, "client_kind": "desktop", "device_label": "Mac",
   "started_at": "2026-10-03T21:00:00", "ended_at": "2026-10-03T21:02:00", "label": "Mac · 14:02"}]}
```

- The drafts (proposals excluded) are coalesced into one version while the same device keeps editing with gaps of at
  most `ARRANGER_VERSIONS_QUIET_SECONDS` (600).
- A version is the state after that burst. `draft_id` is the one to restore: adopt its doc via `GET /drafts/{id}/doc`.
- Labels use `tz`, or UTC when it is absent or unknown. An unattributed draft says "Unknown device".
- **409** `not_desktop_arrangement`; **404** for another user's arrangement.

### `POST /arrangements/{arrangement_id}/snapshot` → 201 (a device snapshot)

`{"doc", "contract_version", "bundle_id"?}`. A device whose local doc can't merge (diverged, too far, or a different doc)
posts it as a **proposal**, then adopts the head.
- The proposal has `proposal_source: "device-snapshot"` and is parented on the current head. The head never moves.
- It shows in the head poll's `proposals` (with `client_kind` / `device_label`) and imports via `GET /drafts/{id}/doc`.
- It is validated like a first sync: `update_required`, `invalid_doc`, `stems_missing`.
- At most `ARRANGER_MAX_DEVICE_SNAPSHOTS` (50) per arrangement; beyond that, **429** `too_many_snapshots`.

### `GET /usage` → 200 (the storage caps, for the desktop's push guard)

```json
{"storage_used_bytes": 123456, "storage_reserved_bytes": 0, "storage_limit_bytes": 2147483648,
 "max_bundle_bytes": 536870912, "tier": "free"}
```

These are the numbers the quota code enforces, so the desktop can refuse a push before the gateway would.
- `storage_limit_bytes` is `null` for a super-admin, whose storage reservation is bypassed.
- `max_bundle_bytes`, the per-push cap that answers `413 arranger_bundle_too_large`, applies to **everyone** and is
  never null.
- Stem sidecar bytes are not counted: they are a derived cache.
- The call is read-only.

### `POST /projects/{project_id}/arrangements` → 201 (first sync)

```json
{"doc": {ArrangementDoc}, "contract_version": "0.14.0", "bundle_id": "<uuid, optional>", "relink": false}
```
Creates the lineage and its root draft, lowered over `bundle_id` (a sealed bundle of this project), or the
latest sealed bundle when it is omitted.

```json
{"draft_id": "…", "head_draft_id": "…", "arrangement_id": "…", "doc_id": "arr-1", "parent_draft_id": null,
 "bundle_id": "…", "doc_hash": "…", "contract_version": "0.14.0", "preview_status": "pending", "relinked": false}
```

**`relink: true` (D-051, one arrangement per project).** When the project already has a desktop lineage, that
lineage adopts this doc instead of a second lineage being created:

- A new root draft (no parent, no ops) becomes its head, and its `doc_id` and title follow the doc. If pre-D-051
  data left several desktop lineages, the newest is the one relinked.
- The `arrangement_id`, the older drafts and any share link carry on. A share link then plays the new head.
- A push on the displaced head gets `409 stale_head` with `diverged: true` and no `ops_since`: there are no ops to
  replay across the swap. The desktop pauses that link.
- Relinks are serialized under the same row lock as ops, so a lineage's `doc_id` always names its head's doc.
- **`expected_head` (S-203, optional):** the draft id of the head the client adopted. Under that same lock, if the
  lineage's head is now something else (say a phone edit landed after the adopt), the relink answers
  **`409 stale_head`** in the ops endpoint's shape (`head_draft_id`, `ops_since`, `batches`, `diverged`) and changes nothing.
  The client re-adopts and retries. An `expected_head` that isn't a draft of this lineage gives `diverged: true` with
  `ops_since: null`. Without the field, the relink takes the head unconditionally, as before.
- The response adds `"relinked": true`, `previous_doc_id` and `previous_head_draft_id`.
- With no desktop lineage yet it is an ordinary first sync (`relinked: false`). Cloud lineages are never
  touched. Without the flag nothing changes: a second doc id gets its own lineage.

| Status | `detail.error` | When |
|---|---|---|
| 409 | `update_required` | `contract_version` ≠ the server's (`server_contract_version`, `client_contract_version`). |
| 409 | `arrangement_exists` | This `doc.id` already has a lineage: `arrangement_id`, `head_draft_id`, `doc_hash`. Push ops instead. |
| 409 | `no_sealed_bundle` | Nothing pushed yet. |
| 404 | `bundle_not_found` | `bundle_id` isn't a sealed bundle of this project. |
| 422 | `invalid_doc` | The edge guard or the engine's `validateDoc` refused it (`problems`). |
| 422 | `stems_missing` | The doc makes a track audible that has no stem in the bundle (`track_ids`). Push first. |

### `POST /drafts/{draft_id}/ops` → 200 (compare-and-swap)

```json
{"ops": [Op, …], "contract_version": "0.14.0", "bundle_id": "<uuid, optional>"}
```
`draft_id` must be the lineage's current head. The gateway applies `ops` with the contract package's
`applyOps(doc, ops, {catalog})`, lowers the result, and stores **one** child draft, the new head. The stored
batch is the engine's `applied` (normalized) list. Dropped ops come back with a reason and are not stored.

`bundle_id` names a newer sealed bundle: new tracks, or re-rendered stems. The child is lowered over it. With
`bundle_id` the batch may be empty (a stems-only update).

```json
{"changed": true, "draft_id": "<child>", "head_draft_id": "<child>", "parent_draft_id": "<draft_id>",
 "arrangement_id": "…", "bundle_id": "…", "doc_hash": "…", "contract_version": "0.14.0",
 "preview_status": "pending", "applied": [Op, …], "dropped": [{"index": 0, "op": {…}, "reason": "unknown_instance"}]}
```
A batch where nothing applies (on the same bundle) creates nothing: `changed: false`, and the head stays put.

| Status | `detail.error` | When / what to do |
|---|---|---|
| 409 | `stale_head` | `draft_id` isn't the head. `head_draft_id`, `ops_since` (the ops from `draft_id` to the head, oldest first), `diverged` (the draft isn't an ancestor of the head), `too_far` (more than 200 drafts behind), and `batches` (S-204: the same ops grouped per draft in `GET …/ops-since`'s shape, each with its `client_kind` / `device_label`, so a client can say "from your iPhone"; `null` whenever `ops_since` is). **Rebase:** apply `ops_since` locally, replay your pending ops on top, and retry against `head_draft_id`. When `diverged` or `too_far` is true, re-read the head doc (`GET /drafts/{head}/doc`) instead. |
| 409 | `update_required` | As above. Pause sync and show "update required". |
| 409 | `no_doc` | A cloud draft. Import it with `GET …/doc` first. |
| 422 | `invalid_ops` | The edge guard refused the batch (`problems`). See **Limits**. |
| 422 | `stems_missing` | An op plays or writes a track with no stem in the bundle (`track_ids`). Push the stems, then retry with that `bundle_id`. Clearing or silencing an unknown track is allowed. |
| 422 | `unknown_scene` | `insert_instance.newVariant.sceneId` isn't in the bundle (`scene_ids`). |
| 503 | `contract_engine_unavailable` | The engine can't run right now. Retry with backoff; nothing was applied. |
| 502 | `contract_engine_failed` / `engine_output_invalid` | The engine refused, or produced output that failed the sanity check. Nothing was stored. |

`create_arrangement` and `delete_arrangement` are refused here (`invalid_ops`). `rename_arrangement` also renames
the lineage.

### `GET /drafts/{draft_id}/ops-since/{ancestor_id}` → 200

```json
{"draft_id": "…", "ancestor_id": "…", "ops": [Op, …],
 "batches": [{"draft_id": "…", "parent_draft_id": "…", "created_at": "…",
              "client_kind": "web", "device_label": "iPhone", "ops": [Op, …]}, …]}
```
The applied batches after `ancestor_id` (exclusive), up to and including `draft_id`, oldest first. Each batch names
the client and device that made it (S-199; `null` when unattributed), so a toast can say "2 changes from iPhone".
**400** `not_ancestor` / `too_far`.

### `GET /projects/{project_id}/head` → 200 / 304

The cheap poll. It returns an `ETag`; send it back as `If-None-Match`, and an unchanged project answers
**304** with no body.

```json
{"project_id": "…", "contract_version": "0.14.0", "arrangements": [
  {"arrangement_id": "…", "origin": "desktop", "doc_id": "arr-1", "title": "Album mix",
   "head_draft_id": "…", "doc_hash": "…", "contract_version": "0.14.0", "status": "ready",
   "preview_status": "ready", "master_source": "desktop", "head_created_at": "…",
   "proposals": [{"draft_id": "…", "parent_draft_id": "…", "proposal_source": "remix",
                  "status": "queued", "created_at": "…"}]},
  {"arrangement_id": "…", "origin": "cloud", "doc_id": null, "head_draft_id": "…", "doc_hash": null, …}
]}
```
`proposals` (desktop lineages only) lists the 20 newest. `contract_version` is `null` while the engine is
unavailable; the poll itself never fails because of the engine.

### `GET /drafts/{draft_id}/doc[?arrangement_id=…]` → 200

- A desktop draft: `{"source": "stored", "doc", "doc_hash", "contract_version", "draft_id", "catalog",
  "availability"}`.
- A cloud draft (J11, import a cloud mix as a new local arrangement): `{"source": "converted", "doc", "notes",
  "draft_id"}`. The doc comes from the package's `contractToDoc` (its `plan.matrix`) and is **never stored**.
  First-sync it yourself if you keep it. `arrangement_id` names the new doc (default: the draft id).
  **409** `not_convertible` when the mix has no matrix. It also carries `catalog` and `availability`.
- `catalog` (S-075) is the `SceneCatalog` of the draft's own bundle. It holds `scenes` `{id, name, loopBars,
  meter}` in scene-list order and `tracks` `{id, homeSceneId, role, name, stemRef}`. A mix-assets stem's track also
  carries `assetKind` (`"hit"` | `"riser"` | `"shot"`, from the manifest's `asset_kind`; S-079). A track the desktop
  composer silences carries `composerSilenced` (`"muted"` | `"solo"` | `"bus"`; S-198, see below). It is exactly what the
  gateway lowers with, so pass it as `applyOps(doc, ops, {catalog})`, and draw silent lanes and unplaced scenes
  from it.
- `availability` (S-197) says what a push on this draft will accept. A push without a `bundle_id` is validated
  against the draft's own bundle:

  ```json
  {"bundle_id": "…", "scene_ids": ["…"], "track_ids_with_stems": ["…"], "sealed_at": "2026-10-03T11:55:38"}
  ```

  - `scene_ids` pass `422 unknown_scene`, and `track_ids_with_stems` pass `422 stems_missing`. Anything else is
    refused until the desktop pushes a bundle that has it.
  - Both lists are derived from `catalog`, the same catalog those checks read.
  - `availability` is `null` only if the draft's bundle row is gone. `Draft.bundle_id` is required, so in practice
    every draft has one, including a cloud draft (it reports the bundle it was generated from).

### `POST /drafts/{draft_id}/stem-urls`: S-198 additions

The existing presign of a draft's stem blobs (the desktop's "Export Mix to Ableton" reads `urls`, the WAVs) is
unchanged. With `ARRANGER_STEM_SIDECARS=true` the answer **adds** compressed web copies for the Web Audio engine:

```json
{"urls": {"<sha>": "…wav…"}, "expires_in_seconds": 3600,
 "sidecars": {"format": "opus", "urls": {"<sha>": "…<sha>.webm…"}, "frames": {"<sha>": 1440000},
              "sample_rates": {"<sha>": 48000}, "pending": ["<sha>"]}}
```

- **Formats** (`ARRANGER_STEM_SIDECAR_FORMAT`):
  - `opus` (the default): Opus 128k VBR in **WebM**, about 1 MB per layer-minute. WebM is the container with exact
    pre-skip and end-trim handling in Chrome, Android Chrome and Safari (iOS 17.4+). It needs a 48 kHz source.
  - `flac`: 24-bit lossless, about 7 MB per layer-minute.
  - WAV is about 17 MB per layer-minute (measured on 114 real stems).
- **Playback:** play `sidecars.urls[sha] ?? urls[sha]`.
  - Create the `AudioContext` at `sample_rates[sha]`.
  - After `decodeAudioData`, check `buffer.length === frames[sha]`. On a mismatch, use the WAV (`urls[sha]`).
  - Never trust the container's duration.
- `pending` copies are still being made. A bundle sealed before sidecars is queued on first use, so it heals.
- The worker makes them at seal, at lower priority than renders, and verifies each before upload:
  - FLAC must decode bit-exactly to the WAV;
  - Opus must decode to exactly the WAV's frame count at 48 kHz.
- A copy that keeps failing stays `failed`, and the web keeps the WAV.
- A copy that isn't worth making, or can't be exact, is `skipped` at once: no retries, and the web keeps the WAV.
  This covers a source shorter than 20 ms, an Opus copy of a non-48 kHz WAV, and a copy no smaller than its WAV.
  Opus can't round-trip ≤ 647 frames exactly, and a tiny FLAC carries ~8 KB of fixed overhead. Like `failed`
  copies, `skipped` ones appear in neither `sidecars.urls` nor `sidecars.pending`.
- Sidecar bytes don't count toward the user's storage quota: they are a derived cache, deleted with the project.

### The desktop master

1. `POST /drafts/{draft_id}/master` `{"size_bytes": N, "format": "wav"|"flac"|"m4a"}` →
   `{"upload_url", "key", "content_type", "expires_in_seconds", …}`. PUT the file to `upload_url`.
2. `POST /drafts/{draft_id}/master/finalize` →
   `{"sha256": hex64, "size_bytes", "format", "lufs_i" (−70…0), "true_peak" (−70…12 dBTP),
     "lra" (0…60), "duration_seconds"?}`.
   The gateway checks the object is there and matches `size_bytes`, charges the storage quota (a re-upload is
   charged only the difference), and records `master_source: "desktop"` plus a `master_report`.

Errors:
- **409** `not_desktop_draft` (a cloud draft);
- **409** `master_not_uploaded` / `master_size_mismatch`;
- **413** `master_too_large` (per-object cap 2 GiB);
- **429** `arranger_storage_limit_exceeded`. The uploaded object is removed. If the re-upload overwrote this
  draft's previous master, that master is gone too and the draft falls back to the preview.

A desktop master makes the server preview unnecessary: a pending or queued preview is skipped.

### `GET /drafts/{draft_id}`: additions for desktop drafts

The draft view is unchanged for cloud drafts; a cloud proposal adds `is_proposal` and `proposal_source`. A
desktop draft is always `status: "ready"` and adds:
- `origin`, `parent_draft_id`, `doc_hash`, `contract_version`, `preview_status`;
- `master_source` (`"desktop"`, `"server"` once a preview has rendered, or `null`), `master_report`, `contract`;
- `catalog` (S-075): as in `GET /drafts/{id}/doc`;
- **`playback`**, which says what `audio_url` plays:
  - `"desktop_master"`: the desktop's own mix, preferred whenever uploaded. It adds `download_<format>_url`.
  - `"server_preview"`: the throttled server render (the artist's stem gains and pan, no bus FX). It adds `peaks_url` and
    `download_m4a_url`.
  - `null`: nothing yet.

## Share links (S-075)

A share link is **opt-in**, with **one live link per desktop arrangement**. Cloud arrangements answer **409**
`not_desktop_arrangement`. The link always plays the lineage's **head** at request time.

**Owner routes** (Clerk JWT; another user's arrangement answers **404**):

| Route | Answer |
|---|---|
| `GET /arrangements/{arrangement_id}/share` | `{"share": {"token", "created_at"}}`, or `{"share": null}`. The owner can always copy the link again. |
| `POST /arrangements/{arrangement_id}/share[?rotate=true]` | **201** `{"share": {"token", "created_at"}}`. Idempotent: it returns the live link if there is one. `rotate=true` revokes it and issues a new token; the old one 404s at once. **503** `share_links_unconfigured` when the server has no share key. |
| `DELETE /arrangements/{arrangement_id}/share` | **204**. Revokes the link, which 404s at once. Idempotent. |

`token` is `null` in the rare case the server's share key was replaced without keeping the old one. The link
still plays; rotate to see a token again.

**`GET /share/{token}`: the public route (no authentication).**

```json
{"title": "Album mix", "project_title": "Night Drive", "playback": "desktop_master",
 "audio_url": "<presigned, 15 min>", "duration_seconds": 212.4,
 "master_report": {"lufs_i": -14.1, "true_peak": -1.0}, "updated_at": "2026-09-29T11:02:03"}
```
- `title`, `project_title`, `playback` and `updated_at` are always present. `updated_at` is the head's
  `created_at`.
- `playback` is `"desktop_master"` (the real mix), `"server_preview"` (stem gains and pan, no bus FX), or `null`
  (nothing playable yet).
- `audio_url` and `duration_seconds` are present when something plays.
- `peaks_url` comes with the preview only; `master_report` (`lufs_i`, `true_peak`) with a desktop master only.
- Nothing else is returned: no ids, no contract, no other drafts, no listing. The presigned URL necessarily
  contains its storage key (opaque storage UUIDs that grant nothing without the owner's credentials).
- The response carries `Cache-Control: no-store`.
- Unknown, malformed or revoked tokens answer **404** `{"detail": {"error": "share_not_found"}}`, the
  gateway's usual error envelope.
- **429** when rate-limited: `ARRANGER_SHARE_RATE_LIMIT`, default 30/minute per client IP (`Fly-Client-IP`),
  one budget across all tokens. slowapi's body is `{"error": "Rate limit exceeded: …"}`. The limiter is
  in-memory, so the effective limit is per app process.

**Security:**
- Tokens are 256-bit, from `secrets.token_urlsafe(32)` (43 characters).
- The database holds only the token's SHA-256 (the unique lookup index; a DB read can't enumerate or replay
  links) and a Fernet ciphertext under `ARRANGER_SHARE_KEY`. That key is a Fly secret; comma-separated keys
  rotate, with the first encrypting and all decrypting.
- Links cascade away with their arrangement, project or user.

## Server previews (throttled)

A desktop draft is born `ready` with `preview_status: "pending"`. The worker renders a preview only for a
lineage's **head** once it has been quiet for `ARRANGER_PREVIEW_QUIET_SECONDS` (120 s):
- superseded checkpoints are `skipped`;
- so is a head that already has a desktop master;
- so is a preview that the user's daily render quota can't cover.

Progress runs `pending → queued → rendering → ready | failed`. A failed preview never fails the draft. The
preview is rendered at priority 200, behind interactive cloud drafts, and it never replaces a desktop master.

**On demand (S-198, `ARRANGER_PREVIEW_MODE=on_demand`; the default `quiet` is the behaviour above).** The worker
only skips superseded and desktop-mastered heads, and a preview renders when it is asked for:
- `POST /drafts/{draft_id}/preview` (owner; the head of a desktop lineage). It works in either mode.
  - **202** `{"draft_id", "preview_status": "queued", "playback": null}` when queued.
  - **200** when nothing needs queuing: already queued, rendering or ready, or `playback: "desktop_master"`.
  - **409** `not_head` (with `head_draft_id`), `not_desktop_draft` or `previews_disabled`.
  - **429** when the daily render quota is spent; the owner may ask again later.
  - A `skipped` or `failed` preview may be asked for again. The request is idempotent.
- **Opening the head's share link** asks for its preview when there is no desktop master and no preview yet, and the
  public answer adds `preview_status` (`"queued"`, `"rendering"`, …) so the page can poll.
  - It acts only on a head that was never attempted, so it causes **at most one render per head draft**. A new head
    only comes from the owner's own edits, and the route's per-IP rate limit also applies.
  - It spends the owner's render quota. If the quota is spent, the preview is `skipped`, and an anonymous viewer never
    retries it.

## Limits (untrusted input: `app/services/arranger/sync_validation.py`)

The guard is never stricter than the contract package's own caps (`apply.ts`), since refusing what the desktop's
engine accepted would wedge its sync. On top of those, the gateway adds its own byte, count and depth limits.

- ≤ 500 ops per batch and ≤ 256 KiB of ops JSON. A document is ≤ 1 MiB.
- Nesting ≤ 10 levels. Strings ≤ 4096 characters; names and labels ≤ 512.
- Ids (doc, instance, variant, track, scene, treatment; layer keys) are 1–128 characters of `[A-Za-z0-9_.:-]`, never
  containing `..` (S-172). They name the render worker's files, so this is deliberately stricter than the engine,
  which takes any string ≤ 256. Every id the desktop and the arranger mint fits: UUIDs, `t_…`, `sc_…`,
  `<id>:i<n>`. An `orderKey` is not an id: 1–256 printable ASCII.
- The bundle manifest's `scene_id` / `track_id` follow the same rule (`422 invalid_manifest` otherwise).
- Numbers must be finite (`NaN` and `Infinity` are refused).
- `lengthBars` is an integer in 1…4096; masks are 1–4096 characters of `0`/`1`.
- Fades are 0…65536 quarter notes, and so are phase offsets: a lane's `phaseOffsetBeats` and
  `set_layer_phase.offsetBeats` (contract 0.4.0). The engine takes them modulo the loop and lowers them into
  `source_offset_beats`.
- `gainDb` is within ±96, and the engine clamps it to ±24.
- **Phase segments (contract 0.5.0):** `set_layer_phase.segments` and a lane's `phaseSegments` are a list or `null`
  of ≤ 4096 `{fromBar, offsetBeats}` entries.
  - `fromBar` is an integer in 1…4096, at most once per list. Order is free; the engine sorts.
  - `offsetBeats` is 0…65536.
- **Wave edits (contract 0.6.0, S-103):**
  - `set_layer_gain_envelope.points` (and a lane's `gainPoints`): a list or `null` of ≤ 256 `{beat, db}`.
    - `beat` is ≥ 0, strictly increasing.
    - `db` is in ±24.
    - `null` or `[]` clears the envelope, which is inert for stems-before-ops.
  - `set_layer_fade.fadeInCurve` / `fadeOutCurve` (and a lane's): one of `equalPower`, `linear`, `exponential`,
    `sCurve`, or `null`.
  - The cloud preview renders both. The lowered lane's `fade_in_curve` / `fade_out_curve` shape the fades
    (17 breakpoints each).
  - With `gain_points`, every read of a lane run plays fade × 10^(dB/20):
    - dB is linear between points, with the first and last held beyond them;
    - it applies on top of `gain_db`;
    - a J14 tail rings on at the run's end level.
- **Clip splits (contract 0.7.0, S-119, D-054):** `set_layer_splits.splits` (and a lane's `splits`) is a list or `null` of
  ≤ 4096 whole variant-local bars, each in 1…4096. Bar 1 means "don't chain this clip from the previous instance".
  - A bar at most once. Order is free: the engine sorts.
  - A non-empty list names its track for stems-before-ops; `null` or `[]` clears it, which is inert.
  - Splits have no audio effect: lowering ignores them. They ride the stored doc.
- **Beat-resolution regions (contract 0.12.0, S-373, D-162/D-163):** `set_layer_sub_bar {variantId, trackId, subBar}`
  and a lane's `subBar` (in `put_layer.lane`, `put_variant` / `insert_instance.newVariant` layers and doc variants)
  are an object or `null`; `null` or `{}` clears it. Each part is optional (or `null`); unknown keys inside pass.
  - `play`: an object keyed by whole bars (`1`…`4096`, no leading zero), each value 2–64 characters of `0`/`1`, one
    per beat, containing both (all-`0` / all-`1` is the bar mask's job). `play` itself stays `"on"`, `"off"`,
    `{mask}` or `null`: the covering bar mask.
  - `splits`: ≤ 4096 `{bar, atBeats}` clip starts off the downbeat (no audio effect); `phaseSegments`: ≤ 4096
    `{fromBar, atBeats, offsetBeats}`. Bars are whole, 1…4096; `atBeats` is > 0 and ≤ 65536 quarter notes;
    `offsetBeats` is 0…65536. A point at most once per list; order is free (the engine sorts).
  - A `subBar` that keeps anything names its track for stems-before-ops; a clear is inert.
  - The engine drops entries past the variant's length or under bars that are off.
  - Lowering: a lane's `enter_bar` / `exit_bar` stay its covering whole bars and `source_offset_beats` the phase at
    `enter_bar`'s downbeat; `enter_inset_beats` / `exit_inset_beats` (each in (0, one bar)) say how far inside the
    first / last bar it starts / stops. The render compiler plays exactly that span (the planGeometry mirror);
    treatments keep their whole bars.
- **Per-clip fades and gain (contract 0.13.0, S-381, D-174/D-175):** a clip edge point is `{bar, atBeats}`: a whole
  variant-local bar, 1…4096, and `atBeats` quarter notes after its downbeat, 0…65536 (0 = the downbeat; bar
  lengthBars + 1 at 0 is the variant's end). Its entry holds the fade-out of the clip ending there and the fade-in and
  gain of the clip starting there; a field it doesn't set follows the lane.
  - `set_clip_fade {variantId, trackId, bar, atBeats, fadeInBeats?, fadeOutBeats?, fadeInCurve?, fadeOutCurve?}` needs
    at least one of the four fields. Lengths are `null` (clear) or 0…65536 (0 = an explicit "no fade"); curves are
    `null` or one of `equalPower`, `linear`, `exponential`, `sCurve`.
  - `set_clip_gain {variantId, trackId, bar, atBeats, gainDb}` requires `gainDb`: `null` (clear) or a number within
    ±96 dB (every op's bound; the engine clamps to ±24 dB).
  - A setting names its track for stems-before-ops; an all-`null` clear is inert. A point past the variant's end is
    the engine's to refuse.
  - A lane's `clips` (in `put_layer.lane`, `put_variant` / `insert_instance.newVariant` layers and doc variants) is
    `null` or a list of ≤ 1024 entries, one per point (order is free). A stored curve is any name of 1–32 characters
    (the engine keeps a newer peer's). Entries past the variant's end or setting nothing are the engine's to drop;
    unknown keys pass.
  - Lowering: no new lowered field. The literal `clip-fades` / `clip-gains` goldens pin the compiled plan.
- **Pickup bars (contract 0.14.0, S-385, D-179/D-180):** the song's, not a section's: `pickupBars` bars numbered 0,
  −1, −2 … before song bar 1, filled by whichever section is first on the timeline.
  - `set_pickup_bars {pickupBars}`: `null` or `0` clears; else a whole number 1…64. An absent `pickupBars` is a clear,
    as in the engine. It names no track (only layers already sounding at the first section's downbeat carry back
    into it), so stems-before-ops is unchanged.
  - A doc's `pickupBars` is absent, `null`, `0` or 1…64.
  - Lowering: the pickup is `lowered.pickup` (`{block, bars, beats, instanceId}`), outside `lowered.blocks`, and the
    contract's FIRST block (`block_id` `"pickup"`, `length_bars` = `bars`, ordinary section lanes). Markers, phase
    jumps and `totalBeats` count from its start; `totalBars` stays the last bar's number. The gateway checks the
    pickup block like every other before storing. The literal `pickup` golden pins the compiled plan; the compiler
    is unchanged.
  - Cloud AI flows on a desktop draft never remix or duel the pickup itself: a BAD verdict on it keeps it, duels
    refuse it (`400 not_a_section`) and it is never a section's neighbour. When the first section is rerolled or wins
    a duel, the brain (brain-0.23.0) refills the pickup from the new section; the flat (no-brain) remix keeps it
    verbatim. Feedback carry gives it its own identity, so a verdict never moves between it and the first section.
  - The pickup leads to no seam: `seam_NN` counts sections without it (as the web does), so seam ids and stored seam
    verdicts are the same with and without pickup bars.
- **Track mute / solo (contract 0.8.0, S-170, D-071):**
  - `set_track_mute {trackId, muted}` and `set_track_solo {trackId, soloed}` take a strict boolean (null, 0/1 and
    strings are refused). Only `true` names its track for stems-before-ops; unmute and unsolo are inert.
  - A doc's `trackStates` is an object keyed by track id; each entry is an object whose `muted` / `soloed` are
    booleans when present. Unknown keys inside an entry are carried, held to the usual size, depth and
    finite-number limits.
  - The engine lowers them to `contract.mix.stem_muted`: mute wins, and a solo silences every other row. The cloud
    render gives every input of those stems gain 0 (lanes and their tails, blends, treatments, assets); nothing else
    in the plan moves.
- **`insert_instance.extra` (0.5.0):** an object of ≤ 32 keys and ≤ 8 KiB. It restores a newer peer's instance
  fields on undo.
- **Forward compatibility (0.5.0):** unknown keys on docs, instances, variants and lanes pass. They are held to the
  same size, depth and finite-number limits, and every known key next to them is still validated.
- A document holds ≤ 512 instances and ≤ 1024 variants, with ≤ 256 layers per variant.
- The engine's lowering is re-checked before it is stored: finite, in-range lanes and
  `source_offset_beats ≥ 0`; an `enter_inset_beats` / `exit_inset_beats` is a number in (0, the block's quarter notes
  per bar).

## `doc_hash`

`doc_hash` is SHA-256 over the doc as canonical JSON: keys sorted, no whitespace (`,` and `:` separators),
UTF-8 left unescaped. The gateway hashes the doc as the engine returned it.
- Use `head_draft_id` as the sync token.
- Use `doc_hash` to confirm a local replay matches.
- JS and Python number formatting agree except for exponent notation (`1e-7` vs `1e-07`). If a comparison
  fails, re-read the head doc; never force it.

## Stems before ops, and the bundle

**Composer silence (S-198, D-072).** A seal's manifest may carry
`composer_silenced: {"<track_id>": "muted" | "solo" | "bus"}`. These are the layers the desktop composer silences:
muted in Compose, silent because another layer of the scene is soloed, or under a muted bus.
- The shape is validated strictly: an object of ≤ 1024 entries, safe ids and a known reason; otherwise
  `422 invalid_manifest`.
- An id that isn't a track of this manifest is **ignored**. The desktop drops DB-muted layers from the bundle, and a
  stemless track has nothing to silence.
- The catalog flags each listed track with `composerSilenced`, and the web plays it as externally muted.
- Every desktop lowering adds those stems to `contract.mix.stem_muted`, so a cloud preview sounds like the desktop.
- Without the field, the catalog and contract are unchanged.

Only tracks with a stem in a sealed bundle are in the catalog. When the desktop adds a track or re-renders a
sound:
1. it pushes a bundle (`POST /bundles`, then `finalize` with `{"sync": true}`);
2. then it sends ops, or an empty batch, with that `bundle_id`.

**Sync pushes don't auto-draft (S-092).** Seal a desktop sync push with a body:

```
POST /bundles/{bundle_id}/finalize {"sync": true}
```

- That seal never auto-creates a cloud draft.
- A project's FIRST sync seal happens before its desktop lineage exists (the first sync needs a sealed bundle), so
  without the flag every newly synced project would get an unasked-for cloud AI draft: a server render plus render
  quota.
- A finalize with no body, `{}` or `{"sync": false}` behaves as always: the default draft on a project's first seal,
  and a refresh on a later one.
- Once a project has a desktop lineage, no seal auto-drafts, flag or not.

**Uploads that trickle over sessions (D-089).** A bundle may upload over many sessions, even days, with a fresh
`POST /bundles` each session. The protocol stays the same; three rules make it safe:

- **Blobs persist independently of bundles.**
  - `POST /bundles` adopts any referenced blob already in storage under your own project's prefix, uploaded in an
    earlier session under any bundle. It is ledgered, counted as used, and listed in `skipped`, so it is never asked
    for again.
  - Adoption verifies **size**: Tigris exposes no SHA-256 on HEAD, and its ETag is an MD5. That is the same trust
    as finalize's check. A wrong-size object is asked for again.
- **Reservations are re-made at each begin.**
  - Your other `uploading` bundles that were begun more than the presign expiry ago (`expires_in_seconds`, 3600 s)
    give their storage reservation back. They stay resumable: a later `POST /bundles` of the same manifest
    re-reserves.
  - A resumed bundle's reservation shrinks to what is still missing. Edited sessions never stack reservations.
- **Finalize reserves its own shortfall.** A bundle whose reservation was given back reserves what it still needs
  before sealing, and answers `429 arranger_storage_limit_exceeded` (the bundle stays `uploading`) if that's over
  quota.

Presigned PUT URLs live `expires_in_seconds` (3600 s); the store checks expiry when a PUT starts. Start each PUT
within that window of its `POST /bundles`; otherwise, or on a 403, begin again. Begin is idempotent, and anything
already uploaded is adopted.

**J14 run-edge sidecars (the bundle/0 manifest, pinned 2026-09-29).** A layer-stem entry may carry two optional
objects in the contract's `StemSidecar` shape. When they are present, its `content_hash` is the CYCLIC render:

```json
{"content_hash": "<sha256 CYCLIC wav>", "track_id": "…", "name": "kick", "role": "kicks", …,
 "cold": {"content_hash": "<sha256 COLD wav>", "frames": 768000},
 "tail": {"content_hash": "<sha256 TAIL wav>", "frames": 211680}}
```
- Each sidecar blob is an ordinary `files` entry (kind `"stem"`).
- `frames` is an integer at `canonical_sample_rate`: cold ≤ 1 h, tail ≤ 10 s.
- bundle/0 stays version 0, and older bundles parse unchanged.
- Contracts copy the objects verbatim onto `StemRef.cold` / `.tail` (desktop drafts and the flat fallback; the TS
  brain must do the same).
- The compiler then plays each run's first pass COLD and rings the TAIL of a run that ends on a pass seam.

## Operating it

- **The engine:** `contract_cli/build.sh` bundles `contract_cli/cli.ts`, a thin shell over
  `sas-arranger/packages/contract`, into `vendor/contract.mjs`.
  - Like `vendor/generator.mjs`, it is a gitignored build artifact.
  - Rebuild after any change to the package and before a deploy (the Dockerfile copies `vendor/`).
  - `ARRANGER_CONTRACT_VERSION` pins the expected version: a stale bundle then answers 503 rather than apply
    ops differently from the desktop.
- **The migration:** `alembic/versions/012_arranger_desktop_sync.py`.
  - Existing rows become `origin: "cloud"`, and each arrangement's head is backfilled to its newest draft.
  - The CAS locks the lineage row with `SELECT … FOR UPDATE` on Postgres.
