# OA-VERIFY57-DONE — capability-snapshot 校验契约覆盖结算

- **Lane**: `fix/oa-verify57-20261223` · marker `OA-VERIFY57-DONE` · repo `one-agent`
- **Branch**: `fix/oa-verify57-20261223`（从 `main@88aca4d` 切出；只推本 fix 支，未推 `main`/`beta`，未删分支）
- **Baseline**: `main = 88aca4dcee33c28e2fc1761f135926958a6f29ee`
- **Isolation**: `/work/oa-verify57`（独立 worktree）；会话专属 `/tmp/oa-verify57`
- **Status**: **已结算待合**（合并后才算完成）
- **Result**: 发现并修复 `capability-snapshot` 持久化校验过宽的问题；新增 8 条聚焦回归；相关 host 测试与类型门通过。

## 0. Gate0 正面条件

| 检查 | 实际结果 | 判定 |
|---|---|---|
| 租约宿主 | `BRIDGE_CRED_LEASE=lease-cred-one-agent-20261216`；`BRIDGE_CRED_LANE`/`BRIDGE_TRACE_ID`/`BRIDGE_TASK_ID` 均为 `ceb7b1f3`；token 未读取/未回显 | PASS |
| 主机名 | `315e659a99f1`（12 位 hex） | 仅记录，**不单独作沙箱证明** |
| `/work/one-agent` 是 git 仓 | `git rev-parse --is-inside-work-tree` = `true` | PASS |
| remote 经 `insteadOf` 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git`；`insteadOf` 覆盖 `https://github.com/`、`git@github.com:`、`https://cnb.cool/`、`git@cnb.cool:` | PASS |
| `df >= 20G` | `overlay 108G ... 106G 可用` | PASS |
| 隔离 | 独立 worktree `/work/oa-verify57` + 会话专属 `/tmp/oa-verify57`；未共享 checkout | PASS |
| 凭据 | 由 capability broker 注入；未进入日志、报告或提交 | PASS |

原始输出：`evidence/gate0.txt`。

> 迁移说明：上一 turn 因网关错误/会话迁移中断，快照不保留隔离目录的 `.git`。恢复包 manifest 显示 `head=88aca4d`、`dirty=false`、`diff_bytes=0`，没有已提交工作丢失；已在 `/work/oa-verify57` 从 `main@88aca4d` 重建 worktree 与分支，并重跑依赖安装与验证。

## 1. 登记面清单（verify 系列覆盖登记）

先按已合并报告与已拉取的 in-flight verify 分支报告去重：

| 表面 | 现有覆盖 | 本 lane 处理 |
|---|---|---|
| 256 模型计数 | `reports/oa-modelsdev-snapshot-20261222.md` 结论：仓内无与 256 对应的模型计数来源，属 UNKNOWN；模型选择行数随快照增长（`model_picker_clip_v2` 注释），drift3 实测 total `280/279` | 不是独立可验面；不重复认领 |
| 金库 / 入口 / 模型列表 | `fix/oa-verify54-r2-20261222`（真冒烟 19/19） | 已覆盖，跳过 |
| 窄屏 | verify29 / verify34 / verify11、`reports/oa-narrow-verify-20261221`、`oa-narrow3b` | 已覆盖，跳过 |
| clipboard | `fix/oa-verify47-20261222` | 已覆盖，跳过 |
| global search snippet | `fix/oa-verify48-20261222` | 已覆盖，跳过 |
| session-tree metadata | `fix/oa-verify49-20261222` | 已覆盖，跳过 |
| TaskPanel / 任务账本 | `reports/oa-verify50-task-ledger-20261222` | 已覆盖，跳过 |
| DiffPreview / CronPanel | verify51、verify52、verify53 系列 | 已覆盖/在途，跳过 |
| right-panel close preference | `fix/oa-verify55-r2-20261222` | 已覆盖，跳过 |
| async capability-snapshot storage | `fix/oa-verify56-20261222` | 已覆盖，跳过 |
| **capability-snapshot 校验/差分/持久化** | 仅 `tests/fixtures/oa-browser-evidence` 固定旧提交（sha256 `ae00b7…`）的历史副本；当前 `src/execution/capability-snapshot.ts` 无直接测试 | **本 lane 选择** |

选面理由：当前模块在 `takeCapabilitySnapshot` → `diffSnapshots` → `isCapabilitySnapshot` → `saveSnapshot`/`loadSnapshot` 链路上零直接覆盖，且 `snapshot-storage-async.ts` 复用同一校验器，校验边界值得真调用验证。

## 2. 本 lane 改动

- `src/execution/capability-snapshot.ts`
  - `isValidEntry` 现在强制 `source === CAPABILITY_SOURCES[capability]`；
  - 强制 `available` 不带 reason、`degraded`/`unsupported` 必须带 reason、`unsupported` 不得带 version；
  - 删除因此不再使用的 `isSource` 与 `SOURCES`。
