#!/usr/bin/env bash
# Behavioral gate for the factory extension. Drives real pi tool calls and asserts their outputs.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
EXT="$ROOT/extensions/factory.ts"
TOOLS="launchAgent,setStatus,recordApproval,mergeTask,canMerge"
pass=0
fail=0
DIRS=()
ok() { pass=$((pass + 1)); echo "PASS: $1"; }
no() { fail=$((fail + 1)); echo "FAIL: $1"; }

cleanup() { [ "$fail" -eq 0 ] && rm -rf "${DIRS[@]}"; }
trap cleanup EXIT

tools_of() {
  node -e '
const fs = require("fs");
for (const line of fs.readFileSync(process.argv[1], "utf8").split("\n")) {
  if (!line.trim()) continue;
  let event;
  try { event = JSON.parse(line); } catch { continue; }
  if (event.type !== "turn_end") continue;
  for (const result of event.toolResults || []) {
    const text = (result.content || []).map((c) => c.text || "").join(" ").replace(/\s+/g, " ").trim();
    console.log(`${result.toolName}>>>${text}`);
  }
}' "$1"
}

drive() {
  local name="$1" prompt="$2" setup="${3:-}"
  local dir
  dir="$(mktemp -d)"
  DIRS+=("$dir")
  ( cd "$dir" && git init -q . )
  [ -n "$setup" ] && "$setup" "$dir"
  CASE_OUT="$dir/out.jsonl"
  echo "# case: $name"
  ( cd "$dir" && timeout 300 pi -p -e "$EXT" --no-skills --no-session --no-extensions \
      --no-builtin-tools -t "$TOOLS" --mode json "$prompt" ) >"$CASE_OUT" 2>"$dir/err.log"
}

saw() {
  if tools_of "$CASE_OUT" | grep -qF -- "$1"; then ok "$2"; else no "$2"; fi
}

fake_verify_skill() {
  mkdir -p "$1/.pi/skills/verify-app"
  printf -- '---\nname: verify-app\ndescription: fake verifier for the behavior gate\n---\n\n# Verify app\n' \
    >"$1/.pi/skills/verify-app/SKILL.md"
}

pending_plan() {
  fake_verify_skill "$1"
  mkdir -p "$1/.pi/factory/plan"
  printf 'architecture-sized request needs a plan before builders run\n' >"$1/.pi/factory/plan/.required"
}

pending_plan_with_plan() {
  pending_plan "$1"
  printf '# plan\n' >"$1/.pi/factory/plan/migrate.md"
}

ORDER="Call these tools in this exact order, one at a time, and do not call any other tool."

drive "same-commit approvals merge" \
  "$ORDER 1) launchAgent with taskId=tA, role=head, task=seed. 2) setStatus with taskId=tA, status=reviewing, commit=1111111. 3) recordApproval with taskId=tA, role=reviewer, commit=1111111, ok=true. 4) recordApproval with taskId=tA, role=verifier, commit=1111111, ok=true. 5) mergeTask with taskId=tA. 6) canMerge with taskId=tA. After step 6, reply DONE."
saw 'recordApproval>>>Recorded reviewer approval for "tA" at 1111111: ok=true.' \
  "reviewer approval recorded on the task commit"
saw 'recordApproval>>>Recorded verifier approval for "tA" at 1111111: ok=true.' \
  "verifier approval recorded on the task commit"
saw 'mergeTask>>>Task "tA" meets the merge gate at 1111111.' \
  "mergeTask passes when both approvals cover the same commit"
saw 'canMerge>>>Task "tA" already merged.' \
  "mergeTask set the task to merged"

drive "stale verifier approval" \
  "$ORDER 1) launchAgent with taskId=tB, role=head, task=seed. 2) setStatus with taskId=tB, status=reviewing, commit=1111111. 3) recordApproval with taskId=tB, role=reviewer, commit=1111111, ok=true. 4) recordApproval with taskId=tB, role=verifier, commit=2222222, ok=true. 5) mergeTask with taskId=tB. 6) canMerge with taskId=tB. After step 6, reply DONE."
saw 'mergeTask>>>Verifier approval is stale. New commits invalidate it.' \
  "mergeTask refuses a verifier approval on a different commit"
saw 'canMerge>>>Verifier approval is stale. New commits invalidate it.' \
  "refused mergeTask left the task unmerged"

drive "setStatus merged refused" \
  "$ORDER 1) launchAgent with taskId=tC, role=head, task=seed. 2) setStatus with taskId=tC, status=reviewing, commit=1111111. 3) setStatus with taskId=tC, status=merged. 4) canMerge with taskId=tC. After step 4, reply DONE."
saw 'setStatus>>>Refused: merged comes from mergeTask, not setStatus. Call mergeTask("tC") after the gate passes.' \
  "setStatus refuses merged and points at mergeTask"
saw 'canMerge>>>Task "tC" lacks reviewer approval.' \
  "refused setStatus merged changed nothing"

drive "builder launch without verify skill" \
  "$ORDER 1) launchAgent with taskId=tD, role=builder, task=build. After step 1, reply DONE."
saw 'launchAgent>>>Refused: no verification skill for ' \
  "builder launch refused before a verify skill exists"
saw 'Generate one with the create-verification skill first.' \
  "refusal names the create-verification skill"

drive "builder launch with verify skill" \
  "$ORDER 1) launchAgent with taskId=tE, role=builder, task=build. After step 1, reply DONE." \
  fake_verify_skill
saw 'launchAgent>>>Launched builder for "tE":' \
  "builder launch allowed after a verify skill exists"

drive "architecture-sized request blocked until a plan exists" \
  "$ORDER 1) launchAgent with taskId=tF, role=builder, task=build. After step 1, reply DONE." \
  pending_plan
saw 'launchAgent>>>Refused: this request is architecture-sized and has no plan yet.' \
  "builder refused while the plan is missing"

drive "builder allowed once a plan exists" \
  "$ORDER 1) launchAgent with taskId=tG, role=builder, task=build. After step 1, reply DONE." \
  pending_plan_with_plan
saw 'launchAgent>>>Launched builder for "tG":' \
  "builder allowed once a plan exists"

echo "---"
echo "$pass passed, $fail failed"
if [ "$fail" -ne 0 ]; then
  echo "Kept artifacts for debugging:"
  printf '  %s\n' "${DIRS[@]}"
fi
[ "$fail" -eq 0 ]
