# collect-dash cron 固化结算（2026-12-22）

- 分支：`fix/collect-dash-cron-solidify-20261222`
- 基线：`origin/beta` = `9b9a9b96`（`main` `af26006a` 是其祖先；本支从 beta 拉出，未合 beta）
- Marker：`COLLECT-DASH-CRON-DONE`
- 结论：把 collect-dash cron 的部署入口补成 `--ensure` 三态（已达标静默 / 缺则建 / 坏冲突报错不覆盖），默认真开，新增逃生 env 并登记；未改 collect 逻辑、未加 schema/表、未部署。

## Gate0

| 检查 | 结果 | 证据 |
|---|---|---|
| hostname 不是控制面 `hcss-ecs-47d5` | PASS | 执行端 hostname `85c141f976c9`（会话迁移前 `11699385e335`）；12 位 hex 不单独当沙箱证明，结合下项判断 |
| `/work` 存在 | PASS | `/work` 目录存在 |
| 目标仓是 git 仓 | PASS | 隔离 clone `/work/lane-collectdash-20261222-1797912422-31472`，`git rev-parse --show-toplevel` 正常 |
| remote 经 insteadOf 指向 broker | PASS | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（`/tmp/.gitconfig`） |
| df 充足 | PASS | `overlay 108G ... Avail 106G 3% /` |

## 现网形态（只读）

- 控制面/容器形态：`/etc/cron.d/bridge-collect-dash` 单文件，每分钟一条：
  `flock -n /tmp/bridge-collect-dash.lock` → `docker exec bridge-dash /usr/local/bin/bridge db collect-dash -once`，
  输出追加到 `/home/collin/.local/state/bridge/collect-dash.cron.log`。
  该形态来自仓内 `deploy/cron/bridge-collect-dash.cron` 与此前 `reports/collect-cron-solidify-20261220.md` 的现网记录；无凭据内容。
- 本次执行端无法直接读控制面 `/etc/cron.d` 或 `crontab -l`（沙箱无该视图）：live crontab 内容记为 **UNKNOWN**，不当作 PASS。
- 仓内现有入口（rg 定位）：`deploy/collect-dash-cron/install.sh`、`deploy/cron/bridge-collect-dash.cron`、
  `deploy/test_collect_dash_cron_install.py`、`Makefile` 的 `collect-cron-*`、`deploy/docker/run-control-{compose,docker}.sh` 的 `install.sh --enable/--check`。

## 改动

| 文件 | 改动 |
|---|---|
| `deploy/collect-dash-cron/install.sh` | 新增 `--ensure` 三态；新增逃生开关 `BRIDGE_COLLECT_DASH_CRON_DISABLED`（`--ensure`/`--enable` 均生效）；抽出 `atomic_install_target` 复用原子写；`--status` 显示开关状态；usage 改为按内容边界截取 |
| `deploy/cron/bridge-collect-dash.cron` | 仅头部说明：`--ensure`、逃生开关、双写退出条件；调度行未变（等价 cron 定义） |
| `deploy/test_collect_dash_cron_install.py` | 新增 ensure 三态/幂等静默/冲突不覆盖、逃生开关移除与恢复测试 |
| `docs/lifecycle-registry.md` | env registry 登记逃生 env；kill-switch 表登记同一开关 |
| `Makefile` | `collect-cron-install` 从 `--enable` 改为 `--ensure`（只改这一行，非 7797 hunk） |

`ensure` 三态：
1. target 与仓库源一致：**静默 rc=0**，不写文件、不改 mtime。
2. target 缺失：原子创建一次，并确保日志父目录/文件存在，打印“已确保（新建）”。
3. target 存在但不一致：stderr 报“冲突”，**不覆盖**，rc=1；审计后用 `--enable` 显式接管，或 `--disable` 后重跑。

逃生开关：`BRIDGE_COLLECT_DASH_CRON_DISABLED=1|true|yes|on` → 移除受管 target 并保持关闭（第二次静默）；
`0|false|no|off|unset` → 保持默认开启。cron 文件本身读不到该 env，开关由部署脚本在部署时执行。

## 登记面

- `docs/lifecycle-registry.md:58`（env registry）：
  `BRIDGE_COLLECT_DASH_CRON_DISABLED | unset (cron enabled) | deploy/collect-dash-cron/install.sh:51,57-62,158,200 | ...`
