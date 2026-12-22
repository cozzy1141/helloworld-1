#!/usr/bin/env bash
# Acceptance smoke for the merge-delete-branch next cut (7842).
#
# Real bridge binary, real git, real bare remote, no network and no broker
# credentials. It reproduces the rebased-source shape, proves cleanup refuses
# before the ancestry parent is preserved, then proves preserve -> reconcile ->
# cleanup -> reconcile is green and that protected refs are never deleted.
set -uo pipefail

ROOT=$(mktemp -d)
trap 'rm -rf "$ROOT"' EXIT
REMOTE=$ROOT/remote.git
WORK=$ROOT/work
BRIDGE=${BRIDGE_BIN:-$ROOT/bridge}

if [ -z "${BRIDGE_BIN:-}" ]; then
  echo "\$ go build -o $BRIDGE ./cmd/bridge"
  go build -o "$BRIDGE" ./cmd/bridge || { echo "rc=$?"; exit 1; }
  echo "rc=0"
fi

git init --bare -q "$REMOTE"
git init -q "$WORK"
cd "$WORK" || exit 1
git config user.name "smoke-test"
git config user.email "smoke@example.invalid"
git remote add origin "$REMOTE"

echo base > base.txt
git add base.txt && git commit -q -m base
git branch -M main
git push -q origin main

git checkout -q -b beta main
echo beta > beta.txt
git add beta.txt && git commit -q -m "beta base"
git push -q origin beta

git checkout -q -b fix/rebased main
echo r1 > r1.txt
git add r1.txt && git commit -q -m R1
echo r2 > r2.txt
git add r2.txt && git commit -q -m R2
git push -q origin fix/rebased
ORIGINAL=$(git rev-parse HEAD)

git rebase -q beta
REWRITTEN=$(git rev-parse HEAD)
git checkout -q beta
git merge -q --no-ff -m "merge rebased source" fix/rebased
git push -q origin beta

FAIL=0
run() {
  echo "\$ $*"
  "$@"
  local rc=$?
  echo "rc=$rc"
  return $rc
}
check() {
  local want=$1 got=$2 what=$3
  if [ "$got" -ne "$want" ]; then
    echo "ASSERT FAIL: $what rc=$got want=$want"
    FAIL=1
  else
    echo "ASSERT OK: $what rc=$got"
  fi
}
RECORD=$ROOT/ledger/preserve.jsonl

run "$BRIDGE" branch cleanup -dir "$WORK" -source fix/rebased -merged-into beta
check 2 $? "cleanup refuses before ancestry preserve"

run "$BRIDGE" branch preserve -dir "$WORK" -source fix/rebased -merged-into beta \
  -rewritten-head "$REWRITTEN" -record "$RECORD"
check 0 $? "preserve plan"

run "$BRIDGE" branch preserve -dir "$WORK" -source fix/rebased -merged-into beta \
  -rewritten-head "$REWRITTEN" -record "$RECORD" -apply
check 0 $? "preserve apply"

run "$BRIDGE" branch reconcile -dir "$WORK" -record "$RECORD"
check 0 $? "reconcile sees deletable"

run "$BRIDGE" branch cleanup -dir "$WORK" -source fix/rebased -merged-into beta
check 0 $? "cleanup deletes after ancestry preserve"

run "$BRIDGE" branch reconcile -dir "$WORK" -record "$RECORD"
check 0 $? "reconcile sees resolved"

BETA_BEFORE=$(git ls-remote --heads origin refs/heads/beta | awk '{print $1}')
run "$BRIDGE" branch cleanup -dir "$WORK" -source beta -merged-into beta
check 2 $? "protected beta is refused"
BETA_AFTER=$(git ls-remote --heads origin refs/heads/beta | awk '{print $1}')
if [ "$BETA_BEFORE" = "$BETA_AFTER" ] && [ -n "$BETA_AFTER" ]; then
  echo "ASSERT OK: protected beta unchanged $BETA_AFTER"
else
  echo "ASSERT FAIL: protected beta moved $BETA_BEFORE -> $BETA_AFTER"
  FAIL=1
fi

if [ "$FAIL" -ne 0 ]; then
  echo "SMOKE RESULT: FAIL"
  exit 1
fi
echo "SMOKE RESULT: PASS"
