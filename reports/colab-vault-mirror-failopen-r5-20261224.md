# COLAB-VAULT-MIRROR-R5：补结算报告入支树（fail-open 冒烟复核）

- 分支：`fix/colab-vault-mirror-failopen-r5-20261224`
- Marker：`COLAB-VAULT-MIRROR-R5-DONE`
- 仓库：`stickland1101/colab-lab`（workdir `/work/colab-lab`，任务路由 `folder74`）
- 基线：源支 `fix/colab-vault-mirror-failopen-r4-20261224@46e5bbc71313fc34874020503aef271e6f691305`
- 执行环境：hostname `iZt4ne9ksbcci0hfki66o3Z`；Python `3.13.5`
- 边界：**只新增本结算报告，不改实现代码；只推本分支，不推 `beta`/`main`**
- 合并目标：仅待合入 `beta`（本 lane 不执行合并）

## 0. 结论摘要

- 8509 `merge-r25` 跳过 8508 的根因已复核：源支
  `fix/colab-vault-mirror-failopen-r4-20261224@46e5bbc7` 树内没有结算报告、
  marker 与冒烟节（`reports/colab-vault-mirror-failopen-r5-20261224.md` 不存在）。
- 本分支以源支头 `46e5bbc7` 为基线，只补入本报告；实现文件
  `harness/vault_backup.py`、`harness/drive_scheduler.py` 与源支完全一致，零改动。
- 已真跑模块冒烟：`vault_backup backup` 与 `drive_scheduler once --trigger t5`，
  使用 fake rclone 返回 `503 Service Unavailable`（rc=1），两条命令均 **rc=0**、
  `degraded=true`、`fail_open=true`、`error_class=transient`，状态落盘可见。
- `colab` 补台 **true lane 未跑，状态 UNKNOWN，不报 PASS**。

## 1. Gate0 与绑仓核验

| 检查 | 实测 | 判定 |
|---|---|---|
| hostname 不是 `hcss-ecs-47d5` 且有 `/work` | hostname=`iZt4ne9ksbcci0hfki66o3Z`；`/work` 存在 | PASS |
| `/work/colab-lab` 为 git 工作树 | `git remote -v`、`git status --short --branch` 正常；当前分支从源支头创建 | PASS |
| fetch 源为 github 直连，pushurl 为 broker | `origin=https://github.com/stickland1101/colab-lab.git (fetch) [tree:0]`；初始 pushurl `https://code.stickland.top/v1/git/git/github/...` 返回 HTML 非 git 端点（push rc=128），按全局 `insteadOf` 的 broker 路由修正本地 pushurl 为 `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git (push)`；`git push --dry-run` rc=0 | PASS |
| 首步 `ls-remote` 核 beta/源支/本支 | `beta=67afbb1035b86e7e36b0f73df5821221fdc24258`；源支 r4=`46e5bbc71313fc34874020503aef271e6f691305`；本支 r5 推送前不存在 | PASS |
| 浅取约束 | 原仓已配置 `remote.origin.promisor=true`、`partialclonefilter=tree:0`；未全量 clone/fetch、未用 `--no-filter`/`--unshallow`/`--find-object`；按稀疏路径只物化 `harness/`、`tests/`、根依赖清单及本报告 | PASS |
| 隔离与零实现改动 | 只新增报告文件；冒烟全部在 `/tmp/colab-vault-mirror-failopen-r5-smoke`，未触碰生产配置/状态 | PASS |

Gate0 正向条件满足，未触发 `BLOCKED`。

## 2. 源支头、独有提交与根因复核

### 2.1 源支头与独有提交

- 源支：`fix/colab-vault-mirror-failopen-r4-20261224`
- 源支头：`46e5bbc71313fc34874020503aef271e6f691305`
  （`fix(vault): mirror fail-open degrade + bounded retry`）
- 源支父提交 / 与当前 beta 的 merge-base：`53b3a43fff4f5a5db07d1c5c0f46b40feb4320c4`
- 当前远端 `beta` 头：`67afbb1035b86e7e36b0f73df5821221fdc24258`（`ls-remote` 复核，
  并以单支显式 refspec `git fetch --no-tags --filter=tree:0 origin refs/heads/beta:refs/remotes/origin/beta` 取元数据）
