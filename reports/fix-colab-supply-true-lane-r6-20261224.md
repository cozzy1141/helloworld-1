# COLAB-SUPPLY-TRUE-LANE-R6-DONE — Colab 补台闭环 successor 换形 canary 结算报告

- 分支：`fix/colab-supply-true-lane-r6-20261224`
- Marker：`COLAB-SUPPLY-TRUE-LANE-R6-DONE`
- 仓库：`stickland1101/colab-lab`（workdir `/work/colab-lab`，任务路由 `folder74`）
- 基线：`origin/beta@7146929c28496991f0c875d68db14b16b14cfb46`
- 执行环境：hostname `iZt4ne9ksbcci0hfki66o3Z`；Python `3.13.5`
- 边界：只新增本报告与执行只读 probe；不部署、不改现网 flag、不直推 `main`/`beta`

## 0. 结论摘要

- Gate0 通过：hostname 不是 `hcss-ecs-47d5` 且 `/work` 存在；`/work/colab-lab` 为 git 工作树；fetch 源为 GitHub 直连，pushurl 为 cred broker；磁盘未写入大文件。
- 远端 `beta` 新鲜头已用 `ls-remote` 核验：`7146929c28496991f0c875d68db14b16b14cfb46`。
- provider 真读数：`kaggle` 状态文件 2 个 backend，全部 `active`（health_ok=false）；`colab` 状态文件不存在，active/failed/lost 无法观测，记为 `0/0/0` + `UNKNOWN`，不报 PASS。
- `bringup_backoff` / cooldown / bootstrap 最近失败 `error_code`：当前默认状态文件 `/home/collin/.local/state/colab-lab/rotation.json` 不存在；读不到真值，按要求写确切缺口，不猜。
- 根因/阻塞物：colab provider 状态文件缺失且 rotation 状态文件缺失，补台 active 未观测到；唯一负责人与截止见 §6。未做“仅诊断同形”或原样重派 r5。
- 模块冒烟：`executor_canary --self-test` rc=0（34 cases）。
- 整树 pytest：rc=1（2136 passed, 394 failed, 83 errors）；存量红未归因到本支改动。

## 1. Gate0 与绑仓核验

| 检查 | 实测 | 判定 |
|---|---|---|
| hostname | `iZt4ne9ksbcci0hfki66o3Z`（不是 `hcss-ecs-47d5`） | PASS |
| `/work` | 存在 | PASS |
| `/work/colab-lab` | git 工作树 | PASS |
| fetch 源 | `origin=https://github.com/stickland1101/colab-lab.git (fetch) [tree:0]` | PASS |
| pushurl | `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git (push)` | PASS |
| insteadOf | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:` 等 | PASS |
| 磁盘 | 未写大文件；所有冒烟在 `/tmp` 临时目录 | PASS |

首步与绑仓核验命令原文：

```sh
hostname
ls /work
cd /work/colab-lab
git ls-remote origin refs/heads/beta refs/heads/main
```

输出原文：

```text
iZt4ne9ksbcci0hfki66o3Z
... (ls /work 省略，工作树存在)
7146929c28496991f0c875d68db14b16b14cfb46	refs/heads/beta
4fe440629ac7b29dc463d5fddb48ba5583e39345	refs/heads/main
```

空仓/浅取约束遵守：未全量 clone/fetch，未使用 `--no-filter`/`--unshallow`/`--find-object`/批量 blob；仅用单支显式 refspec：

```sh
git fetch origin '+refs/heads/beta:refs/remotes/origin/beta' --filter=tree:0
```

结果：`rc=0`，`origin/beta` 从 `3c344ae...` 快进到 `7146929c28496991f0c875d68db14b16b14cfb46`。

本支推送前远端不存在：

```sh
git ls-remote origin 'refs/heads/fix/colab-supply-true-lane-r6-20261224'
```

输出原文：空（rc=0）。

## 2. Checkpoint：provider active/failed/lost 真读数

确切命令原文：

```sh
cd /work/colab-lab
python3 - <<'PY'
import json, collections, pathlib
base = pathlib.Path.home() / ".local/state/colab-lab/provider-status"
print("base", base, "exists", base.exists())
for p in sorted(base.glob("*.json")):
    d = json.loads(p.read_text())
    c = collections.Counter(b.get("state") for b in d.get("backends", []))
    print(p.name, "updated_at=", d.get("updated_at"),
          "backends=", len(d.get("backends", [])),
          "counts=", dict(c))
PY
```

输出原文：

```text
base /home/collin/.local/state/colab-lab/provider-status exists True
kaggle.json updated_at= 1800000060 backends= 2 counts= {'active': 2}
```

计数结论：

| provider | active | failed | lost | 状态文件 | 备注 |
|---|---:|---:|---:|---|---|
| kaggle | 2 | 0 | 0 | `/home/collin/.local/state/colab-lab/provider-status/kaggle.json` | 2 个 backend 均 `state=active`，但 `health_ok=false` |
| colab | 0 | 0 | 0 | 不存在 | 文件缺失，计数不可观测；记 `UNKNOWN`，不报 PASS |

colab 租约探测命令原文：

```sh
cd /tmp/colab-r6-worktree
python3 harness/probe_assign.py --list-only
```

输出原文：

```text
没有 token。三种给法任选：
  1) 先跑一次 mcp-server-colab-exec（浏览器授权），再用默认 --token-file 读取
  2) export COLAB_TOKEN=$(...access token...)
  3) python3 probe_assign.py --token <token>
