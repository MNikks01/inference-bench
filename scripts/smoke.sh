#!/usr/bin/env bash
# Smoke test a deployed stack: health, readiness, public reads, and (with an API key) the main flow end to end:
# create a prompt set, start a run against a provider/model, wait for the worker, check the report, and an idempotent retry.
# Usage: scripts/smoke.sh <base-url> [api-key] [provider/model]
set -euo pipefail
BASE="${1:?usage: smoke.sh <base-url> [api-key] [provider/model]}"
KEY="${2:-}"
TARGET="${3:-mock/mock-fast}"
fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
field() { sed -n "s/.*\"$1\":\([0-9][0-9]*\).*/\1/p"; }

[ "$(status "$BASE/healthz")" = 200 ] || fail "healthz"
[ "$(status "$BASE/readyz")" = 200 ] || fail "readyz"
curl -sf "$BASE/public/runs" | grep -q '"runs"' || fail "public runs"

if [ -n "$KEY" ]; then
  AUTH=(-H "authorization: Bearer $KEY" -H "content-type: application/json")
  SET=$(curl -sf -X POST "$BASE/v1/prompt-sets" "${AUTH[@]}" \
    -d '{"name":"smoke","prompts":[{"input":"What is the capital of France?","reference":"Paris"},{"input":"Say hello"}]}' | field id)
  [ -n "$SET" ] || fail "create prompt set"
  BODY="{\"promptSetId\":$SET,\"targets\":[{\"provider\":\"${TARGET%%/*}\",\"model\":\"${TARGET#*/}\"}],\"public\":true}"
  IDEM="smoke-$RANDOM-$RANDOM"
  RUN=$(curl -sf -X POST "$BASE/v1/runs" "${AUTH[@]}" -H "idempotency-key: $IDEM" -d "$BODY" | field id)
  [ -n "$RUN" ] || fail "start run"
  AGAIN=$(curl -sf -X POST "$BASE/v1/runs" "${AUTH[@]}" -H "idempotency-key: $IDEM" -d "$BODY" | field id)
  [ "$AGAIN" = "$RUN" ] || fail "idempotent retry started a second run"
  for _ in $(seq 1 60); do
    curl -sf "$BASE/public/runs/$RUN" | grep -q '"status":"done"' && break
    sleep 1
  done
  REPORT=$(curl -sf "$BASE/public/runs/$RUN")
  echo "$REPORT" | grep -q '"status":"done"' || fail "run $RUN did not finish: $REPORT"
  echo "$REPORT" | grep -q '"succeeded":2' || fail "run $RUN calls did not succeed: $REPORT"
  echo "$REPORT" | grep -q '"latencyP95Ms":[0-9]' || fail "run $RUN has no latency: $REPORT"
fi
echo "smoke ok: $BASE"
