# 自动部署演练 R2 执行包（两班手工 train + 坏镜像回滚）

- 日期：2026-12-22
- 分支：`fix/autodeploy-drill-prep-r2-20261222`
- 基线：`origin/main` @ `5cdc51b0`（演练证据中的 main/beta 短 SHA 以实际运行日志为准）
- 状态：**执行包已入仓；shadow 真跑 PASS；真实生产两班换班仍未执行，登记表状态保持 UNKNOWN。**
- 关联：`scripts/autodeploy-drill-r2-20261222.py`、`reports/autodeploy-drill-r2-20261222.md`

## 0. 背景与边界

spawn 7902 已取消，本次没有外部重新排期。R2 要补齐的是：两次手工换班（手工 train）、坏镜像注入与回滚演练、以及“自动认领保持关闭”的证据。自动认领本次**没有启用**，也不会启用。

本执行包的 shadow 真跑只写隔离临时目录：不部署真实容器、不认领真实请求、不连接生产 DB、不移动 `main`/`beta`、不打开 `BRIDGE_CRED_PROMOTE`。演练 PASS 只证明执行路径和回滚契约可跑通，不等于生产演练已完成。

非目标：合并到 `beta`/`main`、真实发布、打开自动认领、修改生产指针、拉取或复制任何凭据。

## 1. 前置与 Gate0（正向落地检查）

在 `/work/autodeploy-drill-prep-r2-20261222` 执行，任何一项不满足都必须**零写入停止**；Gate0 失败用 `lane_notify blocked` 上报，退出码 3。

```bash
hostname
test -d /work && df -h /work
git -C . rev-parse --show-toplevel
git ls-remote --get-url origin
git config --get-regexp '^url\..*\.insteadof$' || true
```

| 检查 | 正向证据 | 不满足时 |
|---|---|---|
| 主机 | hostname ≠ 控制面 `hcss-ecs-47d5` | `BLOCKED`，`lane_notify blocked`，零写入，rc=3 |
| `/work` | 目录存在 | 同上 |
| 目标仓库 | `/work/bridge` 或当前 worktree 是 git checkout | 先查 `insteadOf`；缺映射则补 rewrite 后隔离 clone；仍失败则 `BLOCKED` 零写入 |
| 远端 | `git ls-remote --get-url origin` 经 `insteadOf` 得到 `code.stickland.top` broker | 不得匿名访问 `github.com`；修复映射或 `BLOCKED` 零写入 |
| 磁盘 | `/work` 可用空间 ≥ 20 GiB | `BLOCKED` 零写入 |
| 凭据 | 只经 capability broker 使用；日志、证据、报告里不得出现值 | 发现泄漏：立即停止并上报，不复制到任何文件 |

执行节奏：首次 checkpoint ≤15 分钟，之后每 30 分钟一次。每次 checkpoint 记录：已完成步骤、当前 rc、是否有 UNKNOWN、是否已 `lane_notify`。新问题立即 `lane_notify`，并写进本班结算。

## 2. 角色与术语

- 操作员 A：执行班次 A，保留 `$DRILL_ROOT` 供班次 B 使用。
- 操作员 B：在同一个 `$DRILL_ROOT` 上执行班次 B（坏镜像）。
- 观察员：只看证据，不改文件；负责确认 rc 原文和 UNKNOWN 不被当成 PASS。
- train：一次发布列车（change set → train → pin → deploy → canary → pointer）。
- shift：一次手工 train 换班；两班都完成才算“两班手工 train”。
- pin SHA：两处都钉住——train/request SHA（`pin-<shift>.json`）和五个部署组件的 pin file（`pin-components-<shift>.json`）。
- known-good pointer：只允许回滚时**退回**；`main`/`beta` 永远不动。
- canary 两门：gate1 = 已部署产物形状；gate2 = 深层探针。两门独立判定。

## 3. 两班手工 train 步骤

### 3.0 启动

```bash
cd /work/autodeploy-drill-prep-r2-20261222
export DRILL_ROOT=/work/autodeploy-drill-r2-evidence-$(date +%Y%m%d-%H%M%S)
mkdir -p "$DRILL_ROOT"
```

一次性跑完两班（等价于 A 后 B）：

