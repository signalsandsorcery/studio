#!/usr/bin/env bash
# A LOCAL gateway for sas-app's desktop → cloud sync end-to-end tests (S-091).
#
#   scripts/local_e2e_gateway.sh start    # everything up; prints the connection details
#   scripts/local_e2e_gateway.sh status   # processes, /health, the contract version (authenticated)
#   scripts/local_e2e_gateway.sh env      # the app-side env (SAS_GATEWAY_URL, CLERK_AUTH_TOKEN, …)
#   scripts/local_e2e_gateway.sh stop     # stops everything and DELETES the data dir
#
# LOCAL ONLY: PostgreSQL 16 via pgserver (user-level), a moto S3 server for
# Tigris, and a locally generated RSA key + JWKS for "Clerk". The token, keys,
# share key and S3 credentials are generated per run and are test-only; no
# prod URL, real bucket or real Clerk secret is ever read or written.
# Needs: `uv pip install --python .venv/bin/python -r requirements-dev.txt`
# (pgserver, moto[server]) and `npm install` once in sas-arranger (esbuild).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
GW="$(cd "$HERE/.." && pwd)"
ROOT="$(cd "$GW/.." && pwd)"
PY="$GW/.venv/bin/python"
SUPPORT="$HERE/local_e2e_support.py"
E2E="${SAS_E2E_DIR:-$HOME/.cache/sas-gateway-e2e}"
GATEWAY_PORT="${SAS_E2E_GATEWAY_PORT:-18780}"
JWKS_PORT="${SAS_E2E_JWKS_PORT:-18781}"
S3_PORT="${SAS_E2E_S3_PORT:-18782}"
SUB="e2e_desktop_user"
EMAIL="e2e-desktop@sas.local"
ISSUER="http://127.0.0.1:$JWKS_PORT"
AUDIENCE="sas-e2e"
BUCKET="sas-e2e"
DB="sas_e2e"
EXPECTED_CONTRACT="0.14.0"

alive() { [ -f "$1" ] && kill -0 "$(cat "$1")" 2>/dev/null; }

wait_http() {  # url label
  for _ in $(seq 1 80); do
    curl -s -o /dev/null "$1" && return 0
    sleep 0.25
  done
  echo "FAIL: $2 did not come up ($1) — see $E2E/logs" >&2
  return 1
}

