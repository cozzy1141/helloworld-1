# collect install fail-loud + shadow date single truth（2026-12-22）

- Lane：`fix/collect-install-fail-loud-20261222`
- Marker：`COLLECT-INSTALL-FAIL-LOUD-DONE`
- 仓库/基线：`bridge`，`beta @ 5b00853f`（`5b00853fdad984a7f59050650d58a02a8170c3cb`）
- 范围：修 7807 独立抽核退回项——7799 的 `install.sh` 安装失败被吞 + 无 crontab 双写判定；7800 残留的 shadow 日期双真相。只推本支，未合 main，未部署。
- 结论：错误 cron-dir 下 `--ensure/--enable` 现在 rc=2、不打印成功、目标/日志都不存在；crontab 双写可判定（none/dual-write/UNKNOWN，手装条目只报不删，owner keeper）；`shadow.exit_date` 统一为 registry 登记的 `2026-12-28`，validator GREEN。整树 build/vet 与相关模块真跑全绿。

## Gate0 正面落点

| 检查 | 实测 | 判定 |
|---|---|---|
| hostname 不是控制面 `hcss-ecs-47d5` | `33407aeafef5`（12 位 hex 本身不单独证明沙箱，继续正面核验） | PASS |
| `/work` 存在且目标仓是 git 仓 | `/work` 存在；`/work/bridge` 为 git 工作树（`git rev-parse --show-toplevel` = `/work/bridge`） | PASS |
| remote 经 insteadOf 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`；`url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` 覆盖 `https://github.com/`、`git@github.com:` | PASS（未匿名直连私仓） |
| df 充足 | `overlay 108G 3.0G 105G 3% /` | PASS |
| 凭据 | 未读取/输出/复制任何凭据值；git 凭据由 broker helper 提供 | PASS |

## 退回项 1：7799 错误 cron-dir 安装失败被吞（验收先行）

基线复现（旧代码，`--ensure`，cron-dir 是一个普通文件）：

```text
$ bash deploy/collect-dash-cron/install.sh --ensure --cron-dir /tmp/.pi/agent/sessions/tmp/tmp.Du8WclNVg4/not-a-dir --log /tmp/.pi/agent/sessions/tmp/tmp.Du8WclNVg4/log
install: cannot create directory ‘/tmp/.pi/agent/sessions/tmp/tmp.Du8WclNVg4/not-a-dir’: File exists
mktemp: failed to create file via template ‘/tmp/.pi/agent/sessions/tmp/tmp.Du8WclNVg4/not-a-dir/.bridge-collect-dash.XXXXXX’: Not a directory
deploy/collect-dash-cron/install.sh: line 135: : No such file or directory
chmod: cannot access '': No such file or directory
mv: cannot stat '': No such file or directory
已确保（新建）：/tmp/.pi/agent/sessions/tmp/tmp.Du8WclNVg4/not-a-dir/bridge-collect-dash
* * * * * root /usr/bin/flock -n /tmp/bridge-collect-dash.lock /usr/bin/docker exec bridge-dash /usr/local/bin/bridge db collect-dash -once >> /home/collin/.local/state/bridge/collect-dash.cron.log 2>&1
日志：/tmp/.pi/agent/sessions/tmp/tmp.Du8WclNVg4/log
RC=0
```

失败夹具（新增于 `deploy/test_collect_dash_cron_install.py`）：

- `test_unusable_cron_dir_fails_loud_for_ensure_and_enable`：`--ensure` 与 `--enable` 都必须 rc!=0、不得含“已确保（新建）/已安装”、目标与日志都不得存在。
- 旧实现：两测试均 FAILED（`FAILED (failures=2)`）；修复后：`Ran 13 tests ... OK`。

修复后同一错误目录（真跑）：

