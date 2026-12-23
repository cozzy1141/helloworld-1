# CRED-TRAFFIC-S2-MIRROR-GATE：fail-first 四门 + 最小接线规格（纯门 checkpoint）

- 分支：`fix/cred-traffic-s2-mirror-gate-20261223`
- Marker：`CRED-TRAFFIC-S2-MIRROR-GATE-DONE`
- 仓库：`colab-lab`；隔离目录：`/work/colab-credmirror-b7d8247a`（唯一后缀 `b7d8247a`）
- 会话临时目录：`/tmp/credmirror-b7d8247a`
- 基线：`main@7fd7cee`；性质：**只加 fail-first 门与接线规格，不改生产、不合并、不部署**
- 凭据：未读取/打印 token；仅用既有 capability helper 完成隔离 clone

## 0. Gate0（正向条件）

| 检查 | 实测 | 判定 |
|---|---|---|
| 租约宿主 / 环境 | `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`；hostname `85632da658f2`（不单凭 hostname 判沙箱） | PASS |
| `/work/colab-lab` git 仓 | `rev-parse --is-inside-work-tree=true`；未写入共享树 | PASS |
| remote / insteadOf | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；global/local `url.*.insteadOf` 均覆盖 `https://github.com/`、`git@github.com:`（及 cnb） | PASS |
| 磁盘 | `df -h /work`：`108G size / 105G avail`（≥20G） | PASS |
| 隔离 clone | 经 broker `git clone --depth 1 --single-branch --branch main` 到 `/work/colab-credmirror-b7d8247a`，`rc=0`，HEAD=`7fd7cee` | PASS |
| 凭据边界 | 无匿名直连 github.com；clone/broker 日志无 token；未改生产 | PASS |

## 1. 本路交付

- `tests/test_cred_traffic_s2_mirror_gate_20261223.py`：四道 fail-first 门
  1. `test_gate_mirror_freshness`：marker/TTL/零网络 fresh/过期单次 refresh；
  2. `test_gate_single_repo_isolation`：一仓一 mirror、alternates 只指同仓、拒绝越界/共享 dest；
  3. `test_gate_revocation_unreadable`：撤销后 refresh 失败、marker 不前进、新修订不可 clone、零 token 落盘；
  4. `test_gate_traffic_comparison`：直连 clone vs warm mirror + `clone --reference`，lane pack 字节=0、两 lane 共用一次 mirror 拉取。
- `docs/cred-traffic-s2-mirror-gate-20261223.md`：最小接线规格（目标 `harness/cred_mirror.py` 契约、marker schema、四门实现约束、`workspace_provision`/`executor_lease` 最小接线点与回滚）。
- 生产代码改动：**无**（`git diff --stat` 仅新增上述两份与报告）。

## 2. Fail-first 原始红灯（预期，未接线）

```text
$ cd /work/colab-credmirror-b7d8247a
$ python3 -m pytest -q tests/test_cred_traffic_s2_mirror_gate_20261223.py
FFFF                                                                     [100%]
FAILED tests/test_cred_traffic_s2_mirror_gate_20261223.py::test_gate_mirror_freshness
FAILED tests/test_cred_traffic_s2_mirror_gate_20261223.py::test_gate_single_repo_isolation
FAILED tests/test_cred_traffic_s2_mirror_gate_20261223.py::test_gate_revocation_unreadable
FAILED tests/test_cred_traffic_s2_mirror_gate_20261223.py::test_gate_traffic_comparison
4 failed in 0.37s
GATE_RC=1
```

失败原文均定位为：`S2 contract missing: harness/cred_mirror.py is not wired yet (ModuleNotFoundError: No module named 'cred_mirror')`，无 token 值。

## 3. 冒烟（无修改生产模块；真跑相关 CLI/真实 git 关键路径）

### 3.1 既有相关测试（无回归）

