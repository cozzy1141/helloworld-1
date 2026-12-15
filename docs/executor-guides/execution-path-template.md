# <执行路径标题>

- 状态：<draft|active|deprecated>（YYYY-MM-DD）
- 适用任务：<一句话>
- 不适用：<一句话；避免 lane 误用>
- 维护者/来源：<keeper 或仓库内文档链接；不要写 Muse 私有链接>

## 1. 目标与边界

<这条路径要让 lane 完成什么；哪些内容明确不在范围内。>

## 2. 前置条件（Gate0）

按顺序检查，任一失败即停止写入并上报：

```bash
hostname
test -d /work && df -h /work
test -r /work/.executor/state.json && sed -n '1,80p' /work/.executor/state.json
printf 'task=%s lease=%s\n' "$BRIDGE_TASK_ID" "$BRIDGE_CRED_LEASE"
bridge cred doctor -capability-only
```

要求：

- 落点必须正面核验，不能只凭 12 位 hex hostname；至少同时满足 `<条件 1>`、
  `<条件 2>`、`<条件 3>`。
- 磁盘可用 `<最低阈值>`；不足时零写入并 `lane_notify(kind="blocked", ...)`。
- 私仓克隆必须走 capability broker / `cred-git-helper`，禁止匿名 clone。

## 3. 隔离目录

```bash
ISO=$(mktemp -d /work/<lane>-XXXXXXXX)
SESS=/tmp/<lane>
mkdir -p "$SESS"
git clone --depth 1 --branch <baseline-branch> <repo-url> "$ISO/repo"
cd "$ISO/repo"
git rev-parse HEAD   # 期望 <baseline-sha>
git switch -c <fix-branch>
```

- 只推 `<fix-branch>`，不直推 main/beta。
- 工作区、临时文件、证据都放 `$ISO` 和 `$SESS`，不要复用其他 lane 的 checkout。

## 4. 执行步骤

1. <步骤；命令>
2. <步骤；命令>
3. <步骤；命令>

每一步写清输入、输出和失败语义。涉及远端/租约时，命令必须能单独复制执行。

## 5. 验收与证据

| 项 | 命令 | 期望 |
| --- | --- | --- |
| 相关单测 | `go test ./<pkg>` | PASS |
| 机制可复现 | `<命令>` | <输出中的关键字段/路径> |
| 分支头 | `git ls-remote origin refs/heads/<fix-branch>` | 与本地 HEAD 一致 |
| 租约可读 | `cat <staged path>` | 内容非空且与 manifest 一致 |

证据写到 `<evidence path>`；报告里引用路径，不贴秘密。

## 6. 失败处理与新问题

- 新问题立即 `lane_notify(kind="blocked"|"milestone", lane_id=..., ...)`。
- 结算报告必须有“新问题”节；无则写“无”。
- 回滚：不合入即无影响；合入后 `git revert <merge>`。

## 7. 后续交接

<keeper 需要做什么；哪些文件/分支不在本任务范围。>