- 源支相对当前 `beta` 的独有提交（`git log --oneline origin/beta..46e5bbc7`）：

```text
46e5bbc fix(vault): mirror fail-open degrade + bounded retry
```

- 源支独有提交涉及文件（实现基线，本次不改）：
  - `M harness/drive_scheduler.py`
  - `M harness/vault_backup.py`
  - `A tests/test_colab_vault_mirror_failopen_r4_20261224.py`
- 源支树内 `reports/colab-vault-mirror-failopen-r5-20261224.md` 不存在；亦无对应
  `COLAB-VAULT-MIRROR-R5-DONE` marker 或 R5 冒烟节。

### 2.2 8509 跳过 8508 的根因

源支 r4 只有实现与测试提交，未携带结算报告、完成 marker 和模块冒烟节，导致
8509 `merge-r25` 在结算面检查时跳过 8508。本次以源支头为基线只补报告，不重写
实现提交，便于后续按源支头快进/合并结算。

## 3. 改动清单

- 新增：`reports/colab-vault-mirror-failopen-r5-20261224.md`（本文件，含 marker、
  冒烟原文、登记面清单、全流程、新问题、源支头/独有提交）。
- 未修改任何实现代码、测试、配置、文档或既有报告。
- 复核命令：`git diff --stat 46e5bbc71313fc34874020503aef271e6f691305` 仅显示本报告新增。

## 4. 冒烟（真跑模块 CLI，fake rclone 503 fail-open 形态）

### 4.1 环境准备（一次性临时目录）

- 临时目录：`/tmp/colab-vault-mirror-failopen-r5-smoke`
- fake rclone（权限 0755）：

```sh
#!/bin/sh
echo '503 Service Unavailable' >&2
exit 1
```

- 临时 vault 由 `cred.Vault.init` 生成并写入占位条目 `colab/account/a`；
  `rclone.conf` 权限 0600；`COLAB_LAB_CRED_SOURCE=vault` 避免触碰统一 DB。
- 以下两条命令均从 `/work/colab-lab` 执行，使用同一临时 vault、配置、状态目录与
  fake rclone；未联网、未使用真实 rclone/Drive。

### 4.2 `vault_backup backup`

确切命令：

```sh
cd /work/colab-lab
COLAB_LAB_CONFIG=/tmp/colab-vault-mirror-failopen-r5-smoke \
COLAB_LAB_STATE=/tmp/colab-vault-mirror-failopen-r5-smoke/state \
COLAB_LAB_CRED_SOURCE=vault \
python3 harness/vault_backup.py \
  --vault /tmp/colab-vault-mirror-failopen-r5-smoke/vault.json \
  --remote fake:vault \
  --config /tmp/colab-vault-mirror-failopen-r5-smoke/rclone.conf \
  --state-file /tmp/colab-vault-mirror-failopen-r5-smoke/state/vault-backup.json \
  --rclone /tmp/colab-vault-mirror-failopen-r5-smoke/fake-rclone \
  backup
```

结果：`rc=0`；stdout 为空；stderr 原文：

```text
vault_backup_mirror_retry attempt=1 error_class=transient delay=0.250 error=rclone copyto 失败（rc=1）：503 Service Unavailable
vault_backup_mirror_retry attempt=2 error_class=transient delay=0.500 error=rclone copyto 失败（rc=1）：503 Service Unavailable
backup degraded (fail-open)：fake:vault/vault.json  error_class=transient  attempts=3  error=MirrorTransientError: rclone copyto 失败（rc=1）：503 Service Unavailable
```

落盘状态 `state/vault-backup.json` 原文：

```json
{
  "version": 1,
  "remote": "fake:vault",
  "remote_file": "fake:vault/vault.json",
  "result": "degraded",
  "status": "degraded",
  "degraded": true,
  "fail_open": true,
  "error_class": "transient",
  "last_error": "MirrorTransientError: rclone copyto 失败（rc=1）：503 Service Unavailable",
  "consecutive_failures": 1,
  "next_retry_at": 1798070203.7513547,
  "alert": false,
  "degraded_at": "2026-12-23T23:55:43Z",
  "last_attempt_at": "2026-12-23T23:55:43Z"
}
```