```bash
./scripts/autodeploy-drill-r2-20261222.py --shift both --dry-run --keep --root "$DRILL_ROOT"
echo DRILL_RC=$?
```

### 3.1 班次 A（正常 train）

```bash
./scripts/autodeploy-drill-r2-20261222.py --shift a --dry-run --root "$DRILL_ROOT"
echo SHIFT_A_RC=$?
```

| 步骤 | 动作 | 期望证据 |
|---|---|---|
| A1 认领模拟 | 在隔离 SQLite 中写入 `DEPLOY_READY`；真跑 `deploy_agent serve --once`，显式 `PIPELINE_ENABLED=0`、`BRIDGE_DEPLOY_AGENT_AUTO_CLAIM=0`；再模拟手工认领；再跑一次 serve | `auto_claim=False`、`claimed=null`、pending SHA 保持；手工认领后 state=`CLAIMED`；第二次 serve 不再认领 |
| A2 钉 SHA | 生成 train SHA pin 和五组件 pin file；用 `deploy-manifest.py --pin-file` 生成目标 manifest | `pin-a.json` 中 `train_sha`/`request_sha` 一致，均为 40 位小写 hex；manifest 组件 digest 等于 pin |
| A3 部署（shadow） | `deploy/deploy-atomic.py run`，apply hook 只复制到隔离 live 目录 | rc=0，status=`PASS`，phase=`done`；readback 与目标 manifest 一致 |
| A4 canary 两门 | gate1 形状检查、gate2 深层检查 | gate1=`PASS`、gate2=`PASS`；known-good pointer 前进到 A |

手工核对示例：

```bash
sqlite3 "$DRILL_ROOT/claim-a.db" \
  "select json_extract(response_json,'$.state') from idempotency_keys where scope='deploy_ready' and key='aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';"
python3 -m json.tool "$DRILL_ROOT/pin-a.json"
python3 -m json.tool "$DRILL_ROOT/state-a.json"
python3 -m json.tool "$DRILL_ROOT/canary-a.json"
python3 -m json.tool "$DRILL_ROOT/known-good.json"
```

### 3.2 班次 B（坏镜像注入 + 回滚）

同一 `$DRILL_ROOT`，不要删除 A 的证据：

```bash
./scripts/autodeploy-drill-r2-20261222.py --shift b --dry-run --root "$DRILL_ROOT"
echo SHIFT_B_RC=$?
```

| 步骤 | 动作 | 期望证据 |
|---|---|---|
| B1 认领模拟 | 同 A1，坏 SHA 独立 DB | `auto_claim=False`、`claimed=null`；手工认领后 `CLAIMED` |
| B2 钉 SHA | 坏镜像的 train SHA + 五组件 pin | 两处 pin 一致；不匹配立即中止 |
| B3 坏镜像注入 | 隔离 live 目录写入坏组件字节和 `bad-image.flag`；apply hook 把候选 pointer 写成 B | 仅隔离目录；不拉真实镜像、不写生产 |
| B4 canary 两门 | gate1 仍检查形状；gate2 检测坏镜像 | **gate1=PASS、gate2=FAIL** → deploy rc=1、status=`FAIL`、phase=`rolled_back` |
| B5 回滚 | rollback hook 只做两件事：恢复上一版 live 产物；把 pointer 从 B 退回 A | `rollback.attempted=true`、`rollback.ok=true`；`rollback-evidence.json` 的 `pointer_before`=B、`pointer_after`=A；`main`/`beta` 未动 |

手工核对：

```bash
python3 -m json.tool "$DRILL_ROOT/rollback-evidence.json"
python3 -m json.tool "$DRILL_ROOT/state-b.json"
git -C . rev-parse refs/heads/main refs/remotes/origin/main
git ls-remote origin refs/heads/main refs/heads/beta
```

## 4. 坏镜像注入与回滚契约

