# spawn-resume2 (resume held-risk replay, marker SPAWN-RESUME2-DONE)
Judge disposition_resume.go enters directly; wiring grafts into disposition_exec.go dispatch (resume branch + idempotent executed row), reconcile.go untouched (guard/streak/classify preserved). Kill switch BRIDGE_DISPOSITION_RESUME default off. Exactly one successor ticket, original non-terminal, streak not double-counted.
Red: undefined judgeDispositionResume build FAIL. Green: vet rc0, TestDisposition|TestGuard2|TestSpawnGuard|TestSpawnCanary ok. Existing not_implemented expectation updated to kill_switch_off.