### 4.3 `drive_scheduler once`

确切命令：

```sh
cd /work/colab-lab
COLAB_LAB_CONFIG=/tmp/colab-vault-mirror-failopen-r5-smoke \
COLAB_LAB_STATE=/tmp/colab-vault-mirror-failopen-r5-smoke/state \
COLAB_LAB_CRED_SOURCE=vault \
python3 harness/drive_scheduler.py \
  --vault /tmp/colab-vault-mirror-failopen-r5-smoke/vault.json \
  --config /tmp/colab-vault-mirror-failopen-r5-smoke/rclone.conf \
  --state-file /tmp/colab-vault-mirror-failopen-r5-smoke/state/drive-sync.json \
  --cache-file /tmp/colab-vault-mirror-failopen-r5-smoke/state/drive-cache.json \
  --backup-remote fake:vault \
  --rclone /tmp/colab-vault-mirror-failopen-r5-smoke/fake-rclone \
  once --trigger t5
```

结果：`rc=0`；stdout 原文：

```json
{
  "trigger": "t5",
  "started_at": "2026-12-23T23:55:45Z",
  "status": "fail",
  "degraded": true,
  "fail_open": true,
  "error_class": "transient",
  "error": "MirrorTransientError: rclone copyto 失败（rc=1）：503 Service Unavailable",
  "backoff_s": 60.0,
  "vault_backup": "degraded",
  "attempts": 3
}
```

stderr 原文：

```text
vault_backup_mirror_retry attempt=1 error_class=transient delay=0.250 error=rclone copyto 失败（rc=1）：503 Service Unavailable
vault_backup_mirror_retry attempt=2 error_class=transient delay=0.500 error=rclone copyto 失败（rc=1）：503 Service Unavailable
```

落盘状态 `state/drive-sync.json` 原文：

```json
{
  "version": 2,
  "last_sync_at": "2026-12-23T23:55:46Z",
  "last_trigger": "t5",
  "result": "degraded",
  "status": "degraded",
  "degraded": true,
  "fail_open": true,
  "error_class": "transient",
  "consecutive_failures": 1,
  "last_error": "MirrorTransientError: rclone copyto 失败（rc=1）：503 Service Unavailable",
  "next_retry_at": 1798070205.9707565,
  "alert": false,
  "degraded_at": "2026-12-23T23:55:46Z",
  "vault_backup": {
    "status": "degraded",
    "sha256": "a85584c6225fb031ba6003229f7852b9786727a16aac5520d88f4d3bd7044759",
    "remote_file": "fake:vault/vault.json",
    "error_class": "transient",
    "attempts": 3
  }
}
```

### 4.4 补充：源支 R4 目标测试（同一工作树真跑）

```sh
cd /work/colab-lab
python3 -m unittest discover -s tests -p 'test_colab_vault_mirror_failopen_r4_20261224.py' -v
```

结果原文：

```text
Ran 7 tests in 0.149s

OK
```

`unittest_rc=0`。

### 4.5 未跑项 / UNKNOWN

- **`colab` 补台 true lane：UNKNOWN（未跑，不报 PASS）**。本 lane 只做报告补齐与
  模块冒烟；没有执行真实补台 true lane，也没有访问真实 Drive/rclone 网络。
- 上述冒烟只证明 fake rclone 503 形态下模块 CLI fail-open（rc=0）与状态可见，
  不等价于真实生产补台通过。

## 5. 登记面清单（必填）

### 5.1 registry / env 注册

- **无**。理由：本支不改实现代码，不新增/修改环境变量、capability 键、lease
  registry、broker registry 或任何 `harness/config.py` 注册项。

### 5.2 双写面

- **无**。理由：只新增 git 受控报告文件；未写 DB、日志、远端或共享状态。冒烟状态
  文件仅落在 `/tmp/colab-vault-mirror-failopen-r5-smoke/state/`，结束后不进入仓树，
  未触碰生产 vault / 统一 DB / Drive。