```text
$ bash deploy/collect-dash-cron/install.sh --ensure --cron-dir /tmp/collectloud.bs1FkK/not-a-dir --log /tmp/collectloud.bs1FkK/wrong.log
install: cannot create directory ‘/tmp/collectloud.bs1FkK/not-a-dir’: File exists
无法创建目标目录：/tmp/collectloud.bs1FkK/not-a-dir
RC=2
target ABSENT
LOG_ABSENT

$ bash deploy/collect-dash-cron/install.sh --enable --cron-dir /tmp/collectloud.bs1FkK/not-a-dir --log /tmp/collectloud.bs1FkK/wrong2.log
install: cannot create directory ‘/tmp/collectloud.bs1FkK/not-a-dir’: File exists
无法创建目标目录：/tmp/collectloud.bs1FkK/not-a-dir
RC=2
LOG_ABSENT
```

实现：`atomic_install_target` 对 `install -d`/`mktemp`/写入/chmod/`mv` 逐步显式返回 2（不依赖被调用点关闭的 `set -e`），调用方区分 0=写入、1=已一致、其他=失败退出；写后 `verify_target_matches` 重新读目标并与仓库源 `cmp`，不一致即失败，成功行只在其后打印。

## 退回项 2：crontab 双写判定

`install.sh` 新增 `--crontab-check` / `--no-crontab-check`：

- 默认只对真实 `/etc/cron.d` 目标检查（`--cron-file`/自定义 `--cron-dir` 需显式 `--crontab-check`，避免拿开发机个人 crontab 干扰测试）。
- `crontab -l` 可读：过滤注释/空行后匹配 `collect-dash` → `none` / `dual-write`。
- 无 `crontab` 命令、读取报错且不是“no crontab” → `UNKNOWN`（明确不当作“无手装条目”）。
- `--ensure/--enable`：发现双写只 warn，仍安装受管文件；`--check`：发现双写 rc=1；`--status`：打印 none/dual-write/UNKNOWN。
- 本工具**从不删除**手装 crontab 条目；双写退出由 keeper 在受管文件部署后手工删除。

真跑（fake `crontab` 注入 PATH）：

```text
$ PATH=<fake-bin>:$PATH bash deploy/collect-dash-cron/install.sh --status --crontab-check --cron-dir <tmp>/cron.d --log <tmp>/log
== crontab ==
dual-write：crontab 仍有手工 collect-dash 条目（owner keeper 删除）：
  * * * * * root /usr/bin/docker exec bridge-dash /usr/local/bin/bridge db collect-dash -once
RC=0

$ ... --check --no-db-check --crontab-check ...
dual-write：crontab 仍有手工 collect-dash 条目；删除后再 check（owner keeper）：
  * * * * * root /usr/bin/docker exec bridge-dash /usr/local/bin/bridge db collect-dash -once
RC=1

$ ... --ensure --crontab-check ...
警告：crontab 仍有手工 collect-dash 条目（dual-write）；受管文件部署后请删除（owner keeper）：
  * * * * * root /usr/bin/docker exec bridge-dash /usr/local/bin/bridge db collect-dash -once
RC=0

$ ... --status --crontab-check ...   # crontab 读取失败
== crontab ==
UNKNOWN：无法读取 crontab（不当作无手装条目）
RC=0
```

## 退回项 3：7800 残留 shadow 日期双真相

单一真相源取 registry 登记值 `2026-12-28`（7 天 hard expiry，base 2026-12-21）：

| 文件 | 改动 |
|---|---|
| `deploy/disk-retention-policy.json:141` | `shadow.exit_date` `2026-12-29` → `2026-12-28` |
| `deploy/disk-retention.py`（shadow 文档缺省回退） | 缺省 `2026-12-29` → `2026-12-28`，不再留第二个值 |
| `docs/disk-retention.md` | shadow 出口文档同步 `2026-12-28` |
| `docs/lifecycle-registry.md` | `disk-retention-dryrun-owner` 行注明 policy 与该 hard expiry 一致（原“exceeds shadow max”注记已不成立） |

同步核（policy / registry Expires / docs 三处）：

```text
policy=2026-12-28 registry_Expires=2026-12-28 docs=2026-12-28 sync=PASS
```

validator：

