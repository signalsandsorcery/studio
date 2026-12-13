# Deploy runbook: the Local Arranger sync (S-064 + S-075), prepared by S-074

This ships:
- the desktop-arrangement sync API (`docs/arranger-sync-api.md`) and migration **012**;
- opt-in public **share links** and migration **013** (S-075);
- the contract engine bundle (`vendor/contract.mjs`);
- the compiler changes: lane offsets, stem meters and J14 run edges.

It was written to make the deploy boring. Every step below was rehearsed locally except where it says **unverified**.

The deploy and the prod migration are **Steve's word** (D-003). Nothing here runs against prod on its own.

## 0. What changes for users

- **Cloud-only projects:** nothing visible.
  - Every existing flow is unchanged: generate, remix, edit, restyle, duels, refresh.
  - Cloud draft responses have the same shape.
  - The one new bookkeeping fact is an arrangement's `head_draft_id`, which equals "the newest draft", as before.
- **Projects the desktop arranges** (once S-065 ships):
  - The new endpoints come into use.
  - Pushing a bundle no longer auto-creates a cloud draft. The desktop's sync seals with
    `POST /bundles/{id}/finalize {"sync": true}` (S-092), so even a project's first sync seal, which comes before
    its lineage exists, costs no server render.
  - Cloud-AI results become *proposals*.
- **Share links:** nothing is public until an owner mints a link. `GET /v1/arranger/share/{token}` is the
  arranger's only unauthenticated route, and a test pins the allowlist. `GET /v1/arranger/contract` now needs the
  Clerk JWT; the web already sends one.
- **Kill switches (no redeploy):**
  - `ARRANGER_CONTRACT_JS_PATH=/nonexistent`: every sync endpoint answers 503 while cloud flows keep working.
  - `ARRANGER_PREVIEW_ENABLED=false`: no server preview renders.
  - `ARRANGER_PREVIEW_MODE=quiet|on_demand` (S-198; default `quiet`): `on_demand` renders a preview only when the owner
    asks or its share link is opened, instead of after every quiet edit.
  - `ARRANGER_STEM_SIDECARS=true|false` (S-198; default `false`), with `ARRANGER_STEM_SIDECAR_FORMAT=flac|opus` and
    `ARRANGER_STEM_SIDECAR_OPUS_KBPS`: compressed stem copies for the web, made by the worker after seal. They need
    migration **014** (`stem_sidecars`, purely additive). Turning the switch off stops new jobs, and `stem-urls` stops
    offering the copies.
  - Unsetting `ARRANGER_SHARE_KEY` stops new share links (503); existing links keep playing. To kill every live
    link at once: `UPDATE arrangement_shares SET revoked_at = now() WHERE revoked_at IS NULL;`
  - `fly secrets set` restarts the machines.

## 1. Pre-flight (local; nothing touches prod)

```bash
cd sas-gateway
.venv/bin/python -m pytest tests/ -q                     # all pass; the Postgres module skips without SAS_TEST_POSTGRES_URL (2026-10-18: 1224 passed, 14 skipped)
uv pip install --python .venv/bin/python -r requirements-dev.txt   # once: pgserver + moto[server]
URL="$(.venv/bin/python scripts/local_postgres.py start)"
SAS_TEST_POSTGRES_URL="$URL" .venv/bin/python -m pytest tests/test_arranger_postgres.py -q   # 7 passed
echo '{"mode":"version"}' | node vendor/contract.mjs    # {"ok":true,"version":"0.14.0",…}
ls -la vendor/contract.mjs vendor/generator.mjs vendor/sas-audio-tool
```

- The bundles are gitignored build artifacts that sas-sync stages (`bundle:gateway-contract`, `bundle:generator`).
  `test_arranger_loop_cycle` skips when `generator.mjs` is stale, so no skip means it's current.
- The **Docker build now refuses** to build without both bundles. It also runs `contract.mjs` on the image's own
  node. A missing or incompatible bundle fails in Fly's builder, not in production.
- The bundles were run on node 18.20 and 20.20. The image's apt `nodejs` is 18 on Debian bookworm and 20 on trixie,
  and `python:3.12-slim` floats between the two.
- Optional, if Docker is available (**unverified here: no Docker on the prep machine**):

  ```bash
  docker build -t sas-gateway:s064 .
  docker run --rm -e DATABASE_URL=… -p 8080:8080 sas-gateway:s064 &
  scripts/smoke_deploy.sh http://127.0.0.1:8080 0.14.0
  ```

### A full local gateway for end-to-end tests (S-091)