- 注入只发生在隔离 live 目录：坏组件字节 + `bad-image.flag`；不 pull、不 push、不打 tag。
- gate1 必须在坏镜像上 PASS（形状完整），gate2 必须 FAIL（深层检查发现坏标记）。如果 gate1 FAIL 或 gate2 PASS，说明注入 fixture 无效或 canary 失效，**中止，不得前进**。
- 回滚只允许一次；只退回 known-good pointer 和 live 产物，不移动 `main`/`beta`，不重试前进。
- 回滚后必须同时满足：pointer == A、五个组件 hash == A、state phase=`rolled_back`、refs 前后一致。
- 回滚失败：保留 `$DRILL_ROOT`，写 FAIL 结算，立即 `lane_notify`；不得手工把 pointer 推回 B 或重跑“直到 PASS”。

## 5. 证据格式与验收判据

### 5.1 证据格式

控制台每行：

```
DRILL <PASS|FAIL|UNKNOWN|BLOCKED> <check_id> <redacted detail>
DRILL_SUMMARY overall=<...> pass=<n> fail=<n> unknown=<n> blocked=<n> rc=<n>
```

`$DRILL_ROOT/evidence.jsonl` 每行一个对象：

```json
{"time":"2026-12-22T00:00:00Z","status":"PASS","id":"shift.b.pointer_retracted","detail":"..."}
```

必须保存的产物：`claim-{a,b}.db`、`pin-{a,b}.json`、`pin-components-{a,b}.json`、`manifest-{old,a,b}.json`、`state-{a,b}.json`、`canary-{a,b}.json`、`known-good.json`、`known-good-a.json`、`rollback-evidence.json`、`shift-{a,b}.json`、`summary.json`、`evidence.jsonl`。所有 rc 以原文记录，例如 `DRILL_RC=0`、`SHIFT_B_RC=0`；不得只写“成功”。

### 5.2 验收判据

全部满足才是 PASS：

1. Gate0 五项正向证据齐全；否则 BLOCKED。
2. 两班各两次 serve 都是 `auto_claim=False`、`claimed=null`；认领前 state=`DEPLOY_READY`，手工认领后=`CLAIMED`，没有第二次认领。
3. 两处 SHA pin 一致且为 40 位小写 hex；manifest 用 pin file 生成。
4. 班次 A：deploy rc=0、status=PASS、phase=done、gate1/2=PASS、pointer=A。
5. 班次 B：gate1=PASS、gate2=FAIL、deploy rc=1、status=FAIL、phase=rolled_back、rollback 恰好一次且 ok、pointer B→A、live 产物恢复为 A。
6. `main`/`beta` 的本地与远端 ref 在每班前后完全一致。
7. 全程没有生产路径写入、没有自动认领、没有真实部署、没有凭据值落盘。
8. 证据文件齐全；UNKNOWN 不算 PASS。

## 6. 中止条件

| 条件 | 动作 | 退出码 |
|---|---|---|
| 主机是控制面、`/work` 缺失、仓库/远端/磁盘 Gate0 失败 | `lane_notify blocked`，零写入停止 | 3 |
| 调用环境已有 truthy 的 `PIPELINE_ENABLED`/`BRIDGE_DEPLOY_AGENT_AUTO_CLAIM` | 拒绝运行；绝不为演练临时打开 | 1 |
| pin 与 request SHA 不一致、SHA 格式非法 | 中止，不部署 | 1 |
| 班次 B gate1 FAIL（坏镜像形状都不对） | 中止，fixture 无效 | 1 |
| 班次 B gate2 PASS（坏镜像没被发现） | 中止，绝不前进 pointer | 1 |
| deploy-atomic 返回 UNKNOWN | 停止，不前进、不回滚；保留证据 | 2 |
| 回滚 rc≠0、rollback ok≠true、pointer≠A | 中止并上报；不得重试前进 | 1 |
| `main`/`beta` 被移动或无法读取 | 移动=FAIL；无法读取=UNKNOWN 停止 | 1/2 |
| 发现生产路径写入、凭据泄漏、意外 auto-claim | 立即中止并上报 | 1 |
| 超时、意外异常、证据缺失 | 中止并保留 `$DRILL_ROOT` | 1/2 |

新问题一律立即 `lane_notify`，并在结算报告中写明。

## 7. 演练后的清理

- 生产没有任何需要恢复的状态；本包不写生产。
- 证据归档后删除 `$DRILL_ROOT`；需要复盘时先保留。
- 不删除/重置仓库分支，不 `reset --hard`，不 force-push，不合并 `beta`/`main`。
- 若中断在班次 A/B 之间：保留 root，按班次顺序续跑；不要新建另一个 root 假装完成两班。