```

退出码：`rc=2`（NO_TOKEN）。因此 colab active>0 未证实。

## 3. 扩展：bringup_backoff / cooldown / bootstrap 最近失败 error_code

确切读取命令原文：

```sh
cd /tmp/colab-r6-worktree
python3 - <<'PY'
import json, pathlib
for p in [
    pathlib.Path.home() / ".local/state/colab-lab/rotation.json",
    pathlib.Path.home() / ".config/colab-lab/rotation.json",
]:
    print(p, "exists=", p.exists())
PY
```

输出原文：

```text
/home/collin/.local/state/colab-lab/rotation.json exists= False
/home/collin/.config/colab-lab/rotation.json exists= False
```

确切缺口：

- 接口/表/日志：控制器没有只读 CLI；状态落盘路径为 `config.state_dir()/rotation.json` = `/home/collin/.local/state/colab-lab/rotation.json`；当前默认 `COLAB_LAB_STATE` 未覆盖，文件不存在。
- 因此当前运行时的 `bringup_backoff`、cooldown、bootstrap 最近失败 `error_code` 全部读不到；不猜测，不把 migration 目录冒充当前状态。
- `/home/collin/migration-20261223/state/colab-lab/rotation.json` 存在但不是当前 `COLAB_LAB_STATE` 绑定路径；仅作非当前参考：`bringup_backoff` 9 个账号、`bootstrap_failure_counts={"bootstrap_cell_error":6,"no_live_kernel":0,"other":30,"staging_failed":66}`、无 cooldown 顶层字段。该参考不作为 current read。

## 4. 冒烟（真跑）

### 4.1 `executor_canary --self-test`

确切命令：

```sh
cd /tmp/colab-r6-worktree
python3 harness/executor_canary.py --self-test
```

结果：`rc=0`，输出末尾原文：

```text
SELFTEST=PASS cases=34
```

### 4.2 整树 pytest

确切命令：

```sh
cd /tmp/colab-r6-worktree
PYTHONPATH=/tmp/pytest-site python3 -m pytest -q
```

结果原文摘要：

```text
394 failed, 2136 passed, 12 skipped, 2 warnings, 83 errors, 70 subtests passed in 475.39s (0:07:55)
```

退出码：`rc=1`。存量红未在本支改动范围内；本支未修改实现代码，未新增测试失败归因。

### 4.3 未跑项 / UNKNOWN

- colab 补台 true lane：`UNKNOWN`（未跑，不报 PASS）。
- `colab` provider active>0 未证实，因此不满足“补台闭环”完成判据。
- PASS_TO_PASS 的 `spawn external + 增长 + lane_notify` 本次未在真实补台环境执行；canary 判据未被本支修改。

## 5. 根因与最小代码修 / 阻塞物

- 根因定位：当前环境缺少 `/home/collin/.local/state/colab-lab/colab.json` provider 状态文件，且 `/home/collin/.local/state/colab-lab/rotation.json` 缺失；因此 colab active/failed/lost 与 bringup/cooldown/bootstrap error_code 均不可读。
- 最小代码修：本支不改判据、不改模块；阻塞物为运行时状态/状态发布缺失，不是 `executor_canary` 判据缺陷。
- 唯一负责人：colab 运行时/状态发布 owner（控制面 keepalive 与 provider status publisher）。
- 截止：2026-12-25 10:00 CST。
- 若后续提供状态文件路径或 `COLAB_LAB_STATE`，应重新执行 §2/§3 命令并更新报告，不得猜。

## 6. 登记面清单

### 6.1 registry / env

- **无新增/修改**。理由：本支只新增报告，不改 `harness/config.py` 注册项、环境变量、capability/lease registry。

### 6.2 双写面

- **无**。理由：未写 DB、日志、远端或共享状态；仅新增 git 受控报告文件。

### 6.3 shadow 出口

- **无新增 shadow 出口**。理由：未修改路由、provider、executor 逻辑；`executor_canary` 的 shadow demotion 判据保持不变。

## 7. 全流程节

1. Gate0 通过后，先执行 hostname + ls /work + cd + ls-remote 核验绑仓。
2. 读取 provider status 真计数（kaggle 2 active；colab 文件缺失）。
3. 尝试读取 rotation 状态；文件缺失，记录确切缺口。
4. 运行模块冒烟与整树 pytest，记录 rc。
5. 写入本报告并推送本支；不推 main/beta，不部署，不改 flag。

## 8. 新问题

- 无超出 §5 已登记阻塞物的新问题。因此本次未发起额外 `lane_notify` 调用；若出现新问题，将按真实 writer 调用，不模拟。

## 9. 启用 / 部署认领（未启用）

- flag：无变更（本支不改现网 flag）。
- 目标：仅报告与只读 probe。
- canary：`executor_canary --self-test` rc=0；colab true lane 仍 UNKNOWN。
- 回滚：删除本报告提交或回退本支即可，无运行时影响。
- 认领人：colab 运行时 owner。
- 截止：2026-12-25 10:00 CST。

---
COLAB-SUPPLY-TRUE-LANE-R6-DONE
