---
kind: investigation
title: COLAB-VAULT-MIRROR-R3 settlement (vault mirror fail-open)
status: active
created: 2026-12-24
updated: 2026-12-24
owners: [bridge]
tags: [evidence, colab-lab, credential]
---

# COLAB-VAULT-MIRROR-R3 结算（vault mirror fail-open）

- Lane / branch：`fix/colab-vault-mirror-failopen-r3-20261224`
- Task repo（任务书元数据）：`colab-lab`；executor workdir：`/work/bridge`（按任务书）
- Marker：`COLAB-VAULT-MIRROR-R3-DONE`
- 结算时间：2026-12-23T22:2xZ（控制面时钟；本地 2026-12-24）

## 结论摘要

1. **Gate0 通过**：hostname 为 12 hex（正常租约形态），`/work` 存在，`/work/bridge` 是
   git checkout 且 `ls-remote` 可验证 `origin=stickland1101/bridge.git`。
2. **8501 归因**：第一环是 **checkout_not_ready**（工作区 `/work/colab-lab` 在 colab/kaggle
   候选上不存在），随后 temp-mirror 候选 **capability 缺 `lease-colab-lab.token`** 而 fatal；
   不是“folder 选择”导致。id 级（8501/8475 ↔ trace）映射 **UNKNOWN**。
3. **colab-lab 源访问被拒**：本 lane 的 capability 只绑定 `stickland1101/bridge.git`。
   broker relay 拉取和 `POST /v1/capability/direct-fetch`（`git/bridge-cred-direct`）对
   colab-lab 都返回 **403 `repo-not-allowed`**。`/work/colab-lab` 也不存在。
   因此“从 beta 最小实现 mirror fail-open”**未执行**；本分支改为**结算 + 最小改动提案**，
   目标模块 **UNKNOWN**（无法读取当前 beta）。
4. **colab 补台真 lane 判据**：未跑，**UNKNOWN**（见第 8 节）。

## 0. Gate0（先做，非零写前提）

```
$ hostname
5a27d0ac3994                     # 12 hex → 正常租约；不是 hcss-ecs-47d5
$ ls /work
bridge  bridge-g0cred  bridge-merge-r23-20261224  bridge-r23-mirror-20261224  ...
$ cd /work/bridge && git rev-parse --show-toplevel
/work/bridge
$ git remote -v
origin  https://github.com/stickland1101/bridge.git (fetch)   # 配置带 [tree:0]
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge (push)
$ git ls-remote origin refs/heads/beta
5931b059c79067a595474a9cf7bb20c22e70f0e5  refs/heads/beta
```

- `/work` 存在，workdir 可进入；`insteadOf` 把 `github.com` 重写到 broker（本仓库能力允许，
  fetch 可用）。绑仓验证通过，**不满足 BLOCKED 条件**。
- 本分支从远端 beta `5931b059c` 拉出（单 refspec `beta:refs/remotes/origin/beta-r3`，
  `--filter=tree:0`，共享现有工作区/对象缓存，未做全量 clone/fetch，未 `--no-filter`，
  未 `--unshallow`）。字节量级未单独统计（UNKNOWN）。

## 1. 8501 spawn decision / error_code 归因

### 现象

`colab-vault-r2`，folder74 + `workdir=/work/colab-lab`，NOEXT cancelled 零交付；
8475 folder91 同题也 NOEXT；relay colab0 仍在（kaggle3+unicom1）；01:36 有
vault mirror 写失败秒死租约的取证。

### 可读到的证据（脱敏原文）

`dispatch-decision.log` 中**没有** `8501|8475|colab-vault|folder74|folder91` 的行
（该文件含非 UTF-8 字节，文本 grep 无匹配；本次在控制面也无法按 id 读到）。能对齐的
是同仓库调查文档记录的 trace：

