# Merge batch next-0703 · colab-lab · 2026-12-23

- Lane / 分支：`fix/merge-colab-next-0703-20261223`
- Marker：**`MERGE-COLAB-NEXT-0703-DONE`**
- Repo：`colab-lab`
- 隔离目录：`/work/colab-merge0703`（唯一批号后缀；未使用共享 checkout 写）
- 会话临时目录：`/tmp/lane-merge-colab-0703-6bae7b02/`
- 基线 beta（合前）：`e212dded82c0ef2cda9b934f13d67294c93abc41`
- 源支：
  - 8157 `fix/unicom-canary-verify-r3-20261223@7e3e38205f5e976784cb7c8fa9a61e03bdbb0275`
  - 8168 `fix/kaggle-supply-check-20261223@930657e4d0c183d33ce589b030dfef4938772c43`
- 性质：把 8157 与 8168 合入 `beta`；只推 `beta` 一次，不合 `main`，不部署。

## 0. Gate0 与同仓单写者核验

| 检查 | 实测 | 结果 |
|---|---|---|
| 落租约宿主 | `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`；`hostname=85b9a96b6098`（12-hex 仅提示，不单独当沙箱证明）；`workspace_info` remote_root=`/work/colab-lab` | PASS |
| `/work` 存在且目标为 git 仓 | `/work` 存在；`/work/colab-lab` 为 git 工作树；隔离 clone `/work/colab-merge0703` 建在 `/work` | PASS |
| remote 经 `insteadOf` 指向 broker | `/work/colab-lab` 与本 clone 的 origin 均为 `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`git config --get-regexp 'url\..*\.insteadof'` 4 条重写 GitHub/CNB HTTPS+SSH | PASS |
| 磁盘 | `df -h /work` → overlay 108G，Avail 104G（≥20G） | PASS |
| 凭据 | 全程经 capability broker；日志/报告/提交不含任何真实凭据值 | PASS |
| 同仓 merge 在飞检查 | `ps` 无其他 colab merge 进程；`ls-remote` 最新 merge 支 `0303/0418/0518/0603/0633` 均经 `git merge-base --is-ancestor` 核实为 `beta@e212dde` 祖先；本 lane 目标支推送前远端不存在 | PASS |

## 1. 合前源支核验（ls-remote + 单支 fetch）

```text
$ git ls-remote origin refs/heads/beta \
    refs/heads/fix/unicom-canary-verify-r3-20261223 \
    refs/heads/fix/kaggle-supply-check-20261223
e212dded82c0ef2cda9b934f13d67294c93abc41  refs/heads/beta
7e3e38205f5e976784cb7c8fa9a61e03bdbb0275  refs/heads/fix/unicom-canary-verify-r3-20261223
930657e4d0c183d33ce589b030dfef4938772c43  refs/heads/fix/kaggle-supply-check-20261223
$ git rev-list --count origin/beta..origin/fix/unicom-canary-verify-r3-20261223
2
$ git rev-list --count origin/beta..origin/fix/kaggle-supply-check-20261223
2
```

| 源支 | 存在/头 | 与 beta 关系 | 独有提交 | marker | 冒烟证据 | 合并预判 |
|---|---|---|---|---|---|---|
| `fix/unicom-canary-verify-r3-20261223` | 存在；`7e3e382` | 非祖先，独有 2 | `59e72fb` checkpoint、`7e3e382` report | 报告头部 `Marker: UNICOM-CANARY-VERIFY-R3-DONE` | 报告含真实 CLI/fixture 冒烟节与 rc=0 | `merge-tree --write-tree` rc=0，无冲突 |
| `fix/kaggle-supply-check-20261223` | 存在；`930657e` | 非祖先，独有 2 | `b42aa24` checkpoint、`930657e` fix | 报告 `KAGGLE-SUPPLY-CHECK-DONE` | 报告含真启动 autostart 冒烟节与 rc=0 | `merge-tree --write-tree` rc=0，无冲突 |

两支改动文件互不重叠，无已祖先跳过项，无冲突跳过项。源支保留与后续清理见第 4 节。

## 2. 合并（--no-ff，无冲突、未强解）

从 `origin/beta@e212dde` 开本支后逐支合并：

```text
$ git merge --no-ff origin/fix/unicom-canary-verify-r3-20261223 \
    -m "Merge fix/unicom-canary-verify-r3-20261223 into beta (no-ff; merge-colab-next-0703; 8157)"
Merge made by the 'ort' strategy.
 reports/unicom-canary-verify-r3-20261223.md | 231 +++++++++++++++++++
 reports/unicom-canary-verify-r3-20261223/smoke_canary_slice.py | 156 +++++++++++++++++
 2 files changed, 387 insertions(+)