```text
$ python3 scripts/validate-lifecycle-registry.py
GREEN registry=docs/lifecycle-registry.md rows=105 cap=42 dead-code=7 dual-write=13 kill-switch=21 shadow=14 workaround=8
VALIDATOR_RC=0
```

历史报告中的 `2026-12-29` 原文不改（不可变历史）；`deploy/ docs/ scripts/ Makefile` 已无 `2026-12-29` 残留（`rg` = NONE）。

## 登记面清单

- **registry shadow 行**：`disk-retention-dryrun-owner` Expires 仍为 `2026-12-28`，说明改为 `policy shadow.exit_date=2026-12-28 matches this hard expiry`。
- **policy 文件同步**：见上 `sync=PASS`；policy 全文件只有 1 行变化。
- **env 不变**：`git diff 5b00853f -- docs/lifecycle-registry.md` 只有该 shadow 行一删一增，未动 env registry / kill-switch / 新增 env。
- **双写手装 crontab**：欠账 owner=`keeper`；本支只做判定与告警，不删除。
- **冲突面（7808/7809 merge 批）**：
  - `fix/merge-bridge-batch-20261222-1248`（含 7808 `fix/collect-cron-ensure-wire`）：文件级重叠 `deploy/test_collect_dash_cron_install.py`（7808 改 `test_deploy_scripts_and_makefile_wire_collect_cron` 的 `--enable`→`--ensure` 断言；本支只在更早位置新增两个测试方法，hunk 不重叠）与 `docs/lifecycle-registry.md`（1248 改 reconciler 行；本支只改 `disk-retention-dryrun-owner` 行，无行重叠）。`run-control-compose.sh`/`run-control-docker.sh` 的两行 `--enable` 本支**未动**，留给 1248 合批。
  - `fix/merge-bridge-batch-20261222-1230`：已在基线 `5b00853f` 中（7800/7799/7796/7793/7798），无新增冲突。
  - **7809**：仓内没有标记为 7809 的分支/报告/提交，**UNKNOWN**，不合并不算 PASS；合批前必须重新按文件核。当前并行的 `fix/disk-retention-prod-verify-20261222` 只加报告，与本支代码文件无重叠。
- **schema**：无 schema / 无新表 / 无 migration。

## 整树门

```text
$ go build ./...
BUILD_RC=0
$ go vet ./...
VET_RC=0
```

## 模块冒烟（真跑，不是只 unit/build）

模块：`deploy/collect-dash-cron/install.sh`（cron 安装器真实文件写入/删除）。

四态确切命令与 rc 原文（隔离目录 `/tmp/collectloud.bs1FkK`）：

```text
# 1) 正常 --ensure：新建
$ bash deploy/collect-dash-cron/install.sh --ensure --cron-dir /tmp/collectloud.bs1FkK/cron.d --log /tmp/collectloud.bs1FkK/state/collect.log
已确保（新建）：/tmp/collectloud.bs1FkK/cron.d/bridge-collect-dash
* * * * * root /usr/bin/flock -n /tmp/bridge-collect-dash.lock /usr/bin/docker exec bridge-dash /usr/local/bin/bridge db collect-dash -once >> /home/collin/.local/state/bridge/collect-dash.cron.log 2>&1
日志：/tmp/collectloud.bs1FkK/state/collect.log
RC=0

# 1b) 再跑 --ensure：静默、无写入
RC=0 stdout=[] stderr=[]

# 2) 错误 cron-dir（文件）--ensure / --enable
RC=2 / RC=2；target ABSENT；log ABSENT（见上节原文）

# 3) 内容冲突 --ensure：不覆盖
$ bash deploy/collect-dash-cron/install.sh --ensure --cron-dir /tmp/collectloud.bs1FkK/cron.d --log /tmp/collectloud.bs1FkK/state/collect.log
冲突：/tmp/collectloud.bs1FkK/cron.d/bridge-collect-dash 已存在且与仓库源不同；ensure 不覆盖。先审计 diff，再用 --enable 显式接管，或 --disable 后重跑。
RC=1

# 4) 禁用逃生 --ensure
$ BRIDGE_COLLECT_DASH_CRON_DISABLED=1 bash deploy/collect-dash-cron/install.sh --ensure --cron-dir /tmp/collectloud.bs1FkK/cron.d --log /tmp/collectloud.bs1FkK/state/collect.log
已禁用（BRIDGE_COLLECT_DASH_CRON_DISABLED）：已移除 /tmp/collectloud.bs1FkK/cron.d/bridge-collect-dash
RC=0
# 再跑
RC2=0
TARGET_REMOVED
```

