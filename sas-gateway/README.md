# Signals & Sorcery Gateway

FastAPI backend behind the Signals & Sorcery desktop app and its hosted arranger. It owns:

- **Clerk auth and usage tiers**: JWT verification (audience `sas-api`), the billing webhook that flips `users.plan`, and per-user daily and monthly token budgets (`free` / `paid`, `app/constants.py`).
- **A Gemini and Lyria proxy**: the app's chat completions, Gemini's native `generateContent` shapes and Lyria clips, with the API key kept server-side. Gemini is the only LLM provider (OpenAI support was removed). Every model id the gateway chooses itself lives in one registry, `app/llm_models.py`.
- **The arranger cloud API** (`/v1/arranger/*`): projects, bundles, drafts, remix / edit / restyle, section duels, desktop-to-cloud sync of the arrangement ops log (compare-and-swap, gated on an exact contract version: a client on another version gets `409 update_required`), and public share links.
- **A render worker**: the Fly `worker` process group (`python -m app.worker`) claims render jobs from Postgres and renders arrangements with the linux `sas-audio-tool` and ffmpeg, keeping audio on Tigris.
- **Text embeddings**: `POST /v1/embed/text` (CLAP text tower, ONNX baked into the image) for semantic patch search.
- **The hosted arranger web app**: the SPA served at `/arranger` from `vendor/webapp`.
- **Optional AI seam beds**: the worker can call the separate `sas-inference` service (Cloud Run) for transition beds; off by default (`ARRANGER_AI_SEAMS`).
- **Server-side analytics** via GA4 Measurement Protocol.

It runs on Fly.io as two process groups (`app`, `worker`) from one image, with Postgres and a Tigris bucket, and is the same instance the desktop app points at by default.

> **Hosted vs. self-hosted routes:** Cloud interactive-music endpoints such as `POST /v1/lyria/transitions` and `POST /v1/songs` are served by the hosted Signals & Sorcery gateway (`sas-platform`) and are not included in this repository's self-hosted route set.