$ git merge --no-ff origin/fix/kaggle-supply-check-20261223 \
    -m "Merge fix/kaggle-supply-check-20261223 into beta (no-ff; merge-colab-next-0703; 8168)"
Merge made by the 'ort' strategy.
 harness/kaggle_autostart.py             |  14 ++++
 reports/kaggle-supply-check-20261223.md | 114 +++++++++++++++
 tests/test_kaggle_autostart.py          |  42 +++++++++++
 3 files changed, 170 insertions(+)
```

- 8157 合并提交：`4adb53be9cbe9d6b49a0932cb7b16ca4db388d77`
- 8168 合并提交：`2d340418479573eda8cb51cb87e33e7fed459c08`
- 合并树合计净增 557 行（5 文件），无冲突、无强解。
- checkpoint 已先推本 lane 分支 `fix/merge-colab-next-0703-20261223@2d34041`，远端自核一致。

## 3. 合后测试与真实冒烟

### 3.1 定向回归

```text
$ python3 -m pytest -q -p no:cacheprovider \
    tests/test_kaggle_autostart.py \
    tests/test_kaggle_autostart_deploy_20261222.py \
    tests/test_kaggle_lead_stagger_20261215.py
37 passed in 88.30s (0:01:28)
TARGET_TESTS_RC=0
```

### 3.2 修改模块真实冒烟（非仅 unit/build）

**模块 A：`harness/kaggle_autostart.py`（真启动 CLI/真拉起控制器子进程）**

夹具仅写会话临时目录，`accounts.json` 只含 `enabled:false` 夹具账号，不触网、不读真实凭据。

```text
$ HOME=/tmp/lane-merge-colab-0703-6bae7b02/kaggle-smoke/home \
  COLAB_LAB_STATE=/tmp/lane-merge-colab-0703-6bae7b02/kaggle-smoke/state \
  python3 -m harness kaggle-autostart --root /work/colab-merge0703 \
    --lease-file /tmp/lane-merge-colab-0703-6bae7b02/kaggle-smoke/kaggle-lease.json \
    --state-dir /tmp/lane-merge-colab-0703-6bae7b02/kaggle-smoke/state \
    --log /tmp/lane-merge-colab-0703-6bae7b02/kaggle-smoke/logs/kaggle-controller.log \
    --proc-root /tmp/lane-merge-colab-0703-6bae7b02/kaggle-smoke/proc \
    --now 1800000000 --dry-run --json
{"action": "would_launch", ... "threshold_s": 900 ...}
DRYRUN_RC=0

$ HOME=.../kaggle-smoke2/home COLAB_LAB_STATE=.../kaggle-smoke2/state \
  python3 -m harness kaggle-autostart --root /work/colab-merge0703 \
    --lease-file .../kaggle-smoke2/kaggle-lease.json --state-dir .../kaggle-smoke2/state \
    --log .../kaggle-smoke2/logs/kaggle-controller.log \
    --accounts-file .../kaggle-smoke2/accounts.json --interval 1 --backoff 1 --json
ACTION=launched SPAWNED_PID=28756 ONESHOT_RC=0
LEASE_EXISTS=True LEASE_MTIME_AGE_S=0.82
state/kaggle-autostart.json mode=0o600
logs/kaggle-controller.log mode=0o600
CHILD_ALIVE_BEFORE_TERM=true
PID_GONE=true
LEFTOVER=false
```

**模块 B：8157 随支提交的 unicom canary slice 冒烟脚本（真跑 bridge CLI 子进程 + 真跑 canary preflight + 真起 loopback stub health）**

```text
$ (cd /work/bridge && go build -o /tmp/lane-merge-colab-0703-6bae7b02/bridge-smoke ./cmd/bridge)
$ /tmp/lane-merge-colab-0703-6bae7b02/bridge-smoke --version
bridge dev
$ python3 reports/unicom-canary-verify-r3-20261223/smoke_canary_slice.py \
    --bridge-bin /tmp/lane-merge-colab-0703-6bae7b02/bridge-smoke \
    --canary-dir /tmp/lane-merge-colab-0703-6bae7b02/ref-bridge/deploy/canary/unicom-canary \
    --work-dir /tmp/lane-merge-colab-0703-6bae7b02/unicom-smoke
ASSERT-OK A pin=agent rc=0
ASSERT-OK A pin=agent exactly-one-candidate n=1
ASSERT-OK A pin=agent resolves-unicom-win
ASSERT-OK A pin=unicom rc=0
ASSERT-OK A pin=unicom exactly-one-candidate n=1
ASSERT-OK A pin=unicom resolves-unicom-win
ASSERT-OK A pin=unicom-win rc=0
ASSERT-OK A pin=unicom-win exactly-one-candidate n=1
ASSERT-OK A pin=unicom-win resolves-unicom-win
ASSERT-OK A control pin=colab rejected
ASSERT-OK B preflight accepts duplicate aliases (gap reproduced)
ASSERT-OK B scheduler lists both aliases n=2
SMOKE-SUMMARY failures=0
COMMITTED_SMOKE_RC=0