start() {
  if alive "$E2E/gateway.pid"; then
    echo "already running"; status; return 0
  fi
  rm -rf "$E2E"
  mkdir -p "$E2E/jwks" "$E2E/logs"
  chmod 700 "$E2E"

  echo "· postgres (pgserver)"
  local pg_url sock admin_url db_url
  pg_url="$("$PY" "$HERE/local_postgres.py" start "$E2E/pg" 2>/dev/null)"
  sock="$(python3 -c 'import sys; from urllib.parse import urlparse, parse_qs; print(parse_qs(urlparse(sys.argv[1]).query)["host"][0])' "$pg_url")"
  admin_url="postgresql+psycopg://postgres:@/postgres?host=$sock"
  db_url="postgresql+psycopg://postgres:@/$DB?host=$sock"
  "$PY" "$SUPPORT" database "$admin_url" "$DB"

  echo "· JWKS for the local 'Clerk' ($ISSUER/jwks.json)"
  "$PY" "$SUPPORT" keys "$E2E/jwks"
  # `exec` so the backgrounded subshell BECOMES the server: $! is its pid, and no
  # leftover shell keeps this script's stdout open.
  (cd "$E2E/jwks"; exec nohup "$PY" -m http.server "$JWKS_PORT" --bind 127.0.0.1 \
      >"$E2E/logs/jwks.log" 2>&1 </dev/null) &
  echo $! >"$E2E/jwks.pid"
  wait_http "$ISSUER/jwks.json" "JWKS server"

  echo "· S3 (moto) on 127.0.0.1:$S3_PORT"
  nohup "$GW/.venv/bin/moto_server" -H 127.0.0.1 -p "$S3_PORT" >"$E2E/logs/s3.log" 2>&1 </dev/null &
  echo $! >"$E2E/s3.pid"
  wait_http "http://127.0.0.1:$S3_PORT/" "moto S3"
  "$PY" "$SUPPORT" bucket "http://127.0.0.1:$S3_PORT" "$BUCKET"

  echo "· contract engine from committed HEAD"
  local version
  version="$("$PY" "$SUPPORT" contract "$ROOT" "$E2E/contract.mjs")"
  if [ "$version" != "$EXPECTED_CONTRACT" ]; then
    echo "FAIL: committed contract is $version, expected $EXPECTED_CONTRACT" >&2; exit 1
  fi

  umask 077
  cat >"$E2E/gateway.env" <<EOF
DATABASE_URL=$db_url
CLERK_ISSUER=$ISSUER
CLERK_JWKS_URL=$ISSUER/jwks.json
CLERK_AUDIENCE=$AUDIENCE
CLERK_SECRET_KEY=local-e2e-not-a-secret
ADMIN_PASSWORD=local-e2e-admin
BUCKET_NAME=$BUCKET
AWS_ENDPOINT_URL_S3=http://127.0.0.1:$S3_PORT
AWS_ACCESS_KEY_ID=sas-e2e
AWS_SECRET_ACCESS_KEY=sas-e2e
AWS_REGION=us-east-1
AWS_DEFAULT_REGION=us-east-1
ARRANGER_CONTRACT_JS_PATH=$E2E/contract.mjs
ARRANGER_CONTRACT_VERSION=$EXPECTED_CONTRACT
ARRANGER_GENERATOR_JS_PATH=$GW/vendor/generator.mjs
ARRANGER_WEBAPP_DIR=$GW/vendor/webapp
ARRANGER_SHARE_KEY=$("$PY" "$SUPPORT" fernet)
ARRANGER_LLM_ENABLED=false
ARRANGER_AI_SEAMS=false
EOF

  echo "· migrations (alembic upgrade head)"
  (set -a; . "$E2E/gateway.env"; set +a; cd "$GW" && "$GW/.venv/bin/alembic" upgrade head \
      >"$E2E/logs/alembic.log" 2>&1)

  local user_id token
  user_id="$("$PY" "$SUPPORT" user "$db_url" "$SUB" "$EMAIL" paid)"
  token="$("$PY" "$SUPPORT" token "$E2E/jwks" "$SUB" "$EMAIL" "$ISSUER" "$AUDIENCE" 30)"

  echo "· gateway on http://127.0.0.1:$GATEWAY_PORT (no worker: previews stay pending)"
  (set -a; . "$E2E/gateway.env"; set +a; cd "$GW"; exec nohup "$GW/.venv/bin/uvicorn" app.main:app \
      --host 127.0.0.1 --port "$GATEWAY_PORT" >"$E2E/logs/gateway.log" 2>&1 </dev/null) &
  echo $! >"$E2E/gateway.pid"
  wait_http "http://127.0.0.1:$GATEWAY_PORT/health" "gateway"

  cat >"$E2E/e2e.env" <<EOF
SAS_GATEWAY_URL=http://127.0.0.1:$GATEWAY_PORT
CLERK_AUTH_TOKEN=$token
SAS_E2E_CLERK_SUB=$SUB
SAS_E2E_USER_ID=$user_id
SAS_E2E_S3_ENDPOINT=http://127.0.0.1:$S3_PORT
SAS_E2E_BUCKET=$BUCKET
SAS_E2E_CONTRACT_VERSION=$EXPECTED_CONTRACT
EOF
  status
  echo
  echo "app env ($E2E/e2e.env):"
  sed 's/^\(CLERK_AUTH_TOKEN=.\{24\}\).*/\1…/' "$E2E/e2e.env"
}

status() {
  local name
  for name in gateway jwks s3; do
    if alive "$E2E/$name.pid"; then echo "ok  $name (pid $(cat "$E2E/$name.pid"))"; else echo "--  $name down"; fi
  done
  [ -f "$E2E/e2e.env" ] || { echo "--  not started"; return 0; }
  # shellcheck disable=SC1091
  . "$E2E/e2e.env"
  curl -fsS "$SAS_GATEWAY_URL/health" >/dev/null && echo "ok  $SAS_GATEWAY_URL/health"
  echo "ok  GET /v1/arranger/contract → $(curl -fsS -H "Authorization: Bearer $CLERK_AUTH_TOKEN" \
      "$SAS_GATEWAY_URL/v1/arranger/contract")"
}

stop() {
  local name
  for name in gateway jwks s3; do
    if alive "$E2E/$name.pid"; then kill "$(cat "$E2E/$name.pid")" 2>/dev/null || true; fi
  done
  if [ -d "$E2E/pg" ]; then "$PY" "$HERE/local_postgres.py" stop "$E2E/pg" >/dev/null 2>&1 || true; fi
  rm -rf "$E2E"
  echo "stopped; removed $E2E"
}

case "${1:-}" in
  start) start ;;
  status) status ;;
  env) cat "$E2E/e2e.env" ;;
  stop) stop ;;
  *) echo "usage: $0 start|status|env|stop" >&2; exit 2 ;;
esac