> **First time here?** Skip to **[Local quick start](#local-quick-start)** — five commands, five minutes.

---

## Stack assumptions

This project documents one supported stack. We don't aim for portability — if you want to fork this gateway, plan to use the same components:

| Concern        | Choice                                               |
|----------------|------------------------------------------------------|
| Runtime        | Python 3.12, FastAPI 0.115, uvicorn 2 workers        |
| Database       | Postgres (Fly Postgres in prod, Docker Postgres locally) |
| Auth           | [Clerk](https://clerk.com/) — JWTs + Billing         |
| LLMs           | Google Gemini (required) + Lyria audio (same key)    |
| Analytics      | GA4 Measurement Protocol                             |
| Object storage | Tigris (S3-compatible; `fly storage create`)         |
| Node bundles   | `vendor/contract.mjs` + `vendor/generator.mjs`, run under node |
| Deploy         | [Fly.io](https://fly.io/) (`fly.toml` is committed)  |

---

## Local quick start

Prerequisites: Python 3.12, Docker, `flyctl` (only for deployment).

```bash
# 1. virtualenv + deps
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

# 2. config
cp .env.example .env
# (open .env in your editor and fill in CLERK_*, GEMINI_API_KEY, ADMIN_PASSWORD)

# 3. local Postgres in a container (uses the docker-compose.yml in this dir)
docker compose up -d

# 4. apply migrations
alembic upgrade head

# 5. run the server
uvicorn app.main:app --reload --host 0.0.0.0 --port 8080
```

Verify it's up: `curl http://localhost:8080/health` → `{"status":"ok"}`. Interactive docs at <http://localhost:8080/docs>.

To run the test suite:

```bash
cp .env.test.example .env.test
pytest -v
```

---

## Configuring third-party services

You'll need accounts on each of these. The desktop app won't work without at least Clerk + Gemini; the rest are optional.

### Clerk (required — auth + billing)

1. Create a Clerk application (any tier; the free tier is fine for development).
2. Under **API keys**, copy:
   - **Frontend API URL** → `CLERK_ISSUER` in your `.env` (e.g. `https://welcome-bee-42.clerk.accounts.dev`).
   - **JWKS URL** → `CLERK_JWKS_URL` (the same host with `/.well-known/jwks.json` appended — Clerk shows this in the dashboard).
   - **Secret key** → `CLERK_SECRET_KEY` (`sk_test_...`).
3. Create a JWT template named `sas-api`. Set `aud: "sas-api"` in the claims. The desktop app requests this template when authenticating.
4. **Billing webhook** (only if you use the paid tier):
   - Clerk dashboard → **Webhooks** → add endpoint `<your-gateway-url>/v1/webhooks/clerk`.
   - Subscribe to `subscription.created`, `subscription.updated`, `subscription.deleted`.
   - Copy the **Signing secret** → `CLERK_WEBHOOK_SECRET` (`whsec_...`).
5. **Paid plan ID**: Clerk dashboard → **Billing** → **Plans** → copy the `cplan_...` id of your paid plan → `CLERK_PAID_PLAN_ID`.

### Google Gemini (required — the sole LLM provider)

Generate a key at <https://aistudio.google.com/app/apikey> → `GEMINI_API_KEY`. Gemini powers the app's MIDI and text generation (through the proxy) and the arranger's matrix and verbal-edit calls, and Lyria audio uses the same key. Every model id the gateway chooses itself lives in `app/llm_models.py`, the single registry; `tests/test_llm_models.py` fails on a `gemini-…` / `lyria-…` literal anywhere else, and `scripts/probe_models.py` checks the ids against the live API. The proxy forwards whatever model id the desktop app sends.

### Google Vertex AI (unused)

`VERTEX_AI_PROJECT_ID`, `VERTEX_AI_LOCATION` and `GOOGLE_APPLICATION_CREDENTIALS_JSON` are unused; Lyria runs through the Gemini API key above. Leave them blank.

### Tigris and the arranger secrets (needed for the arranger cloud)

`flyctl storage create` attaches a Tigris bucket and injects `BUCKET_NAME` and the `AWS_*` credentials into both process groups. Without it the storage-dependent `/v1/arranger/*` routes answer 503 and the worker refuses to start. `ARRANGER_SHARE_KEY` (a Fernet key) enables public share links; unset, minting a link answers 503. The kill switches and every other `ARRANGER_*` setting are in `app/config.py`, and the operational ones are listed in [`docs/deploy-local-arranger-sync.md`](docs/deploy-local-arranger-sync.md) §0.

### sas-inference (optional, off by default)

The worker's AI seam beds call the separate `sas-inference` Cloud Run service (its own repo). They run only when `ARRANGER_AI_SEAMS=true` and `SAS_INFERENCE_URL` is set. `SAS_INFERENCE_SA_KEY_B64` (the invoker service account) and `SAS_INFERENCE_SHARED_SECRET` are the two credentials the private service expects. Every failure leaves the arrangement un-bedded.

### GA4 Measurement Protocol (optional)

For server-side signup analytics.
1. GA Admin → **Data Streams** → choose your stream → **Measurement ID** (`G-...`) → `GA4_MEASUREMENT_ID`.
2. Same page → **Measurement Protocol API secrets** → create one → `GA4_MP_API_SECRET`.

If unset, `app/services/ga4_client.py` no-ops with a single startup warning.

---

## Deploying to Fly.io

`fly.toml` is already committed; you just need to launch your own app and push secrets.

Before the first deploy, the image needs its inputs. The Dockerfile refuses to build without `vendor/contract.mjs` and `vendor/generator.mjs`; the worker needs `vendor/sas-audio-tool` and the hosted SPA needs `vendor/webapp/` (build commands under [Project layout](#project-layout)). The worker group also needs its volume (`flyctl volumes create worker_data --region lax --size 50`) and the Tigris bucket (`flyctl storage create`). The full runbook (pre-flight, smoke test, rollback) is [`docs/deploy-local-arranger-sync.md`](docs/deploy-local-arranger-sync.md).

```bash
# 1. Authenticate
flyctl auth login

# 2. Launch (skip if you already have an app)
flyctl launch --copy-config --no-deploy --name your-gateway-name

# 3. Provision Postgres and attach
flyctl postgres create --name your-gateway-db --region lax
flyctl postgres attach your-gateway-db --app your-gateway-name
# This sets DATABASE_URL automatically.

# 4. Push the rest of your secrets
#    Each line below sets ONE secret. flyctl restarts machines after the last one.
flyctl secrets set --app your-gateway-name \
  CLERK_ISSUER='https://your-instance.clerk.accounts.dev' \
  CLERK_JWKS_URL='https://your-instance.clerk.accounts.dev/.well-known/jwks.json' \
  CLERK_AUDIENCE='sas-api' \
  CLERK_SECRET_KEY='sk_live_xxx' \
  CLERK_WEBHOOK_SECRET='whsec_xxx' \
  CLERK_PAID_PLAN_ID='cplan_xxx' \
  GEMINI_API_KEY='xxx' \
  ADMIN_PASSWORD='long-random-string' \
  SUPER_ADMIN_EMAILS='you@example.com'

# 5. Optional secrets
flyctl secrets set --app your-gateway-name \
  GA4_MEASUREMENT_ID='G-XXXXXXXXXX' \
  GA4_MP_API_SECRET='xxx'

# 6. Deploy
flyctl deploy --app your-gateway-name
```

Health check: `curl https://your-gateway-name.fly.dev/health`.

To watch logs:

```bash
flyctl logs --app your-gateway-name
```

To open a shell on a running machine:

```bash
flyctl ssh console --app your-gateway-name
```

---

## Database migrations (Alembic)

Production migrations run once per deploy, in a Fly release machine: `fly.toml` sets `[deploy] release_command = 'alembic upgrade head'`, so the schema is current before any app or worker machine switches to the new image, and a failed migration leaves the old machines serving (`tests/test_deploy_config.py`). `start.sh` still runs the same command before uvicorn; after the release command it is a no-op. A migration's data step is seen by the old code first, so it must not hand rows to the worker (see the runbook, §3). Locally:

```bash
# After changing models in app/models/, generate a migration
alembic revision --autogenerate -m "describe what changed"

# Apply
alembic upgrade head

# Roll back one step
alembic downgrade -1

# See where you are / what's pending
alembic current
alembic history
```

When adding a new model:

1. Create the file under `app/models/`.
2. Import it in `app/models/__init__.py`.
3. Import it in `alembic/env.py` (with `# noqa: F401`) so autogenerate sees it.
4. Generate + apply the migration.

---

## Project layout

```
sas-gateway/
├── app/
│   ├── main.py             # FastAPI app, middleware, routers, the /arranger SPA route
│   ├── config.py           # Pydantic Settings (loads .env); every ARRANGER_* switch
│   ├── constants.py        # Tier token limits, LLM_PROVIDERS, super-admin list
│   ├── llm_models.py       # LLM model registry: the only file that names a Google model
│   ├── auth.py             # Clerk JWT verification (JWKS cache)
│   ├── db.py               # SQLAlchemy session factory
│   ├── models/             # ORM models (users, tiers, usage, signup events, arranger tables)
│   ├── routes/             # Routers: health, me, auth_page, auth_callback, gemini_proxy, lyria_proxy,
│   │                       #   embed, admin, webhook_clerk, arranger, arranger_sync, arranger_share
│   ├── services/           # Token and audio usage, signup events, GA4 client
│   │   └── arranger/       # Arranger domain: project / bundle / remix / duel services, node bridges to the
│   │                       #   contract engine and the brain, Gemini matrix, seam beds, Tigris storage,
│   │                       #   sync validation, quota, stem sidecars
│   ├── worker/             # Render worker (`python -m app.worker`): poller, compiler, render, duel_render, sidecar
│   └── middleware/         # Request-ID middleware
├── alembic/                # Migrations (applied by fly.toml's release_command)
├── contract_cli/           # cli.ts + build.sh: bundles the arrangement contract engine into vendor/contract.mjs
├── vendor/                 # Deploy inputs copied into the image (README.md is tracked; the rest is gitignored)
├── docs/                   # arranger-sync-api.md (sync contract), deploy-local-arranger-sync.md (deploy runbook)
├── scripts/                # probe_models.py, smoke_deploy.sh, local_e2e_gateway.sh, e2e_arranger.sh, Postgres / Tigris helpers
├── tests/                  # pytest suite (SQLite by default; one Postgres module)
├── Dockerfile              # One image for both process groups; refuses to build without the node bundles
├── fly.toml                # Two process groups (app, worker), release_command, contract-version pin
├── start.sh                # `app` entrypoint: alembic upgrade head (a no-op after release) && uvicorn
├── docker-compose.yml      # Local Postgres for development
└── requirements.txt
```

`vendor/` holds gitignored build outputs. Rebuild them before a deploy:

- `vendor/contract.mjs`: `bash contract_cli/build.sh` (esbuild from `sas-arranger`'s node_modules)
- `vendor/generator.mjs`: `npm run bundle` in `sas-arranger/packages/generator`
- `vendor/webapp/`: `npm run bundle:gateway` in `sas-arranger/packages/web`
- `vendor/sas-audio-tool`: the linux-x64 binary from the `audio-tool-linux` CI artifact (see `vendor/README.md`)

---

## Troubleshooting

**`Settings()` fails on import / missing env var** — Pydantic Settings will raise a validation error for any required variable not set. Make sure every non-Optional field in `app/config.py` is in your `.env` (or environment).

**Clerk JWT verification fails** — confirm `CLERK_AUDIENCE=sas-api` and that your Clerk JWT template is named `sas-api` and has matching `aud` claim.

**Webhook returns 401** — Clerk Billing webhooks are signed with svix. Make sure `CLERK_WEBHOOK_SECRET` matches the **Signing secret** displayed in the Clerk dashboard (not the API secret).

**Migrations fail in Fly** — the release command (`alembic upgrade head`) runs in a release machine before any machine switches, so a failed migration aborts the deploy and the old machines keep serving. Read the deploy output and `flyctl logs`. `start.sh` repeats the upgrade at boot (a no-op after a good release) and aborts if it fails, so a machine never serves traffic against a half-migrated schema.