模块：`deploy/disk-retention.py`（真实 dry-run + shadow JSON 写入）：

```text
$ python3 deploy/disk-retention.py --root <tmp>/root --config deploy/disk-retention-policy.json --disk-free-gib 100 --state <tmp>/state --lock <tmp>/lock --no-alert --shadow-records <tmp>/state/shadow.json --heartbeat <tmp>/state/heartbeat.json
RC=0
shadow exit_date= 2026-12-28 owner= keeper/main-session (hcss-ecs-47d5 control-plane owner)
```

测试面：

```text
python3 deploy/test_collect_dash_cron_install.py      Ran 13 tests ... OK    RC=0
python3 deploy/test_disk_retention.py                 Ran 19 tests ... OK    RC=0
python3 deploy/test_disk_retention_cron_install.py    Ran 12 tests ... OK    RC=0
python3 scripts/validate-lifecycle-registry.py        GREEN ...              RC=0
```

仅 unit/build 不算：以上包含真实安装器文件写入/删除、真实 shadow JSON 落盘与 crontab 判定路径。

## 全流程

### 碰的资源

- 仓内文件：`deploy/collect-dash-cron/install.sh`、`deploy/test_collect_dash_cron_install.py`、`deploy/disk-retention-policy.json`、`deploy/disk-retention.py`、`docs/disk-retention.md`、`docs/lifecycle-registry.md`、本报告。
- 远端：只推 `fix/collect-install-fail-loud-20261222`；未合 beta/main，未部署。
- 临时目录：`/tmp/collectloud.*`、`/tmp/crontabdetect.*`、`/tmp/shadowdate.*`（验收后删除）。
- 未碰生产 cron/systemd/DB/镜像/容器，未读写任何凭据。

### 不存在怎么办

- 7809 merge 批在仓内无法定位 → 记 **UNKNOWN**，不臆测；合批前按文件重核。
- 控制面 live crontab 在执行端不可见 → 判定逻辑用 fake crontab 真跑验证；生产 live 状态记 **UNKNOWN**，不当作 PASS。
- `/home/collin/.local/state` 等控制面状态不在执行端 → 验收只用 /tmp 隔离目录，不伪造生产状态。
- policy / registry 文件缺失 → 同步核与 validator 直接失败，不伪造 GREEN。

### PLAN / 欠账

1. 受管 `/etc/cron.d/bridge-collect-dash` 部署后，keeper 删除手装 crontab 同命令条目（双写退出；本支只告警）。
2. 7809 merge 批身份与文件冲突待合批时重核（当前 UNKNOWN）。
3. 控制面 live crontab 与 `--apply` cutover/ack 仍由 keeper 在控制面执行；执行端不可见，记 UNKNOWN。
4. retention shadow 的 2026-12-28 hard expiry 与到期退出仍归 retention owner；本支只统一日期真相，不延期。

## 新问题

1. **7809 无法在仓内定位**：没有对应分支/报告/提交，冲突面只能对 1248（含 7808）、1230 和当前并行分支核对；7809 本身 UNKNOWN。
2. **live crontab 不可见**：执行端无控制面 crontab 视图，生产是否仍有手装条目只能由控制面 `crontab -l` 确认，记 UNKNOWN。

## 自核

- 只推本支：`git ls-remote --heads origin fix/collect-install-fail-loud-20261222`。
- 分支头 ≠ 基线 `5b00853f`，且 `git rev-list --count 5b00853f..HEAD` > 0。
- 未合 beta/main、未部署、未改任何不可变历史报告。
