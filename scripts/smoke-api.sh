#!/usr/bin/env bash
set -euo pipefail

API_URL="${API_URL:-http://127.0.0.1:8080}"
EMAIL="kepler-smoke-$(date +%s)-${RANDOM}@example.com"
PASSWORD="kepler-smoke-password"

command -v curl >/dev/null || { echo "curl is required" >&2; exit 1; }
command -v python3 >/dev/null || { echo "python3 is required" >&2; exit 1; }

field() {
  python3 -c 'import json,sys; print(json.load(sys.stdin)[sys.argv[1]])' "$1"
}

fail() {
  echo "smoke failed: $*" >&2
  exit 1
}

echo "Kepler API smoke test against $API_URL"

health="$(curl -fsS "$API_URL/health")"
[ "$(printf '%s' "$health" | field status)" = "ok" ] || fail "health is not ok: $health"

unauthorized="$(curl -s -o /dev/null -w '%{http_code}' "$API_URL/api/v1/projects")"
[ "$unauthorized" = "401" ] || fail "expected 401 without a token, got $unauthorized"

registered="$(curl -fsS -X POST "$API_URL/api/v1/auth/register" \
  -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}")"
token="$(printf '%s' "$registered" | field token)"
[ -n "$token" ] || fail "registration returned no token"

# The default agent exists for the organization that just registered, and the composer resolves to
# this id. The same call twice returns the same row; the CLI validation does not run for a row whose
# runtime is the control-plane role, and the row cannot be deleted.
orchestrator="$(curl -fsS "$API_URL/api/v1/agents/orchestrator" \
  -H "authorization: Bearer $token")"
orchestrator_id="$(printf '%s' "$orchestrator" | field id)"
[ "$(printf '%s' "$orchestrator" | field slug)" = "orchestrator" ] || fail "the default agent is not the orchestrator: $orchestrator"
[ -n "$(printf '%s' "$orchestrator" | field system_prompt)" ] || fail "the orchestrator has no system prompt"
[ "$(printf '%s' "$orchestrator" | field enabled)" = "True" ] || fail "the orchestrator should start enabled"

again="$(curl -fsS "$API_URL/api/v1/agents/orchestrator" \
  -H "authorization: Bearer $token")"
[ "$(printf '%s' "$again" | field id)" = "$orchestrator_id" ] || fail "the second read created another orchestrator"

patched="$(curl -fsS -X PATCH "$API_URL/api/v1/agents/$orchestrator_id" \
  -H "authorization: Bearer $token" \
  -H 'content-type: application/json' \
  -d '{"model":"claude-sonnet-5-5"}')"
[ "$(printf '%s' "$patched" | field model)" = "claude-sonnet-5-5" ] || fail "the orchestrator model is not editable: $patched"

delete_code="$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$API_URL/api/v1/agents/$orchestrator_id" \
  -H "authorization: Bearer $token")"
[ "$delete_code" = "403" ] || fail "expected 403 deleting the orchestrator, got $delete_code"

# The conversation is the control plane's: a turn is written, the answer is streamed, and the plan
# goes through the same validator the dispatcher uses. Without a configured model the endpoint says
# so (501) and keeps the message the owner wrote.
stream="$(mktemp)"
trap 'rm -f "$stream"' EXIT

send_code="$(curl -sS -N -o "$stream" -w '%{http_code}' -X POST "$API_URL/api/v1/agents/$orchestrator_id/messages" \
  -H "authorization: Bearer $token" \
  -H 'content-type: application/json' \
  -d '{"content":"Prepara il piano per greet."}')"

if [ -n "${KEPLER_MODEL_BASE_URL:-}" ]; then
  [ "$send_code" = "200" ] || fail "the messages endpoint answered $send_code: $(head -c 400 "$stream")"
  grep -q '^event: token' "$stream" || fail "no token event in the stream"
  grep -q '^event: done' "$stream" || fail "no done event in the stream"

  # The plan assertions need an answer this test controls. The fake model returns one fenced order,
  # then one that breaks a rule; a real model is proved by the tokens and the persisted turn only.
  if [ "${KEPLER_SMOKE_FAKE_MODEL:-}" = "1" ]; then
    grep -q '^event: plan' "$stream" || fail "no plan event in the stream"
    grep -q '"valid":true' "$stream" || fail "the fenced order did not validate: $(head -c 400 "$stream")"
    grep -q '"plan":true' "$stream" || fail "the done event does not report the plan"

    # An order that breaks a rule is shown as a plan and refused, not dispatched.
    broken="$(mktemp)"
    broken_code="$(curl -sS -N -o "$broken" -w '%{http_code}' -X POST "$API_URL/api/v1/agents/$orchestrator_id/messages" \
      -H "authorization: Bearer $token" \
      -H 'content-type: application/json' \
      -d '{"content":"Prepara il piano no-check per greet."}')"
    [ "$broken_code" = "200" ] || fail "the second turn answered $broken_code"
    grep -q '"valid":false' "$broken" || fail "an order without CHECK was accepted"
    grep -q '^event: plan' "$broken" || fail "an invalid order is not shown as a plan"
    rm -f "$broken"
  fi