```
12:36:25Z trace=3ef945f5 stage=checkout outcome=not_ready backend=kaggle-balsercamps-3 path=/work/colab-lab reason=工作区目录不存在
12:36:29Z trace=3ef945f5 stage=checkout outcome=quarantine backend=kaggle-balsercamps-4 path=/work/colab-lab reason=工作区目录不存在
12:36:32Z trace=3ef945f5 stage=checkout outcome=next backend=colab ... err=checkout 未就绪，租约已隔离: 工作区目录不存在
12:36:37Z trace=3ef945f5 stage=capability outcome=fatal backend=temp-mirror err=... lease-colab-lab.token: no such file or directory
12:39:22Z trace=eb9cf381 stage=checkout outcome=allow_unknown backend=temp-mirror path=/work/colab-lab ...
12:39:23Z trace=eb9cf381 stage=capability outcome=refuse backend=temp-mirror err=... lease-colab-lab.token: no such file or directory
12:49:10Z trace=eb9cf381 stage=checkout outcome=fail error_code=dispatch_queue_exhausted ... reason=transient_retry_budget_exhausted err=checkout 未就绪，租约已隔离: 工作区目录不存在
```

（以上为调查文档 `docs/investigations/2026-12-23-spawn-folder-landing.md` 的引用，
本 lane 未再拉取原始日志。）

### 归因（三类逐一回答）

| 类别 | 是否 | 依据 |
|---|---|---|
| 候选选择（candidate selection） | **否** | `folder_id` 只是 `working_dir` 派生标签，候选集不按 folder/workdir 过滤；同一候选池对其它项目也会被选中 |
| workdir 绑定 | **部分**（工作区 checkout 缺失） | folder 绑定本身不是原因；`/work/colab-lab` 在 colab/kaggle 候选上不存在，checkout gate 在选完候选后才跑 |
| checkout_not_ready | **是（第一环/主因）** | checkout 缺失 → quarantine → failover → backoff；重试预算耗尽后终局 cancelled |

补充：temp-mirror 上 checkout 存在但 `lease-colab-lab.token` 缺失，capability 阶段
`outcome=fatal`；两条路径都没有同时满足，所以“换一个候选”也救不回来。

**id 级映射（8501/8475 → trace/backend）＝ UNKNOWN**：调查文档自己列的是
8386/8387/8396/8397，并注明与 trace 的一一对应 UNKNOWN；`dispatch-decision` 缺
folder/project/workdir 字段，且本环境无 codeg DB，不能把上面的 trace 强行认领为 8501。

### 建议（未在本 lane 实现）

- 派发准入阶段先检查 `lease-<project>.token` 与 `/work/<project>`，缺失即 fail fast，
  不要落到 temp-mirror 再 fatal；
- `dispatch-decision` 行补 `project/folder/workdir`（本次归因困难的直接原因）；
- 对“临时 probe/capability 超时”给独立 wall-clock 预算，预算耗尽时 degrade-to-allow
  或 requeue，不要静默 NOEXT（`reports/spawn-noext-postdeploy-20261221.md` 已有同结论）。

## 2. colab-lab clone 与 8475/8501 原分支 head 验证

### 双 URL 配方（按任务书）

- `origin`：`https://github.com/stickland1101/colab-lab.git`（直取需读 token，单仓 TTL）
- `pushurl`：broker（保留 `ref_allow`）

### 实际尝试与结果

```
$ bridge cred doctor -json
{"ok":true,"ready":true,"version":"260b97b", ...}     # env 7/7、helper+lease、broker healthz 200

$ curl -s .../v1/capability/self
repo=stickland1101/bridge.git  kind=git  active=true
ref_allow=fix/*,feat/*,beta,crawl/*  merge_ref=beta
entries: git/github (fetch,push), git/bridge-cred-direct (fetch)

$ curl -s .../v1/git/git/github/stickland1101/colab-lab/info/refs?service=git-upload-pack
403 {"code":"repo-not-allowed","hint":"capability is bound to a different repository",
     "scope":"stickland1101/colab-lab.git"}

$ curl -s -X POST .../v1/capability/direct-fetch -d '{"repo":"stickland1101/colab-lab"}'
403 {"code":"repo-not-allowed","entry":"git/bridge-cred-direct",
     "hint":"capability is bound to a different repository"}

$ git ls-remote https://github.com/stickland1101/colab-lab.git
fatal: unable to access ... 403
```

