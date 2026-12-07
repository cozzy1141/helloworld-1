# ACP Error-Path False-Close Fix — Merge Report

- Task: bridge acp-remote error-path false-close fix, merge-only (no deploy/package/release)
- Dispatch backend: pi-remote (this session); no sub-dispatch used
- Explicit remote: https://github.com/stickland1101/bridge.git (not inferred from lease file)
- Prerequisite main (expected): ba61d6983247dfff6069892ece980d22271b15d3
- Candidate: fix/acp-errorpath-falseclose-20261207 @ 6e18641a2b096d205c7800f6e4ad8a1e06a0b46b
- Candidate scope: 3 files, +421/-9 (turnretry.go, errorpath_falseclose_test.go, fix report)
- Verify evidence: verify/acp-errorpath-falseclose-step6-20261207 @ 838ab2f65b801ec91c5ac9a3412e6461f41b29ab
- Verify report: reports/acp-errorpath-falseclose-step6-20261207.md (V1 baseline 3/3 FAIL -> candidate 3/3 PASS; V4 vet/test rc=0 symdiff=0; V5 trial merge rc=0 zero conflicts)
- Merge branch: merge/acp-errorpath-falseclose-20261207 (cut from prerequisite main)
- Report: reports/acp-errorpath-falseclose-merge-20261207.md (segmented, each <=40 lines, readback after each push)
- Completion marker: ACP-ERRORPATH-MERGE-DONE

## Gate0 — self-attestation (before any other action)
- mkdir -p ~/.config/git; cp /work/credstage/.git-credentials ~/.config/git/credentials; chmod 600; git config --global credential.helper store
- GIT_TERMINAL_PROMPT=0 git ls-remote <explicit remote> main -> ba61d6983247dfff6069892ece980d22271b15d3 (rc=0, MATCH)
- GIT_TERMINAL_PROMPT=0 git ls-remote <explicit remote> candidate -> 6e18641a2b096d205c7800f6e4ad8a1e06a0b46b (rc=0, MATCH)
- GIT_TERMINAL_PROMPT=0 git ls-remote <explicit remote> verify branch -> 838ab2f65b801ec91c5ac9a3412e6461f41b29ab (rc=0, MATCH)
- No main drift at Gate0; prerequisite main used as given.
- HOME=/tmp; credentials stored at /tmp/.config/git/credentials mode 600. Credential values never printed, never in report or commit.
- Gate0 = PASS.