$ (cd /tmp/.../ref-bridge && BRIDGE_SESSION_TMP=/tmp/... bash scripts/acceptance-unicom-canary-prep-20261221.sh)
ACCEPTANCE SUMMARY pass=62 fail=0
ACCEPTANCE_RC=0
```

冒烟判定：**PASS（本地真实 CLI/子进程路径）**。真实 `unicom-win` 机台 state 在本租约不可达，保持 **UNKNOWN**；kaggle 真实线上慢 push/长上传与 30min 现网验收未执行，保持 **UNKNOWN**；不以本地冒烟替代生产验收。

## 4. 源支删除尝试与 403 清单

合并与冒烟后逐支尝试远端删除，均被 broker 返回 HTTP 403，未绕过保护：

```text
$ git push origin --delete fix/unicom-canary-verify-r3-20261223
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
DELETE_SRC_RC=1
$ git push origin --delete fix/kaggle-supply-check-20261223
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
DELETE_SRC_RC=1
$ git ls-remote origin \
    refs/heads/fix/unicom-canary-verify-r3-20261223 \
    refs/heads/fix/kaggle-supply-check-20261223
930657e4d0c183d33ce589b030dfef4938772c43  refs/heads/fix/kaggle-supply-check-20261223
7e3e38205f5e976784cb7c8fa9a61e03bdbb0275  refs/heads/fix/unicom-canary-verify-r3-20261223
```

403 / 保留清单（头保持不变）：

- `fix/unicom-canary-verify-r3-20261223` @ `7e3e38205f5e976784cb7c8fa9a61e03bdbb0275`（HTTP 403）
- `fix/kaggle-supply-check-20261223` @ `930657e4d0c183d33ce589b030dfef4938772c43`（HTTP 403）

## 5. beta 推送

- beta before：`e212dded82c0ef2cda9b934f13d67294c93abc41`
- 本报告提交后以 `git push origin HEAD:beta` **一次性**推送 beta（只推一次；不合 main、不部署）。
- 最终 beta 头与 branch 头由 `git ls-remote origin refs/heads/beta refs/heads/fix/merge-colab-next-0703-20261223` 自核，并在 done 事件中上报实际 sha。

## 6. 登记面清单

| 面 | 结果 | 证据/理由 |
|---|---|---|
| registry | 无新增/变更 | 本合并仅新增报告+smoke 脚本、更新 `kaggle_autostart._pid_alive`；未新增命令/服务，现有 `kaggle-autostart` registry 未改。 |
| env | 无新增/漂移 | 未新增环境变量；冒烟使用隔离 `HOME`/`COLAB_LAB_STATE` 与夹具 accounts，不读取真实 token。 |
| 双写面 | 无新增双写 | 未新增持久化/写目标；kaggle autostart 仍写既有 state/log，冒烟全隔离；unicom 无生产配置写入。 |
| 冲突面 | 无冲突 | 两支改动文件互不重叠；`merge-tree` 均 rc=0，实际两次 `--no-ff` 合并均无冲突、未强解。 |
| schema | 无变更 | 未改 JSON schema/状态格式/迁移/wire 格式；`kaggle-autostart.json` 既有版本不变。 |

## 7. 新问题节

- 本 merge lane 新发现并需上报的问题：**无**（无 blocked 事件）。
- 继承源支已登记问题（不因合入视为已修/已部署）：
  1. 8157：`bridge` preflight 接受 `unicom`/`unicom-win` 重复别名而 scheduler 列 2 候选；真实 unicom-win 状态不可达；r2 smoke-tail 证据缺失。
  2. 8168：Kaggle autostart stale 阈值 900s 等于单次 CLI 超时 900s，慢 push 有被误杀风险；`terminate_failed` 告警可能被同 kind 抑制而静默。

## 8. 资源清单与 PLAN 欠账

- 使用资源：`/work/colab-lab`（Gate0 只读）、`/work/colab-merge0703`（隔离写）、`/tmp/lane-merge-colab-0703-6bae7b02`（会话临时）、broker origin（fetch/push）。
- PLAN 欠账：只合 `beta`、未合 `main`、未部署；生产 30min/unicom 机台真实状态保持 UNKNOWN；两条源支删除遇 403 保留待后续清理窗口重试；源报告登记的 kaggle 阈值/告警与 unicom preflight 问题继续保留。

`MERGE-COLAB-NEXT-0703-DONE`