- `docs/lifecycle-registry.md:193`（kill-switch）：`collect-dash-cron-disabled`，默认 ON，`1/true/yes/on` 移除，回滚 = unset/0 后重跑 `--ensure`。
- 校验器：`python3 scripts/validate-lifecycle-registry.py` 对本支 rc=1，唯一 RED 是
  `disk-retention-dryrun-owner: Expires 2026-12-29 is 8d after 2026-12-21, max for shadow is 7d`；
  同一 RED 在干净 `origin/beta` 上原样存在（rc=1），不是本支引入，归 retention owner。

## 双写面退出条件

手装 cron 与仓内固化定义在迁移期可能同时调度 collect-dash。退出条件已写进
`deploy/collect-dash-cron/install.sh` 头部与 `deploy/cron/bridge-collect-dash.cron` 头部：
**受管 `/etc/cron.d/bridge-collect-dash` 部署完成后，删除同命令的手装 crontab 条目；owner = keeper。**
本支不改 collect 逻辑，也不在无人值守时删手装条目。

## 冲突面（在飞 7796 disk-retention / 7797 merge）

对以下在飞分支逐个 `git diff --name-only origin/beta...origin/<branch>` 后 rg 过滤本支文件：

- `fix/disk-retention-20261222`（ff318ee4）：无重叠。
- `fix/merge-bridge-batch-20261222-1133`（4de255e8）：无重叠。
- `fix/next-train-trial-merge-20261222`（c4eb18fd，合并预演）：**文件级重叠** `Makefile`、`deploy/docker/run-control-compose.sh`、`deploy/docker/run-control-docker.sh`、`docs/lifecycle-registry.md`。
- `fix/merge-pool-retention-20261222`（90b09a3f）：无重叠。
- `fix/merge-pool-retention-b-20261222`（020f9ff2）：无重叠。

处理：只做非重叠部分。`Makefile` 只改第 58 行（7797 的 hunk 在第 23 行上下文与第 103 行以后）；registry 只改 env registry 段与 kill-switch 表尾（7797 改的是 shadow/dual-write 表）；`run-control-compose.sh` / `run-control-docker.sh` **本支不动**，其 `--enable` → `--ensure` 接线留给 keeper 下轮合批后处理。

## 验收

### 1) 冷启 ensure 两遍（/tmp 隔离目录）

```
$ bash deploy/collect-dash-cron/install.sh --ensure --cron-dir /tmp/collect-ensure-RaQUww/cron.d --log /tmp/collect-ensure-RaQUww/log/collect.log
已确保（新建）：/tmp/collect-ensure-RaQUww/cron.d/bridge-collect-dash
* * * * * root /usr/bin/flock -n /tmp/bridge-collect-dash.lock /usr/bin/docker exec bridge-dash /usr/local/bin/bridge db collect-dash -once >> /home/collin/.local/state/bridge/collect-dash.cron.log 2>&1
日志：/tmp/collect-ensure-RaQUww/log/collect.log
rc1=0
$ bash deploy/collect-dash-cron/install.sh --ensure --cron-dir /tmp/collect-ensure-RaQUww/cron.d --log /tmp/collect-ensure-RaQUww/log/collect.log
rc2=0  stdout=[]  stderr=[]
```

### 2) 逃生开关实测

```
$ BRIDGE_COLLECT_DASH_CRON_DISABLED=1 bash deploy/collect-dash-cron/install.sh --ensure --cron-dir /tmp/collect-ensure-RaQUww/cron.d --log /tmp/collect-ensure-RaQUww/log/collect.log
已禁用（BRIDGE_COLLECT_DASH_CRON_DISABLED）：已移除 /tmp/collect-ensure-RaQUww/cron.d/bridge-collect-dash
rc3=0
$ BRIDGE_COLLECT_DASH_CRON_DISABLED=1 bash deploy/collect-dash-cron/install.sh --ensure --cron-dir /tmp/collect-ensure-RaQUww/cron.d --log /tmp/collect-ensure-RaQUww/log/collect.log
rc4=0  stdout=[]  stderr=[]
$ bash deploy/collect-dash-cron/install.sh --ensure --cron-dir /tmp/collect-ensure-RaQUww/cron.d --log /tmp/collect-ensure-RaQUww/log/collect.log
已确保（新建）：/tmp/collect-ensure-RaQUww/cron.d/bridge-collect-dash
rc5=0
```

### 3) 坏冲突不覆盖

```
$ bash deploy/collect-dash-cron/install.sh --ensure --cron-dir /tmp/collect-ensure-RaQUww/cron.d --log /tmp/collect-ensure-RaQUww/log/collect.log
冲突：/tmp/collect-ensure-RaQUww/cron.d/bridge-collect-dash 已存在且与仓库源不同；ensure 不覆盖。先审计 diff，再用 --enable 显式接管，或 --disable 后重跑。
conflict_rc=1  unchanged=yes
```