- 同一探针对 bridge 仓库返回 200 + git-upload-pack 广告，说明不是网络问题，是**单仓绑定**。
- executor 上 **没有** `/work/colab-lab`（也不存在 `lease-colab-lab.token`）。
- 控制面只读快照 `/home/collin/colab-lab`：HEAD 指向
  `refs/heads/colab-lab-backup-20261207-local`；`refs/remotes/origin/beta` 文件内容
  `48e6c30a...`（mtime 2026-12-18），`origin/main` 为 `68c23119...`。这是**旧快照**，
  不是当前 beta。

### 8475/8501 原分支 head 是否有唯一续接

- `ls-remote` 无法访问 → 原分支 head：**UNKNOWN**；唯一续接：**UNKNOWN**。
- 因此“无唯一续接则从 beta 最小实现”的 beta 侧也无法执行（beta 同样被 403）。

## 3. vault mirror fail-open：最小改动提案（未落代码）

目标模块：**UNKNOWN**（当前 colab-lab beta 不可达）。以下基于控制面旧快照
（origin/beta `48e6c30a`，2026-12-18）的可读代码，只作为提案，不代表 01:36 的
真实栈。

### 快照中的相关面

- `harness/vault_backup.py:412 backup()`：rclone 上传 + 上传后 sha256 校验 + 末尾
  `_write_state()`；`BackupError` 同时承载**永久错**（仓库不存在/过大/格式坏）与
  **瞬时错**（rclone 传输/超时/远端 5xx）。`source.stat()/read_bytes()` 的 `OSError`
  未分类。校验成功后的 `_write_state()` 若 ENOSPC，会把“已成功上传”报成失败。
- `harness/drive_scheduler.py:907 sync_once()`：已有 `consecutive_failures` /
  `next_retry_at` / `backoff_seconds()` / `last_error`；但末尾 `write_state()` 在
  `except` 分支之后，写状态失败仍会抛出（cron 侧 `set -e` → rc 3）。
- `harness/disk_guard.py` 已有 `ResilientStateWriter`：ENOSPC/EDQUOT 指数退避 +
  降级（内存态接管，不抛）+ 恢复补写。这正是“写失败不秒死”的既有积木。

### 契约（建议）

1. **错误分类**：
   - transient：`OSError`（ENOSPC/EDQUOT/EIO/ETIMEDOUT）、rclone 超时/5xx/429/网络、
     broker 5xx；
   - permanent：vault 解析/解密失败、源缺失、超过 `MAX_VAULT_BYTES`、broker 401/403、
     参数错误。
2. **策略**：transient → 指数退避 + 抖动重试（有上限，复用
   `ExponentialBackoff`）；耗尽后**降级**（返回 `degraded=true` 的结构化结果，写内存态，
   不向租约循环抛异常）。permanent → 单次记录 + 告警 + 降级，不做紧密重试（避免 01:36
   式“秒死”）。
3. **租约语义**：mirror 写失败只影响备份新鲜度，不得改变 lease 的 holding 状态；
   恢复后补写。只有“凭据本身失效”才走 capability 的既有拒绝路径。
4. **凭据**：日志/状态只允许 `cred://` 引用，禁止明文 token；错误串沿用现有
   `_scrub()`。
5. **最小 diff 草图**（快照锚点）：

```python
# vault_backup.py
TRANSIENT_EXC = (OSError, RcloneError)          # 现有 rclone 失败类型
class MirrorPermanentError(BackupError): ...

def classify_backup_error(exc):
    if isinstance(exc, (VaultError, json.JSONDecodeError)): return "permanent"
    if isinstance(exc, BackupError):
        return "permanent" if exc.permanent else "transient"
    return "transient" if isinstance(exc, TRANSIENT_EXC) else "permanent"

# drive_scheduler.sync_once
try:
    _safe_write_state(state_file, state)         # ResilientStateWriter.write()
except Exception:
    log.warning("drive_state_mirror_degraded ...")   # 永不外抛
```

