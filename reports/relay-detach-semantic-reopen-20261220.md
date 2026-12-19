# relay detachBackend 语义重开核查（20261220）

状态：CHECKPOINT（待最终先失败验收/真实冒烟原文；尚未写完成标记）

## Gate0 / 隔离环境

- control_host reported by workspace_info: `hcss-ecs-47d5`
- local `hostname` is 12-hex only; positively verified `/work` exists, `/work/bridge` is a git work tree (`git rev-parse --is-inside-work-tree` = `true`).
- `df -h /work`: 106G available (>=20G).
- isolated clone: `/work/bridge-detach-1797715051` (not shared checkout).
- session dir: `/tmp/lane-bridge-detach-1797715051/`.
- clone remote uses broker URL; existing `insteadOf` rewrites present.

## Semantic conflict surface (6359 `2886565` vs beta/main)

- source fix `28865652552a8a7a9d128b2aede4da7967abd740` (`relay: drain in-flight streams when hot-reload removes a backend`) modifies `internal/relay/relay.go` and adds `internal/relay/relay_detach_stream_test.go`.
- current `origin/beta` (`08aee0b`) and `origin/main` (`b2ae06c`) contain independent equivalent implementation from `c1f9349` (ancestor of beta), plus existing regression `internal/relay/relay_backend_removed_drain_test.go::TestBackendRemovedDrainsActiveTunnel`.
- relay.go blob sha256 is identical on current main and beta: `27290d6cc136380426cb1346243f8de80ceeaad4e1befcf0ade6d8758670ffdb`.
- direct `git merge-tree --write-tree origin/beta 2886565...` conflicts in `internal/relay/relay.go` (same hunk); therefore do not merge 6359 verbatim on beta.
- historical main `7d80b3e` still had pre-fix `detachBackend -> closeDetached(ag, "backend-removed")`; current main `b2ae06c` has the drain code. This explains why an earlier beta-only equivalence verdict needed reopening when production main still lagged.
- Preliminary verdict: current beta/main are semantically fixed; 6359 is superseded by beta's in-lock detached/retiring drain (which also avoids the unlock window in the standalone patch). Pending first-fail baseline + current pass + real relay/serve smoke.
