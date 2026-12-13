#!/usr/bin/env bash
# Post-deploy (or local image) smoke for the Local Arranger sync (S-074/S-075):
#   scripts/smoke_deploy.sh https://sas-gateway.fly.dev [EXPECTED_CONTRACT_VERSION]
#   SMOKE_BEARER_TOKEN=<a Clerk session JWT> scripts/smoke_deploy.sh … 0.8.0
# Checks /health; that /v1/arranger/contract is mounted and PROTECTED (401/403
# without a token) — with SMOKE_BEARER_TOKEN, that the contract engine answers
# inside the running app with the expected CONTRACT_VERSION; and that the one
# public arranger route (share links) is mounted: a random token → 404.
set -euo pipefail
base="${1:?base URL, e.g. https://sas-gateway.fly.dev}"
expected="${2:-}"
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

curl -fsS "$base/health" >/dev/null && echo "ok  /health"

anon="$(code "$base/v1/arranger/contract")"
case "$anon" in 401|403) echo "ok  /v1/arranger/contract is protected ($anon without a token)";;
  *) echo "FAIL /v1/arranger/contract answered $anon without a token (expected 401/403)" >&2; exit 1;; esac

if [ -n "${SMOKE_BEARER_TOKEN:-}" ]; then
  body="$(curl -fsS -H "Authorization: Bearer $SMOKE_BEARER_TOKEN" "$base/v1/arranger/contract")" \
    || { echo "FAIL /v1/arranger/contract (503 = contract engine missing)" >&2; exit 1; }
  echo "ok  /v1/arranger/contract → $body"
  if [ -n "$expected" ]; then
    python3 -c 'import json,sys; v=json.loads(sys.argv[1])["contract_version"]; sys.exit(0 if v==sys.argv[2] else f"FAIL contract_version {v} != {sys.argv[2]}")' "$body" "$expected"
    echo "ok  contract_version == $expected"
  fi
else
  echo "--  engine version not checked (set SMOKE_BEARER_TOKEN; the Docker build already ran contract.mjs on the image's node)"
fi

random_token="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
share="$(code "$base/v1/arranger/share/$random_token")"
[ "$share" = "404" ] && echo "ok  /v1/arranger/share/{token} is mounted (a random token → 404)" \
  || { echo "FAIL /v1/arranger/share answered $share for a random token (expected 404)" >&2; exit 1; }
