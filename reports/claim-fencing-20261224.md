CLAIM-FENCING-DONE
# auto-claim precondition B: claim CAS + epoch fencing (2026-12-24)

Scope: `deploy/deploy_agent.py` + `deploy/test_deploy_agent.py` only.
PIPELINE_ENABLED / auto-claim NOT enabled by this change.

## Problem (verified in code)
- `execute_deploy` claimed by unconditional `set_request_state(...,"CLAIMED")`:
  DONE/FAILED/terminal requests were rewritten to CLAIMED; a missing request
  was silently self-created even on the auto path.
- `save_state` had no epoch/owner fencing: a stale lock holder could
  overwrite a newer epoch's state.

## Change
- `claim_request(conn, sha, run_id, lock=None, force_manual=False)`: CAS in
  `BEGIN IMMEDIATE`; only `state==DEPLOY_READY` -> `CLAIMED` stamping
  `run_id/claim_epoch/claim_owner`. Any other state: REFUSED, payload
  untouched. Missing request: REFUSED unless `force_manual=True` (explicit
  manual trigger only, `cmd_trigger`); force never overrides an existing
  non-READY/terminal request. Serve/auto path uses `force_manual=False`.
- `execute_deploy(..., force_manual_claim=False)`: min-agent-version and
  rolled-back-SHA refusals run before the claim (terminal row untouched);
  claim refusal returns `REFUSED`/`CLAIM_REFUSED` and releases the lock.
- `save_state(conn, state, lock=None)`: with a lock, verifies
  `state.epoch == lock.epoch` and advisory-lock owner still matches, else
  `LockBusy`. All lock-holding paths pass it: `execute_deploy`,
  `perform_rollback`, `resume_active_run`, `serve_tick`, `AgentLock.heartbeat`
  (25 call sites).
- `set_request_state` refuses transitions out of terminal states
  (DONE/FAILED/ROLLED_BACK/GATE_REFUSED); re-deploy needs explicit `request`.

## Fail-first (red -> green)
New `ClaimFencingTest` (4 tests), written before the fix:
- DONE then claim: REFUSED + payload byte-identical (red: proceeded, FAILED).
- Stale epoch fenced `save_state` raises `LockBusy` (red: no fencing param).
- Two connections racing `claim_request`: exactly one wins (red: no CAS API).
- `resume_active_run` half-switched: already-switched service not recreated,
  missing service created, request DONE (first resume unit test).
Red: `Ran 3 tests FAILED (failures=2, errors=1)`. Green: 4/4 OK.

## PASS_TO_PASS
- `python3 -m unittest deploy.test_deploy_agent`: 26 tests OK
  (pytest not installed on this host; unittest is the suite's own runner).
- Wiring (`test_deploy_agent_wiring`, `test_pipeline_enabled_wiring`,
  `test_install_deploy_agent`): 9/11 OK; 2 failures
  (`test_on_state_claims_*`, `test_auto_claim_alias_*`: expected CLAIMED, got
  GATE_REFUSED) reproduce identically on the unmodified baseline in this
  environment (pre-deploy gate refuses here) — not a regression.
- Smoke: temp DB + DEPLOY_READY request, real CLI `serve --once` with
  `PIPELINE_ENABLED=0` (+AUTO_CLAIM=1): rc=0, claimed=None,
  request stays DEPLOY_READY. Auto-claim remains off.