### 4) collect 入口真跑一轮（rc 原文）

用真实编译的 `bridge`、真实 SQLite、fixture 输入：

```
$ go build -o /tmp/collect-fixture-Nc3z4L/bridge ./cmd/bridge
$ /tmp/collect-fixture-Nc3z4L/bridge db collect-dash -once -json -db /tmp/collect-fixture-Nc3z4L/bridge.db \
    -backends .../backends.json -leases .../leases.json -colab-lease .../colab-lease.json \
    -kaggle-lease .../kaggle-lease.json -modelscope-lease .../modelscope-lease.json \
    -modelscope-ai-lease .../modelscope-ai-lease.json -sessions .../sessions.jsonl
collect_rc=0
{"ok": true, "target": "/tmp/collect-fixture-Nc3z4L/bridge.db", "components": {"present": true, "rows": 2}, "leases": {"present": true, "rows": 3, "live_rows": 0}, "sessions": {"present": true, "rows": 1}, "events": {"present": true, "rows": 3}, "telemetry": {"present": true, "rows": 3}}
stderr=[]
-rw------- 1 root root 933888 Dec 22 04:15 /tmp/collect-fixture-Nc3z4L/bridge.db
```

另跑一轮空源（冷启最小形态）：`collect_rc=0`，`ok=true`，缺失文件进 `skipped`，DB 933888 bytes，未伪造观测。

## 整树门

```
go build ./...   rc=0
go vet ./...     rc=0
```

## 模块冒烟

- 模块：`cmd/bridge` `db collect-dash` + `internal/dashcollect`（真实二进制、真实 SQLite 写入）。
- 命令：见“验收 4)”。
- rc 原文：`collect_rc=0`，`ok=true`，components=2 / leases=3 / sessions=1 / events=3 / telemetry=3，stderr 空。
- 仅 unit/build 不算：本项是真实子命令运行与真实 DB 文件写入，不是只跑单测。

## 全流程

### 碰的资源

- 仓内文件：`deploy/collect-dash-cron/install.sh`、`deploy/cron/bridge-collect-dash.cron`、`deploy/test_collect_dash_cron_install.py`、`docs/lifecycle-registry.md`、`Makefile`、本报告。
- 远端：只推 `fix/collect-dash-cron-solidify-20261222`；未合 beta、未部署、未改控制面 crontab。
- 隔离目录：`/work/lane-collectdash-20261222-1797912422-31472`（仓工作区）、`/tmp/collect-ensure-*`、`/tmp/collect-run-*`、`/tmp/collect-fixture-*`（验收）。

### 不存在怎么办

- 控制面 live crontab 不可读 → 记 UNKNOWN，依据仓内定义与此前报告，不假装实测。
- `/home/collin/.local/state/bridge` 在执行端不存在 → 不创建生产状态；验收只用 /tmp 隔离目录。
- 需要的 in-flight 分支不存在 → 跳过并注明，不臆测重叠。
- 部署目标 `/etc/cron.d/bridge-collect-dash` 不存在 → `--ensure` 创建；父目录不存在 → 创建。

### PLAN / 欠账

- 池子：collect-dash 的组件/租约/会话/事件池来源未改；无新池、无新表。
- 显示：dash 显示链路未改。
- 欠账 1：`deploy/docker/run-control-compose.sh`、`run-control-docker.sh` 仍用 `--enable`；与 7797 预演文件重叠，keeper 合批后切 `--ensure`。
- 欠账 2：控制面手装 crontab 条目需在部署后删除（owner keeper）；执行端无法核验或删除。
- 欠账 3：lifecycle registry 既有 RED（disk-retention-dryrun-owner）归 retention owner，本支不修。

## 新问题

1. **会话迁移丢隔离目录**：上一 turn 网关错误触发会话迁移，`/tmp/lane-collectdash-dir` 与 `/work/lane-collectdash-*` 隔离 clone 丢失。已按磁盘现状继续：从已推 checkpoint 分支重新隔离 clone，并按原编辑内容重放改动；未重做已完成的分析。已推 checkpoint 仍在远端，未丢历史。
2. **registry 既有 RED**：见“登记面”，`origin/beta` 同样失败，不是本支引入。
3. **live cron 不可核**：执行端无控制面 crontab 视图，记 UNKNOWN。

## 自核

- 远端只推本支：`git ls-remote --heads origin fix/collect-dash-cron-solidify-20261222`。
- 头 ≠ 基线 `9b9a9b96`，且独有提交 > 0（checkpoint + 改动 + 本结算）。
- 未合 beta、未合 main、未部署。