```text
$ python3 -m pytest -q tests/test_workspace_provision_4repo_20261217.py \
  tests/test_workspace_provision_okx_20261219.py \
  tests/test_workspace_provision_per_repo_env_20261218.py \
  tests/test_workspace_provision_stage_repo_env_20261218.py \
  tests/test_colab_broker403_audit_20261222.py \
  tests/test_gitcred_capability.py tests/test_okx_disk_hygiene.py
...........................................................              [100%]
59 passed in 7.92s
EXISTING_RC=0
```

### 3.2 真实 CLI 入口

```text
$ python3 harness/workspace_provision.py --help | head -5
usage: workspace_provision.py [-h] [--work-root WORK_ROOT]
                              [--state-path STATE_PATH] [--depth DEPTH]
                              [--timeout TIMEOUT] [--repo REPO]

provision workspace repos into a work root
HELP_RC=0
```

### 3.3 真实 git `clone --reference` 流量/alternates 冒烟（本会话临时目录，无网络）

```text
$ # 本地小仓：直连 clone vs bare mirror + clone --reference
direct_pack_bytes=2792 refclone_pack_bytes=0 mirror_pack_bytes=2792 \
  alternates=/tmp/credmirror-b7d8247a/smoke-git/mirror.git/objects
SMOKE_GIT_RC=0
```

结论：参考 clone 对象库 pack=0（对象走 alternates），mirror 仅一份 pack；证明四门中的流量基线与隔离 alternates 目标可用真 git 跑通。修改模块：无（纯门/规格 checkpoint），因此无生产模块冒烟；已真跑上述相关 CLI 与真实 git 关键路径。

## 4. 登记面清单（必填）

### 4.1 registry / env 注册

- **无**。理由：本 checkpoint 不改生产代码，不新增环境变量、capability 键、lease registry 或 broker registry；目标契约仅复用既有 `BRIDGE_CRED_*` 七键与 `!cred-git-helper`。

### 4.2 双写面

- **无**。理由：不写 DB/日志/远端/状态文件；仅新增 git 受控的测试与文档文件。隔离 clone 的 mirror/临时产物均在本会话目录，不触碰共享 `/work/colab-lab` 或 `/tmp` 共享路径。

### 4.3 冲突面

- **无当前文件冲突**。理由：只新增 `tests/test_cred_traffic_s2_mirror_gate_20261223.py`、`docs/cred-traffic-s2-mirror-gate-20261223.md` 与本报；不修改任何既有文件。后续 S2 接线预计触达 `harness/workspace_provision.py` / `harness/executor_lease.py` / 新增 `harness/cred_mirror.py`，届时需与在飞 `fix/colab-broker403-audit-20261222` 等分支按常规合并流程处理；本支不预改生产文件。

### 4.4 schema / 表注册

- **无**。理由：不涉及 SQLite/DB/表迁移；文档中的 marker JSON schema 是未来 S2 新模块内部元数据契约，本 checkpoint 未创建/写入生产 marker，不触达任何既有 state schema。

## 5. 新问题

- **无**。本 checkpoint 按任务只落 fail-first 门与接线规格；四门当前红色是“生产尚未接线”的预期状态，不是新缺陷。未发现新的凭据/流量/阻塞问题。

## 6. 结算

- 状态：**已结算待合**（仅推 `fix/cred-traffic-s2-mirror-gate-20261223`，不合并；合并后才算完成）。
- 交付：四道 fail-first 门（red rc=1，定位 `harness/cred_mirror.py` 未接线）+ 最小接线规格，零生产修改、零 token 输出。
- 冒烟：既有相关测试 `59 passed` rc=0；`workspace_provision.py --help` rc=0；真实 git `clone --reference` 冒烟 `direct_pack=2792 / ref_pack=0 / alternates=mirror` rc=0；无修改生产模块（已注明）。
- Marker：`CRED-TRAFFIC-S2-MIRROR-GATE-DONE`