`scripts/local_e2e_gateway.sh start|status|env|stop` runs the whole gateway locally for sas-app's desktop →
cloud sync tests:
- a local Postgres, migrated through 013;
- a moto S3 server whose presigned URLs point at `127.0.0.1`;
- a locally generated RSA key and JWKS standing in for Clerk, plus a 30-day test token;
- a Fernet share key, and the contract engine built from the committed contract package.

It writes the app-side env (`SAS_GATEWAY_URL`, `CLERK_AUTH_TOKEN`, …) to `~/.cache/sas-gateway-e2e/e2e.env`.
`scripts/local_e2e_smoke.py` then drives the full flow over HTTP as a reference client: push, first sync, CAS, head
poll, master, share. It is local only: no prod, no real Tigris, no real Clerk. `stop` deletes everything.

## 2. Rehearse migration 012 on a copy of prod (Steve decides how)

**What 012 does** (one transaction):
- `ADD COLUMN`: metadata-only on Postgres 11+.
- 5 `CHECK` constraints and a `UNIQUE (project_id, doc_id)`: each scans its table.
- Backfill: `arrangements.head_draft_id` = the newest draft per arrangement, and `drafts.master_source = 'server'`
  where `master_key` is set.
- It holds `ACCESS EXCLUSIVE` locks on `arrangements` and `drafts` until it commits. Requests and worker claims that
  touch those tables wait meanwhile.

**Rehearsed locally on PostgreSQL 16.2:**
- the full chain 001 → 012, with 012 down and up again;
- a synthetic snapshot (3,247 drafts, 29 arrangements, heavy timestamp ties): **0.02 s**;
- the tables are altered in place, not recreated (same `pg_class` oids);
- the ORM models match the migrated schema.

Before touching prod, get the real scale (read-only, if Steve agrees):

```sql
SELECT (SELECT count(*) FROM drafts) AS drafts, (SELECT count(*) FROM arrangements) AS arrangements,
       pg_size_pretty(pg_total_relation_size('drafts')) AS drafts_size;
```

**Recommended:** run 012 on a copy of prod (a fork, or a restore of the latest backup) and time it:

```bash
DATABASE_URL='<copy URL>' .venv/bin/alembic upgrade head
```

Then run the post-migration checks in §4 against the copy, and drop the copy. **Never** point this at prod by hand.
In prod, the migration runs as part of the deploy (§3).

## 3. The deploy, in order

0. **The share key** (once, before the first deploy that carries S-075), a Fly secret:

   ```bash
   fly secrets set ARRANGER_SHARE_KEY="$(python3 -c 'from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())')"
   ```

   - Without it, minting answers 503 and everything else works.
   - To rotate later, prepend a new key: `ARRANGER_SHARE_KEY="<new>,<old>"`. The first key encrypts; all keys
     decrypt.
