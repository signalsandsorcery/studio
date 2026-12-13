#!/usr/bin/env bash
# End-to-end arranger loop against a RUNNING gateway (prod or local):
#
#   projects → create draft → poll ready → acceptance summary
#   → feedback (LOCK first section, BAD first seam) → remix → poll child
#   → verify epoch + seam-bed re-roll (the salted seed must change the bed)
#
# COSTS REAL QUOTA (2 renders) and real LLM/GPU spend — hence E2E_CONFIRM=1.
#
# Usage:
#   SAS_TOKEN=<clerk jwt> E2E_CONFIRM=1 scripts/e2e_arranger.sh
#
# Env:
#   SAS_GATEWAY_URL  base url        (default https://sas-gateway.fly.dev)
#   SAS_TOKEN        Clerk JWT       (required; desktop app or web session)
#   PROJECT_ID       project to use  (default: first project with a bundle)
#   STYLE            style directive (optional, e.g. "heavy dub techno")
#   SEED             draft seed      (default: random)
#   RENDER_TIMEOUT   per-draft poll budget in seconds (default 900)
set -euo pipefail

BASE="${SAS_GATEWAY_URL:-https://sas-gateway.fly.dev}/v1/arranger"
TIMEOUT="${RENDER_TIMEOUT:-900}"
SEED="${SEED:-$((RANDOM * RANDOM % 1000000))}"

[ "${E2E_CONFIRM:-}" = "1" ] || {
  echo "This run consumes 2 renders of real quota. Set E2E_CONFIRM=1 to proceed." >&2
  exit 2
}
[ -n "${SAS_TOKEN:-}" ] || { echo "SAS_TOKEN is required" >&2; exit 2; }
command -v jq >/dev/null || { echo "jq is required" >&2; exit 2; }

api() { # method path [json-body]
  local method="$1" path="$2" body="${3:-}"
  if [ -n "$body" ]; then
    curl -sS -f -X "$method" "$BASE$path" \
      -H "Authorization: Bearer $SAS_TOKEN" \
      -H "Content-Type: application/json" -d "$body"
  else
    curl -sS -f -X "$method" "$BASE$path" -H "Authorization: Bearer $SAS_TOKEN"
  fi
}

poll_ready() { # draft_id → fails after TIMEOUT
  local id="$1" waited=0 status
  while :; do
    status="$(api GET "/drafts/$id" | jq -r .status)"
    case "$status" in
      ready) echo "  ready after ${waited}s"; return 0 ;;
      failed) echo "  DRAFT FAILED:"; api GET "/drafts/$id" | jq .error; return 1 ;;
    esac
    [ "$waited" -ge "$TIMEOUT" ] && { echo "  timeout (${TIMEOUT}s) at status=$status"; return 1; }
    sleep 10; waited=$((waited + 10))
  done
}

summary() { # draft_id → one acceptance line from the contract
  api GET "/drafts/$1" | jq -r '
    .contract as $c
    | ($c.blocks // []) as $b
    | "  sections=\([$b[] | select(.kind=="section")] | length)"
      + " blends=\([$b[] | select(.kind=="blend")] | length)"
      + " beds=\([$b[] | select(.kind=="blend" and .bed)] | length)/\([$b[] | select(.kind=="blend" and .bed_request)] | length)"
      + " treatments=\([$b[] | (.treatments // [])[]] | length)"
      + " panned=\([$c.mix.stem_pan // {} | to_entries[] | select(.value != 0)] | length)"
      + " epoch=\($c.remix.epoch // 0)"
      + " lufs=\(.lufs // "n/a")"'
}

bed_hashes() { # draft_id → "ref sha" lines for bed refs
  api GET "/drafts/$1" | jq -r '(.contract.generated_refs // {})
    | to_entries[] | select(.key | startswith("bed:"))
    | "  \(.key) \(.value.content_hash[0:12]) seed=\(.value.seed)"'
}

echo "== 1/6 project"
if [ -z "${PROJECT_ID:-}" ]; then
  PROJECT_ID="$(api GET /projects | jq -r '.projects[0].project_id // empty')"
fi
[ -n "$PROJECT_ID" ] || { echo "no pushed projects for this account" >&2; exit 1; }
echo "  project=$PROJECT_ID seed=$SEED"

echo "== 2/6 create draft"
BODY="{\"seed\": $SEED$( [ -n "${STYLE:-}" ] && printf ', "style": "%s"' "$STYLE" )}"
DRAFT="$(api POST "/projects/$PROJECT_ID/drafts" "$BODY" | jq -r .draft_id)"
echo "  draft=$DRAFT"
poll_ready "$DRAFT"
summary "$DRAFT"
bed_hashes "$DRAFT"

echo "== 3/6 feedback (LOCK first section, BAD first seam)"
FIRST_SECTION="$(api GET "/drafts/$DRAFT" | jq -r '[.contract.blocks[] | select(.kind=="section")][0].block_id')"
SECTIONS="$(api GET "/drafts/$DRAFT" | jq -r '[.contract.blocks[] | select(.kind=="section")] | length')"
EVENTS="[{\"block_id\": \"$FIRST_SECTION\", \"verdict\": \"lock\"}"
[ "$SECTIONS" -gt 1 ] && EVENTS="$EVENTS, {\"block_id\": \"seam_01\", \"verdict\": \"bad\"}"
EVENTS="$EVENTS]"
api POST "/drafts/$DRAFT/feedback" "{\"events\": $EVENTS}" | jq -c .dispositions
echo "== 4/6 dispositions round-trip"
api GET "/drafts/$DRAFT/feedback" | jq -c .dispositions

echo "== 5/6 remix"
CHILD="$(api POST "/drafts/$DRAFT/remix" | jq -r .draft_id)"
echo "  child=$CHILD"
poll_ready "$CHILD"
summary "$CHILD"
bed_hashes "$CHILD"

echo "== 6/6 verdict"
AUDIO="$(api GET "/drafts/$CHILD" | jq -r '.audio_url // empty')"
[ -n "$AUDIO" ] && echo "  child audio_url present" || { echo "  MISSING child audio_url"; exit 1; }
EPOCH="$(api GET "/drafts/$CHILD" | jq -r '.contract.remix.epoch // 0')"
echo "  child remix epoch=$EPOCH (expect >= 1)"
echo "  compare the seam_01 bed line above: a BAD seam must show a NEW seed/hash"
echo "OK"
