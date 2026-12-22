# Retention apply production lane (2026-12-23) — WIP checkpoint

- Lane/branch: `fix/retention-apply-prod-20261223`
- Marker: `RETENTION-APPLY-PROD-DONE` (not written yet)
- Repo: `bridge`; base `origin/main @ 3bd5903`
- Isolation dir: `/work/bridge-retention-20261223-60046a67`
- Executor host: `7dece4dca8f9` (not control plane `hcss-ecs-47d5`)

## 0. Gate0

- `/work/bridge` is a git repo; remote rewrites via
  `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof`
  for `https://github.com/` and `git@github.com:`; credential helper
  `!cred-git-helper`; no anonymous github.com access.
- `df -BG /work`: overlay 108G, Avail 106G (>=20G).
- Isolated clone used; shared `/work/bridge` untouched.
- MCP control-plane bash is blocked by lane toolset; native bash is the lease
  host. Production control-plane `~/.local/state/bridge`, `/etc/cron.d`,
  systemd state and Docker are not visible from this executor.

## 1. Status (WIP)

- Baseline retention tests on `origin/main` pass individually (disk retention
  19, cron install 12, wiring 4, apply gate 5, image 5, transcript 16).
- Implementing lane deliverables: session-git history byte cap, production
  apply/enable wrapper with df before/after evidence, escape/gate fixtures,
  real fixture smoke for transcript rotation + image delete.
- No production mutation was performed from this executor; production
  enable/apply remains keeper-executed on the control plane. Evidence and
  exact commands will be finalized in this report.