else
  [ "$send_code" = "501" ] || fail "expected 501 without a model endpoint, got $send_code"
  grep -q 'not_configured' "$stream" || fail "the 501 does not name the missing configuration"
fi

history="$(curl -fsS "$API_URL/api/v1/agents/$orchestrator_id/messages" \
  -H "authorization: Bearer $token")"
printf '%s' "$history" | python3 -c '
import json, os, sys
turns = json.load(sys.stdin)
assert turns, "the thread is empty"
assert turns[0]["role"] == "user", turns[0]["role"]
assert turns[0]["content"] == "Prepara il piano per greet.", turns[0]["content"]
if os.environ.get("KEPLER_MODEL_BASE_URL"):
    assert len(turns) >= 2, turns
    answer = turns[1]["content"]
    assert answer.strip(), "the assistant turn is empty"
    assert turns[1]["role"] == "assistant", turns[1]["role"]
    if os.environ.get("KEPLER_SMOKE_FAKE_MODEL") == "1":
        assert "---" in answer, answer[:120]
else:
    assert len(turns) == 1, "the unanswered turn should be the only one"
'
if [ -n "${KEPLER_MODEL_BASE_URL:-}" ]; then
  # The semantic events survive the stream: a reopened thread can show the plan it produced.
  turn_id="$(printf '%s' "$history" | python3 -c 'import json,sys; print(json.load(sys.stdin)[1]["id"])')"
  events="$(curl -fsS "$API_URL/api/v1/agents/$orchestrator_id/messages/$turn_id/events" \
    -H "authorization: Bearer $token")"
  printf '%s' "$events" | python3 -c '
import json, os, sys
events = json.load(sys.stdin)
kinds = [event["kind"] for event in events]
assert "done" in kinds, kinds
if os.environ.get("KEPLER_SMOKE_FAKE_MODEL") == "1":
    assert "plan" in kinds, kinds
'
fi

project="$(curl -fsS -X POST "$API_URL/api/v1/projects" \
  -H "authorization: Bearer $token" \
  -H 'content-type: application/json' \
  -d '{"name":"Smoke project"}')"
project_id="$(printf '%s' "$project" | field id)"

run="$(curl -fsS -X POST "$API_URL/api/v1/runs" \
  -H "authorization: Bearer $token" \
  -H 'content-type: application/json' \
  -d "{\"project_id\":\"$project_id\",\"goal\":\"Prove the control plane end to end\"}")"
run_id="$(printf '%s' "$run" | field id)"

task="$(curl -fsS -X POST "$API_URL/api/v1/runs/$run_id/tasks" \
  -H "authorization: Bearer $token" \
  -H 'content-type: application/json' \
  -d '{"agent":"backend","title":"Validate the payload","acceptance_criteria":"Invalid input returns 422"}')"
task_status="$(printf '%s' "$task" | field status)"
[ "$task_status" = "pending" ] || fail "new task should be pending, got $task_status"

tree="$(curl -fsS "$API_URL/api/v1/projects/$project_id/tree" \
  -H "authorization: Bearer $token")"
printf '%s' "$tree" | python3 -c '
import json, sys
tree = json.load(sys.stdin)
runs = tree.get("runs", [])
tasks = [task for run in runs for group in run.get("agents", []) for task in group.get("tasks", [])]
assert len(runs) == 1, f"expected 1 run, got {len(runs)}"
assert len(tasks) == 1, f"expected 1 task, got {len(tasks)}"
assert tasks[0]["status"] == "pending", tasks[0]["status"]
'

echo "smoke ok: account, project, run, task and tree are live"
