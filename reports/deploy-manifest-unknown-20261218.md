# DEPLOY-MANIFEST-UNKNOWN-20261218 — 续跑核验（已合入 no-op 结算）

- Lane：`fix/deploy-manifest-unknown-20261218`
- Marker：`DEPLOY-MANIFEST-UNKNOWN-20261218-DONE`
- 目标仓库：`stickland1101/bridge`（隔离 clone `/work/manunk-iso-e30cf6e2`）
- 结论：目标修复此前已完成并合入 `beta`；本轮为**已合入 no-op 核验**，未重复开发、未重复合入 `beta`、未推 `main`、未删分支。

## Gate0 与隔离环境

- `hostname=3f4bbb4befb2`（不等于 `hcss-ecs-47d5`）；`/work` 存在；`/work/bridge` checkout 存在。
- `git remote -v` 指向 `code.stickland.top` broker；`git config --global --list` 含 `url.*.insteadOf` GitHub -> broker rewrite：核验通过（未回显密钥）。
- `df -h /work` 可用 `106G`（>=20G）。
- 隔离 clone：`/work/manunk-iso-e30cf6e2`；会话临时目录：`/tmp/lane-manunk/`。未修改共享 checkout `/work/bridge`。

## 已合入 no-op 证据

续跑起始 `ls-remote origin`：

```
873370f6432e4a82419e0d09d75707dc02d92a1e	refs/heads/beta
ccbcf7ac517be435c10162679f9a9ba6a6ec382a	refs/heads/fix/deploy-manifest-unknown-20261218
```

目标修复提交链：

```
30358ad test(deploy-manifest): add schema/precheck acceptance tests (red before implementation)
8ff66db feat(deploy): manifest schema and read-only precheck (MANIFEST-SCHEMA-DONE)
ccbcf7a fix(deploymanifest): accept UNKNOWN and park precheck tri-state (DEPLOY-MANIFEST-UNKNOWN-DONE)
```

合入核验：

```
$ git merge-base --is-ancestor origin/fix/deploy-manifest-unknown-20261218 origin/beta
rc=0
$ git log --oneline origin/beta..origin/fix/deploy-manifest-unknown-20261218
（空）
$ git log --oneline ccbcf7a --not origin/beta
（空）
$ git log -1 --format='%H %s' 3234434
32344344b3a3df97a59a2eda95620e2577d11a48 Merge remote-tracking branch 'origin/fix/deploy-manifest-unknown-20261218' into beta
$ git log --oneline 3234434..origin/beta -- internal/deploymanifest cmd/deploy-manifest
（空；合入后模块无后续变更）
$ git diff --stat ccbcf7a origin/beta -- internal/deploymanifest cmd/deploy-manifest
（空）
```

合并批次报告 `reports/merge-bridge-batch-f-20261218.md` 亦记录：
`| fix/deploy-manifest-unknown-20261218 | ccbcf7a | 已合入 3234434 | --no-ff 无冲突 |`。

因此不重复合 `beta`；本轮仅在自有分支补结算报告并推送。

## 测试

在 `origin/beta`（`873370f`）隔离 clone 实跑：

```
$ go test -count=1 ./internal/deploymanifest ./cmd/deploy-manifest
ok  	github.com/stickland1101/bridge/internal/deploymanifest	0.094s
?   	github.com/stickland1101/bridge/cmd/deploy-manifest	[no test files]
rc=0
```

关键用例 `TestSchemaAcceptsUnknownAndPrecheckParks`、`TestPrecheckCLIExitCodes`、`TestSchemaRejectsOldAndBadJSON` 全部 PASS（10 个测试函数均 PASS）。

## 冒烟

模块：`internal/deploymanifest` + `cmd/deploy-manifest`（真实构建并运行 CLI，坏 fixture 三态）。

命令（隔离目录 `/tmp/lane-manunk`，fixture 使用测试占位值，不落真实密钥）：

```
$ go build -o /tmp/lane-manunk/bin/deploy-manifest ./cmd/deploy-manifest
$ deploy-manifest build --out .../manifest.json --observe-dir .../obs --release-id rel-smoke-01 --created-at 2026-12-17T23:10:00Z --known-good rel-prev --rollback-json '{"previous_release_id":"rel-prev"}'
$ deploy-manifest validate --manifest .../manifest.json
$ deploy-manifest precheck --manifest .../manifest.json --observe-dir .../obs
$ (drift local_bin) deploy-manifest precheck ...
$ (remove colab_harness) deploy-manifest precheck ... --json
$ deploy-manifest validate --manifest .../manifest-unknown.json
$ deploy-manifest precheck --manifest .../manifest-unknown.json --observe-dir .../obs
```

结果原文（脱敏，含 rc）：

- build：`MANIFEST_BUILT release_id=rel-smoke-01 path=/tmp/lane-manunk/smoke/manifest.json`，`rc=0`
- validate good：`MANIFEST_VALID release_id=rel-smoke-01`，`rc=0`
- precheck PASS：`PRECHECK PASS release_id=rel-smoke-01`（5 组件 + 2 config 均 PASS），`rc=0`
- 坏 fixture 漂移（改写 `local_bin`）：`PRECHECK FAIL release_id=rel-smoke-01`，`FAIL local_bin ... reason=sha256 mismatch`，`rc=1`
- 坏 fixture 缺件（删除 `colab_harness`）：JSON `"status": "UNKNOWN"`，`"name": "colab_harness"` `"state": "UNKNOWN"` `"reason": "component artifact missing"`，`rc=2`
- schema 接受 UNKNOWN 字段：`MANIFEST_VALID release_id=rel-smoke-01`，`validate_rc=0`
- UNKNOWN 期望值停放不 PASS：`PRECHECK UNKNOWN release_id=rel-smoke-01`；`UNKNOWN acp_remote ... reason=expected version/tag UNKNOWN; expected sha256 UNKNOWN`；`UNKNOWN config:BRIDGE_TOKEN ... reason=expected source UNKNOWN; expected hash UNKNOWN`，`precheck_rc=2`

结论：schema 接受 `UNKNOWN`，precheck 三态为 `PASS rc=0 / FAIL rc=1 / UNKNOWN rc=2`，UNKNOWN 停放且绝不当 PASS。

## 新问题

无。