1. **The gateway image**: `fly deploy` from `sas-gateway/`, with `vendor/{contract,generator}.mjs` and
   `vendor/sas-audio-tool` staged.
   - **Migrations run once, in a release machine** (adopted 2026-10-03): `fly.toml` has
     `[deploy] release_command = "alembic upgrade head"`. 012, 013 and every later migration apply before any app or
     worker machine switches; `start.sh`'s own `alembic upgrade head` is then a no-op. If the release command
     fails, Fly keeps the old machines and nothing switches.
   - 013 only creates the new `arrangement_shares` table.
   - Before the release command existed, the first app machine migrated at boot, and this runbook advised against
     `--strategy immediate` because two machines would race the DDL.
   - **A migration's data step is seen by the OLD code first.** The release command commits before any machine
     switches, and the old worker keeps polling until its own graceful swap. So a migration must never re-queue
     worker jobs (or otherwise hand rows to the worker) expecting the NEW code to process them: the old worker
     claims them first, under the old rules.
     - Seen on v155 (2026-10-03): 016 re-queued the one `failed` sidecar. The v154 worker re-failed it 3× within a
       second, 7 s before it swapped, so it stayed `failed`.
     - Instead, re-queue from the new code (a one-shot the new worker runs at startup) or as a separate step after
       the deploy, once `fly status` shows every machine on the new version.
   - The worker group needs nothing new: it renders previews with the same `sas-audio-tool`.
   - **If a refreshed Linux `sas-audio-tool` (S-058 or later) is staged:** `loudness` also computes true peak and
     LRA, at about 0.9 s (M-series) to 1.7 s (S-058's figure) per 5-minute stereo mix. The worker calls it once per
     render (drafts and previews), which is small next to the mix, the trims and the AAC encode.
     - The worker still reads only `lufs`; the new fields (`true_peak_dbtp`, `true_peak_linear`, `lra`, `plr_db`)
       are additive.
     - `master` isn't used by the cloud yet (J2: later).
2. **Smoke it**, then run §4:

   ```bash
   scripts/smoke_deploy.sh https://sas-gateway.fly.dev 0.14.0
   SMOKE_BEARER_TOKEN=<a Clerk session JWT> scripts/smoke_deploy.sh https://sas-gateway.fly.dev 0.14.0
   ```

   It checks:
   - `/health`;
   - `/v1/arranger/contract` is protected (401/403 without a token);
   - with a token, it answers `{"contract_version":"0.14.0",…}` (a 503 means node or the bundle is missing);
   - the public share route is mounted (a random token → 404).
3. **The web bundle (S-066).** The SPA ships **inside the gateway image** (`vendor/webapp`), so this is a second
   gateway deploy with a rebuilt `vendor/webapp`. Or fold it into step 1 if S-066 is ready: it needs the API first,
   and the API doesn't need it.
4. **The desktop app (S-065)** is last. Its contract package's `CONTRACT_VERSION` must equal the gateway's
   (`0.14.0`). If they differ, sync pauses with "update required" (409) and nothing breaks.

## 4. Post-deploy checks (read-only)

```sql
SELECT version_num FROM alembic_version;                                   -- 012
SELECT count(*) FROM arrangements a
  WHERE a.head_draft_id IS NULL AND EXISTS (SELECT 1 FROM drafts d WHERE d.arrangement_id = a.id);  -- 0
SELECT origin, count(*) FROM arrangements GROUP BY 1;                       -- only 'cloud' until S-065 syncs
SELECT count(*) FROM drafts WHERE master_key IS NOT NULL AND master_source IS DISTINCT FROM 'server';  -- 0
```

- The web app loads, lists projects and plays an existing draft.
- A new cloud draft still queues and renders; the auto-draft on push still happens for cloud-only projects.
- Logs are clean of `arranger.contract_engine_unavailable`.
- **Tigris CORS** (S-198):

  ```bash
  scripts/tigris_cors_probe.py
  ```

  - It must print `RESULT: ok` and exit 0. Run it from the deploy after v149 onwards, since it needs
    `app.services.arranger.cors_probe` in the image.
  - The bucket has **no CORS rules** and relies on Tigris's permissive defaults. The web's peaks fetch and P3's Web
    Audio stem fetches are cross-origin `fetch()`es of presigned URLs, so they depend on those defaults.
  - The probe makes a GET with `Range` plus its preflight, inside a machine, for the web origin. It is read-only and
    never prints a URL.
  - `FAIL` means the defaults changed. Set explicit bucket CORS for the web origin (GET/HEAD, `Range`, expose
    `Content-Range`) before anything else.

## 5. Rollback

**014 (stem sidecars, S-198)** follows the 012/013 rule: an image without 014 can't boot on a 014 database
(`test_an_image_without_012_cannot_boot…` covers every revision after 011). To roll the image back past it, first run
`fly ssh console -C "alembic downgrade 013"`. That drops only `stem_sidecars`, which holds derived data. The Tigris copies
(`…/blobs/<sha>.flac|.webm`) stay until their project is deleted, which is harmless.

**016 (a `skipped` sidecar state)** follows the same rule. To roll back past it, run
`fly ssh console -C "alembic downgrade 015"`. That turns `skipped` rows back into `failed` (the old code's final
state, with the same outcome: the web keeps the WAV) and narrows the state check. Its upgrade also re-queued every
`failed` row once, to be judged again under the new rules. In prod the old worker consumed that re-queue first (§3,
"A migration's data step"), so the 1-frame yapyap tail is still `failed`.

**Prefer rolling forward:** fix, then redeploy. Use a kill switch (§0) to stop the bleeding meanwhile.

**Rolling back the image alone does NOT work after 012/013.** The previous image has neither file, and its
`start.sh` runs `alembic upgrade head`. That fails with "Can't locate revision identified by '013'", so the old
machines never boot. `test_an_image_without_012_cannot_boot_on_a_012_database` proves it.

A true rollback, in this order, with the NEW image still running:

```bash
fly ssh console -C "python -m app.services.arranger.rollback_012"        # dry run: what would go
fly ssh console -C "python -m app.services.arranger.rollback_012 --yes"  # delete the desktop lineages
fly ssh console -C "alembic downgrade 011"
fly deploy --image <previous image ref>
```

- The first command deletes the desktop lineages; their drafts cascade. The desktop is the truth, so they re-sync
  after the fix.
- The second drops 013's share links and 012's columns.
- The third redeploys the old image, which now finds the database at its own head.

Cloud lineages survive untouched. The only things lost are 012's bookkeeping (heads, proposal flags, desktop master
reports) and every share link. The desktop masters' objects stay in Tigris until their project is deleted.

## 6. What was verified, and how

