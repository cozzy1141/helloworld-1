# OKX lane 取码与收尾（FIX-DISK-ROOT-20261211）

## 强制条款（派发/merge 任务书必须原文包含）

> 2026-12-19 起 lease bootstrap 也会把常驻派发目录 `/work/okx` 作为普通
> checkout 准备好（`workspace_provision.WORKSPACE_REPOS`，broker `insteadOf`
> + `cred-git-helper`）；它只用于 `workdir=/work/okx` 的派发，不替代下面的
> 隔离 lane 工作区。
>
> OKX lane 只允许通过 `harness/okx_hygiene.py::clone_lane()` 建立隔离工作区，
> 结束（含失败 `finally`）必须调用 `finish_lane()`。**禁止**手写
> `git clone --filter=tree:0 --no-checkout --single-branch ... /work/okx-merge-<name>`
> 或任何把对象库/ `data/market` 复制进 lane 的 clone。默认路径：`--filter=tree:0`
> 只省部分 blob，仍会给每个 lane 拉一份 12G 级 objects + 11.4G 数据工作树。

最小用法（`lane_id` 必填且唯一；`branch` 为要检出的分支/ref；租约 staged 凭据
只经 helper 传入，绝不把 token 放进 argv/日志）：

```python
import sys
sys.path.insert(0, "<本次任务独占 colab-lab 克隆>/harness")  # 例如 /work/colab-lab/harness
from okx_hygiene import clone_lane, finish_lane

lane = clone_lane(
    "okx",
    lane_id="disk-root-20261211",          # 唯一，决定 /work/.okx-lanes/okx-<id>
    branch="feat/disk-root-20261211",      # 共享 mirror 里已有的 ref；可留空=HEAD
    lease_id="<role>-<hex>",               # 写进注册表；周期 sweep 不删活跃 lane
    origin="https://github.com/stickland1101/okx.git",
)
workdir = lane["dest"]                     # 隔离可写工作区
# ... lane 工作（objects 走 /work/ref/okx.git alternates，data/market 硬链接）...
finish_lane("disk-root-20261211")          # 成功/失败都要调；立刻释放隔离目录
```

若目标 `branch` 不在只读共享 mirror 中，只允许对 **已建立的 lane 目录**做定向
增量 fetch，并显式复用租约 staged 凭据（不要匿名 clone，不要传 token）：

```bash
git -C /work/.okx-lanes/okx-disk-root-20261211 \
  -c credential.helper='store --file=/work/gitcred-stage/.git-credentials' \
  fetch origin feat/disk-root-20261211
```

`python3 harness/okx_hygiene.py lane-instructions --lane-id <id> --branch <branch> \
  --harness-dir <本次任务独占 colab-lab 克隆>/harness [--lease-id <id>]`
可直接生成上面这段必贴文本（含 CLI 等价命令），避免任务书手写漂移。

## 新租约的 harness staging（2026-12-15）

新租约 bootstrap 会把 `okx_hygiene.py` 预置到 `/work/.colab-lab/harness/`
（无需先 clone colab-lab），并打印自检证据行：

```text
__BRIDGE_STAGING__ {"gitcred": {...}, "harness": {"dir": "/work/.colab-lab/harness", "modules": [...], ...}, "missing": [], "ready": true}
```

git 凭据同时要求 staged（`/work/gitcred-stage/.git-credentials`，ls-remote 成功）
或 capability-only（`BRIDGE_CRED_*` 七值 + `cred-git-helper`）。任一缺失时
bootstrap 打印 `STAGING-INCOMPLETE ...` 与 `__BRIDGE_STAGING__`（`ready=false`），
以 `__BRIDGE_ERROR__` 失败退出，**不打印** `__BRIDGE_BOOTSTRAP__ ok`，避免带缺
staging 的租约进入 lane 派发。若未找到任务独占 colab-lab 克隆，
`lane-instructions` 默认会把 `harness_dir` 指向上述 staging 目录。

## 为什么这是唯一路径

- `clone_lane()` 第一步 `check_free_space("/work")` 的 20 GiB 闸门只拦 OKX lane；
  `<20 GiB` 直接 BLOCKED，不会开始 clone。
- `prepare_shared()` 建租约级唯一 bare mirror 与 `data/market` 硬链接副本；
  `clone_lane()` 用 `git clone --shared` + sparse checkout 排除 `data/market`。
  lane 增量只有少量代码，objects 与数据均全租约一份。
- marker 写在 lane 的 `.git/` 内并登记到 `/work/ref/okx-lane-registry.json`；
  只有“登记 + marker + 过期”三条件同时满足才会被 `sweep()` 删除。
- 未登记且无 marker 的 `/work/okx-merge-*` 只由维护 cell 报告告警，**不会被删**。
  清理 `sweep()` 与压力回收永不触碰 `/work/okx`、`/work/ref` 与凭据目录。

## 清理不再是 bootstrap 一次性动作

控制面 `LeaseManager._monitor_loop()` 每 60s 给 active 租约发一次自包含维护
cell（`okx_hygiene.maintenance_code()`）：租约侧读 `/work` 余量，低于 25 GiB 当轮
记 `OKX-DISK-PRESSURE ALERT` 并立即 sweep；否则周期 sweep。日志固定记回收数、
释放 GiB、剩余 GiB 与未登记目录数。bootstrap 的一次 sweep 只作为启动兜底。