（`_write_state` 走 `disk_guard.ResilientStateWriter`；`state` 内存态继续服务本轮。）

## 4. 登记面清单

- **registry/env**：无。本分支不改代码、不加环境变量/配置键/registry 行。
- **双写面**：无。没有 DB/keys.json 双写、没有控制面/执行面双写；唯一写入是 git 分支。
- **与在飞/已结算未合支重叠**：不重叠（新增单个 docs 文件）。相关的在飞分支：
  `feat/cred-broker-mirror-singleflight-20261223`（7a54dbcb，bridge cred broker mirror，
  本 lane 未触碰）、`fix/pool-collapse-colabh-20261221`。
- **schema/表登记**：无（零 DDL）。

## 5. 全流程（资源清单 + 生命周期）

| 资源 | 数量 | 生命周期 |
|---|---|---|
| git 分支 `fix/colab-vault-mirror-failopen-r3-20261224` | 1 | 从 beta 创建 → 推送 → 评审/合并或删除 |
| 结算文档（本文件） | 1 | 随分支提交、推送；合并后可留档 |
| /tmp worktree `colab-vault-mirror-r3-20261224-475438` | 1 | 本次会话临时；结束可删，不占常驻 |

不适用说明：没有服务进程、没有常驻资源、没有部署动作。

## 6. 冒烟

- **修改模块冒烟**：N/A。本 lane 未修改任何模块（colab-lab 不可达；代码改动未落）。
- 已做的仓库工具链冒烟（真实接口调用）：

```
$ git ls-remote origin refs/heads/beta
5931b059c79067a595474a9cf7bb20c22e70f0e5  refs/heads/beta     # rc=0
$ git fetch --filter=tree:0 origin beta:refs/remotes/origin/beta-r3
  → new branch, rc=0
$ git worktree add -b fix/colab-vault-mirror-failopen-r3-20261224 <tmp> origin/beta-r3
  → HEAD 5931b059c, rc=0
$ bridge docs index -dir . -json
  {"ok": true, ..., "lag": 4371543474, "over_sla": false, "scan_time": 2294327}
  rc=0    # 本文件已进入 docs/investigations/INDEX.md（生成物，未提交）
```

（单测/构建不能替代真实冒烟；本次没有可跑的 colab 真 lane。）

## 7. 新问题

1. **colab-lab capability 被拒**（本 lane 无法访问任务书指定仓库）：
   broker relay 与 direct-fetch mint 均 403 `repo-not-allowed`；capability 单仓绑定
   `stickland1101/bridge.git`。已 `lane_notify(kind=blocked)`：
   `lane_id=colab-vault-mirror-r3-20261224 seq=1`
   `path=/home/collin/.local/state/bridge/lane-inbox/colab-vault-mirror-r3-20261224/1-blocked-20261223T222019Z.json`
2. `/work/colab-lab` 不存在，`lease-colab-lab.token` 缺失（与 8501 事故同型）。
3. `dispatch-decision.log` 缺 folder/project/workdir 字段，且本环境无法按 id 读取，
   8501/8475 的 id 级归因只能 UNKNOWN。
4. 01:36 的 vault mirror 原始取证（栈/错误码）在本环境不可读；目标模块 UNKNOWN。

## 8. colab 补台真 lane 判据

满足以下全部才算“真 lane”补台；本 lane **未跑**，结论 **UNKNOWN**：

- 在 colab/kaggle/unicom 至少一个真实 lease 上派发并拿到 external id；
- 工作区 checkout 与 `lease-<project>.token` 同时就绪（不是 temp-mirror 的假 checkout）；
- session 实际执行一次 vault mirror 写（成功或可分类失败），日志有 trace 可对齐；
- 失败时 lease 仍 holding（fail-open），或明确走 capability 拒绝（不是静默 NOEXT）；
- relay agents 数在派发前后可解释（colab0 的 kaggle3+unicom1 不被误伤）。

`COLAB-VAULT-MIRROR-R3-DONE`