### 5.3 冲突面

- **无当前文件冲突**。理由：本支仅新增
  `reports/colab-vault-mirror-failopen-r5-20261224.md`，不改任何既有文件；源支
  `46e5bbc7` 树内不存在同路径报告，与源支及当前 `beta` 无同文件修改冲突。
  实现文件与源支完全一致，后续合并按源支头为基线即可。

### 5.4 schema / 表注册

- **无**。理由：不涉及 SQLite/DB/表迁移，不新增或修改状态文件 schema；冒烟沿用
  现有 `vault-backup.json` / `drive-sync.json` schema，且只写临时目录。

### 5.5 分支 / 报告登记面

- 分支：`fix/colab-vault-mirror-failopen-r5-20261224`
- 报告路径：`reports/colab-vault-mirror-failopen-r5-20261224.md`
- Marker：`COLAB-VAULT-MIRROR-R5-DONE`
- 远端：仅向 `origin` 的 broker pushurl 推本分支显式 refspec；不推 `beta`、不推 `main`。

## 6. 全流程

1. **Gate0**：执行 `hostname`、`ls /work`、`cd /work/colab-lab`，核对 `origin`
   fetch 为 github 直连、pushurl 为 broker；`ls-remote` 核对 `beta` 头
   `67afbb10`、源支头 `46e5bbc7`，确认本支尚未存在。
2. **基线建支**：在 `tree:0` 部分克隆与稀疏物化下，从源支头 `46e5bbc7` 建
   `fix/colab-vault-mirror-failopen-r5-20261224`；未全量 clone/fetch，未改实现代码。
3. **根因与提交核对**：确认源支树内无本报告/marker/冒烟节；确认源支相对当前
   `beta` 仅 1 条独有提交 `46e5bbc`（实现 + R4 测试）。
4. **真跑冒烟**：在 `/tmp/colab-vault-mirror-failopen-r5-smoke` 建临时 vault、
   0600 `rclone.conf` 与 503 fake rclone；真跑 `vault_backup backup`（rc=0）与
   `drive_scheduler once --trigger t5`（rc=0），核对 degraded/fail-open 状态落盘；
   另跑 R4 目标测试 7 passed（rc=0）。
5. **补报告**：新增本报告，含 marker、冒烟命令/rc/原文、登记面清单、全流程、
   新问题与源支头/独有提交；`git diff --check` 后仅提交本报告。
6. **推送与复核**：初始本地 pushurl 缺少 `/cred` 路径（`/v1/git/...` 返回 HTML，
   首次 push rc=128）；保持 fetch URL 为 github 直连不变，按全局 `insteadOf` 的
   broker 路由修正本地 pushurl 为 `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`，
   `git push --dry-run` rc=0。随后仅推本分支显式 refspec
   `git push origin HEAD:refs/heads/fix/colab-vault-mirror-failopen-r5-20261224`，
   推送后用 `git ls-remote origin refs/heads/fix/colab-vault-mirror-failopen-r5-20261224`
   复核远端头与本地 HEAD 一致；不推 `beta`/`main`。

## 7. 新问题

- **无新问题**。理由：本轮只补报告与复跑既有冒烟，未发现新的实现/配置/环境缺陷；
  8509 跳过 8508 的根因属于本任务已知背景，已由本报告补齐解决。唯一环境调整是
  本地 seed 的 pushurl 缺少 `/cred` 路径，已按既有全局 broker 路由修正，未改仓内容。
- **未验证项（非新缺陷）**：`colab` 补台 true lane 未跑，状态 **UNKNOWN**，不报 PASS。

## 8. 结算

- 状态：**已补报告待合**（仅推本分支，不合 `beta`/`main`）。
- 分支头由 `git ls-remote` 复核，报告文件在支树内含 marker、冒烟原文与所需章节。
- 实现代码改动：无（相对源支头 `46e5bbc7` 仅新增本报告）。
- Marker：`COLAB-VAULT-MIRROR-R5-DONE`