| Item | How | Status |
|---|---|---|
| Migration 012 on real Postgres: the chain, round trip, backfill, constraints, no table rewrite | `tests/test_arranger_postgres.py` on PostgreSQL 16.2 (pgserver) | verified locally |
| CAS under real concurrency | 8 writers on one head through the real routes on Postgres: exactly 1 wins, 7 get 409 with the winner's ops. Without `populate_existing()` all 8 "win", which is the lineage fork. | verified locally |
| First-sync race | 6 concurrent first syncs of one doc: one lineage. This **found and fixed a 500**: the unique violation fires at the INSERT flush. | verified and fixed |
| The old image can't boot on a 012 database | a test on Postgres | verified, hence §5 |
| The rollback path (drop the desktop lineages, then downgrade 011) | a test on Postgres, with cloud and desktop rows | verified locally |
| The image's node runs both bundles | node 18.20 and 20.20, plus the Dockerfile's build-time guard | verified locally (the build guard is **unverified** in Fly's builder) |
| `start.sh` → migrate → uvicorn → `/v1/arranger/contract` | image layout, node 18, local Postgres, `scripts/smoke_deploy.sh` | verified locally; a real `docker build` is **unverified** (no Docker) |
| Storage presign/HEAD/GET/delete, bundle push, master upload, playback, over-quota delete | `tests/test_arranger_storage_s3.py` against a moto S3 server over HTTP | verified against a stub; real Tigris (virtual-hosted addressing, region `auto`, its auth) is **unverified** |
| The preview throttle | fake-clock tests: the 10 s scheduling gate; an edit burst gives one preview at t+120 s of quiet | verified |
| Share links: owner-only mint/read/rotate/revoke, desktop only, one live link | `tests/test_arranger_share.py` (23 tests) | verified |
| Share tokens: 256-bit, SHA-256 lookup, Fernet at rest, key rotation | tests on the stored row, and decryption under a rotated key list | verified |
| Public route: exactly the player's keys, no ids, `no-store`, 404 for unknown/revoked/malformed | no-leak and 404 tests; even with storage down, an unknown token is 404 | verified |
| Rate limit per client IP across ALL tokens | This **found and fixed** slowapi's default per-URL keying, which gave each guessed token a fresh budget. | verified (the in-memory limiter is per process) |
| One live link under concurrent mints | 8 concurrent mints on Postgres give one token and one live row; a deterministic lost-race test is mutation-checked | verified locally |
| Only the share route is unauthenticated | an allowlist test over every route's dependencies | verified |
| Migration 013 up/down, partial unique index | SQLite migration test, plus the full chain to 013 on Postgres | verified locally |
| Prod data scale and lock time | needs §2 on a copy of prod | **unverified** |

## 7. Steve's decisions before the deploy

**Decided 2026-10-03.** Items 1–7 below record the agreed scope:
1. No temp-cluster rehearsal: the local PostgreSQL 16 rehearsal plus a fresh prod backup. The read-only scale query
   runs first.
2. `release_command`: adopted.
3. The web bundle is rebuilt from HEAD before the deploy.
4. `ARRANGER_CONTRACT_VERSION` is pinned in `fly.toml [env]`, and `tests/test_deploy_config.py` keeps it equal to the
   vendored bundle. **Bump the pin with every contract re-vendor**, together with the API doc, this runbook and the
   two scripts.
5. Preview policy: kept.
6. Build guard: kept.
7. `ARRANGER_SHARE_KEY`: set before the deploy, with a fresh key that is never printed.

The original questions:

1. **The rehearsal database** for 012: a fork or restore of prod (recommended), or accept the local rehearsal. Also,
   whether to run the read-only scale query on prod.
2. **Migration mechanics:** add `release_command` (recommended), or keep migrate-at-boot.
3. **Web bundle timing:** ship the gateway now with the current web app, or wait and ship them together with S-066.
4. **Pin** `ARRANGER_CONTRACT_VERSION=0.14.0` in `fly.toml [env]` (recommended). A stale bundle then answers 503
   instead of applying ops differently from the desktop.
5. **Preview policy:** 120 s of quiet, and previews spend daily render quota. Keep it, or tune
   `ARRANGER_PREVIEW_QUIET_SECONDS` / `ARRANGER_PREVIEW_ENABLED`.
6. **The build guard** now *requires* `generator.mjs` as well as `contract.mjs`. Before, a missing brain bundle
   silently fell back to the flat generator. Keep it (recommended) or relax it.
7. **Share links:**
   - Set `ARRANGER_SHARE_KEY` to enable them (§3 step 0), or leave it unset: minting then answers 503.
   - Accept the defaults: 30 requests/minute per client IP, 15-minute presigned URLs, and `project_title` in the
     public answer.