- `tests/oa_verify57_capability_snapshot_20261223.test.ts`（8 条）
- `tests/run_oa_verify57_capability_snapshot_20261223.sh`（tsc emit → `node --test`）

未改 `public/`、`worker/`、bundle、依赖锁或 wrangler 配置。

## 3. 先红：修复前的真实失败

```console
$ OUT=/tmp/oa-verify57/capability-snapshot/build/red bash tests/run_oa_verify57_capability_snapshot_20261223.sh
...
not ok 6 - save: refuses a snapshot that does not validate
  error: 'Missing expected exception.'
not ok 7 - validation: capability ownership, status/reason/version consistency are enforced
  error: 'source contradicts capability ownership'
  true !== false
1..8
# tests 8
# pass 6
# fail 2
FOCUSED_RED_RC=1
```

根因：`isValidEntry` 只校验字段类型与 `supported === (status !== "unsupported")`，不校验 `source` 与能力归属、status 与 reason/version 的语义组合。因此被篡改或陈旧的持久化快照仍能通过 `loadSnapshot`。

> 红跑时 harness 仍按全 `src` emit；因宿主高负载，之后把 emit 范围收窄到本测试实际 import 的 `capability-snapshot.ts` + `host-bridge.ts`，测试文件未变。

## 4. 修复后：聚焦回归

```console
$ OUT=/tmp/oa-verify57/cap-snap-green3 bash tests/run_oa_verify57_capability_snapshot_20261223.sh
ok 1 - take: absent health is an explicit unsupported snapshot, never a silent success
ok 2 - take: health status/reason/version are normalized and native.process stays refused
ok 3 - take: output always satisfies the persisted-snapshot validator
ok 4 - diff: added / removed / version_changed are emitted in capability order
ok 5 - save/load: roundtrip, absent, malformed JSON and wrong schema all fail closed
ok 6 - save: refuses a snapshot that does not validate
ok 7 - validation: capability ownership, status/reason/version consistency are enforced
ok 8 - default storage: the real localStorage path persists and reloads
# tests 8
# pass 8
# fail 0
FOCUSED_GREEN_RC=0
```

## 5. 相关测试与类型门

```console
$ OUT=/tmp/oa-verify57/host-bridge bash tests/run_oa_host_bridge_57a.sh
# tests 5  # pass 5  # fail 0        (HOST_BRIDGE_RC=0)

$ OUT=/tmp/oa-verify57/host-health bash tests/run_oa_host_health_pin.sh
# tests 9  # pass 9  # fail 0        (HOST_HEALTH_RC=0)

$ npm run typecheck:app
> tsc -p tsconfig.app.json
TYPECHECK_RC=0
```

整树未跑：宿主 load average 持续 >20（其它 lane 的构建/测试在跑），避免再加重争用；本 lane 已跑相关测试 + 修改模块冒烟。

## 6. 冒烟节

| 模块/路径 | 确切命令 | 结果原文（脱敏） |
|---|---|---|
| capability-snapshot 真调用（take/diff/validate/save/load） | `OUT=/tmp/oa-verify57/cap-snap-green3 bash tests/run_oa_verify57_capability_snapshot_20261223.sh` | `# pass 8 # fail 0`；`FOCUSED_GREEN_RC=0` |
| 真实 localStorage 持久化路径 | 同上（test 8，jsdom 真 `localStorage`） | `ok 8 - default storage: the real localStorage path persists and reloads` |
| host bridge 契约 | `OUT=/tmp/oa-verify57/host-bridge bash tests/run_oa_host_bridge_57a.sh` | `# pass 5 # fail 0`；`HOST_BRIDGE_RC=0` |
| host health pin | `OUT=/tmp/oa-verify57/host-health bash tests/run_oa_host_health_pin.sh` | `# pass 9 # fail 0`；`HOST_HEALTH_RC=0` |
| 类型门 | `npm run typecheck:app` | `TYPECHECK_RC=0` |

原始输出：`evidence/focused-before-fix.log`、`evidence/focused-after-fix.log`、`evidence/host-bridge.log`、`evidence/host-health.log`、`evidence/typecheck.log`。

## 7. 新问题

- **capability-snapshot 校验过宽**（本 lane 发现并已修复）：`isCapabilitySnapshot` 接受 `source` 与能力归属不符、`available` 带 reason、`degraded` 无 reason、`unsupported` 带 version 的快照，导致被篡改/陈旧的 localStorage/IDB 快照仍被 `loadSnapshot`/`loadSnapshotAsync` 接受。已发 milestone 通知（seq=1），并在本分支收紧校验 + 加回归。
- 无其它新问题；未触发 blocked。