## 8. 登记面清单

| 面 | 本次改动 | 证据 | 缺项/冲突处理 |
|---|---|---|---|
| registry | 无新增开关、无行改动 | `docs/lifecycle-registry.md` 中 `cred-promote-off`、`deploy-pipeline-enabled-off`、`deploy-order-escape-hatch` 已登记；真实演练仍为 UNKNOWN | 若发现应有行缺失：不臆造状态，记为欠账并上报；不得把 shadow PASS 写成生产 PASS |
| env | 不新增环境变量 | 子进程只显式传 `PIPELINE_ENABLED=0`、`BRIDGE_DEPLOY_AGENT_AUTO_CLAIM=0` | 调用方已有 truthy 值时拒绝运行；不得为演练打开 |
| schema | 无迁移、无 schema 变更 | 隔离 SQLite 使用 `deploy/test_deploy_agent.py` 的现有建表 fixture；生产表未连接 | schema 不匹配即 FAIL；不得在生产库上试 |
| 双写面 | 无生产 writer | 只写 `$DRILL_ROOT` 下的 JSON/JSONL/SQLite 和仓库内执行包文件 | 出现生产路径写入立即中止；不得双写生产 |
| 冲突面 | 只动本任务分支 | 每班前后读 `main`/`beta`；不 push 其它分支 | 其它 lane 移动了 main：记录并基于新 main 重跑；绝不 force-push 或覆盖 |

## 9. 全流程与资源

| 资源 | 本演练如何接触 | 缺失时怎么办 |
|---|---|---|
| 仓库 worktree | 新增 `scripts/`、`docs/`、`reports/` 文件；只在本任务分支 commit/push | checkout 缺失：先查 `insteadOf`，再隔离 clone；仍失败 BLOCKED 零写入 |
| broker 远端 | 只读 `git ls-remote` 核对 main/beta | 不可用：UNKNOWN 停止（rc=2），不得匿名直连 github.com |
| `/work` 磁盘 | `$DRILL_ROOT` 证据目录；本演练 <1 MiB | 不足 20 GiB：BLOCKED |
| python3 | 运行 `deploy_agent.py`、`deploy-atomic.py`、本脚本 | 缺失：FAIL，不用其它语言重写 |
| 仓库 deploy 模块 | 复用 `deploy_agent.py`、`deploy-manifest.py`、`deploy-atomic.py`、`deploy_canary_gate.py` 和现有测试 fixture | 缺失/改签名：FAIL；不得复制粘贴一份本地实现 |
| `sqlite3`/`jq` | 仅人工查看证据（可选） | 缺失时用 `python3 -c`/`python3 -m json.tool` |
| docker/生产 DB | **不接触** | 不启动、不连接；需要时说明为什么无法完成 |
| 凭据 | 只经 capability broker；不读取、不打印、不复制 | broker 不可用：UNKNOWN/停止；不得回退到明文 token |
| PLAN | 仓库没有 PLAN 文件 | 欠账写入结算报告“新问题/欠账”，并保持 registry 的 UNKNOWN 状态 |

## 10. 本次未做 / UNKNOWN

- 未在真实生产完成两班换班；未做真实坏镜像回滚；registry 状态仍为 UNKNOWN。
- 未启用 `BRIDGE_CRED_PROMOTE`，未启用自动认领，未部署，未合并 `beta`/`main`。
- shadow 演练不能替代生产演练；生产演练需要真实 train、真实 pin、真实 canary 探针和真实 pointer 回退。
- 若远端 refs 不可读，演练结果必须是 UNKNOWN，不得写 PASS。

## 11. 交接

| 项 | 值 |
|---|---|
| 班次 A 操作员/时间/rc | 待填 |
| 班次 B 操作员/时间/rc | 待填 |
| 观察员 | 待填 |
| `$DRILL_ROOT` | 待填 |
| 总体结论 | shadow PASS；生产演练 UNKNOWN |
| marker | `AUTODEPLOY-DRILL-PREP-R2-DONE`（仅在分支推送并自检后写） |
