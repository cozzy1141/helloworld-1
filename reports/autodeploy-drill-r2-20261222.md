# 结算：自动部署演练 R2 执行包

- 任务：autodeploy drill R2（两班手工 train + 坏镜像回滚；spawn 7902 已取消，无外部重新排期）
- 分支：`fix/autodeploy-drill-prep-r2-20261222`
- 基线：`origin/main` @ `5cdc51b0`
- marker：`AUTODEPLOY-DRILL-PREP-R2-DONE`
- 结论：**执行包已入仓；shadow 真跑 PASS（60/60，rc=0）；自动认领未启用；未真实部署；生产演练仍为 UNKNOWN，registry 状态未改。**

## 1. 交付物

| 文件 | 作用 |
|---|---|
| `scripts/autodeploy-drill-r2-20261222.py` | 可执行演练：两班手工 train、认领模拟、双 pin、deploy-atomic、canary 两门、坏镜像回滚与 refs 前后核对 |
| `docs/autodeploy-drill-r2-20261222.md` | 执行手册：步骤、证据格式、验收判据、中止条件、登记面、全流程、交接 |
| `reports/autodeploy-drill-r2-20261222.md` | 本结算 |
| `reports/autodeploy-drill-r2-20261222.smoke.log` | 本次 shadow smoke 的 61 行原始输出（含每条 `DRILL` 结果与最终 rc） |

脚本复用现有模块，没有复制部署逻辑：`deploy_agent.py`（真实 serve/认领状态转换）、`deploy-manifest.py`（manifest 与五组件 pin file）、`deploy-atomic.py`（PASS/FAIL/UNKNOWN 状态机、pointer 前进/退回）、`deploy_canary_gate.py`（Redactor），以及 `test_deploy_agent.py`/`test_pipeline_enabled_wiring.py` 的现有隔离 DB 和 serve fixture。

## 2. Gate0 正向落地证据

本次运行：

| 检查 | 结果 |
|---|---|
| hostname | `33ee565762f4` ≠ 控制面 `hcss-ecs-47d5` |
| `/work` | 存在 |
| 目标仓库 | `git-top=/work/autodeploy-drill-prep-r2-20261222` |
| 远端 | 有效 origin = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git` |
| 磁盘 | `/work` 可用 `96.52 GiB` ≥ 20 GiB |

没有匿名访问 `github.com`；没有读取或复制任何凭据值。

## 3. 真跑命令与 rc 原文

主 smoke：

```bash
cd /work/autodeploy-drill-prep-r2-20261222
rm -rf /work/autodeploy-drill-r2-evidence-20261222
./scripts/autodeploy-drill-r2-20261222.py --shift both --dry-run --keep \
  --root /work/autodeploy-drill-r2-evidence-20261222
echo DRILL_RC=$?
```

原文结果：

```text
DRILL_SUMMARY overall=PASS pass=60 fail=0 unknown=0 blocked=0 rc=0 root=/work/autodeploy-drill-r2-evidence-20261222
DRILL_RC=0
```

两班分跑的接口调用：

```bash
./scripts/autodeploy-drill-r2-20261222.py --shift a --dry-run --root /tmp/autodeploy-drill-r2-manual-final; echo SHIFT_A_RC=$?
./scripts/autodeploy-drill-r2-20261222.py --shift b --dry-run --root /tmp/autodeploy-drill-r2-manual-final; echo SHIFT_B_RC=$?
```

原文结果：`SHIFT_A_RC=0`（30 项 PASS）、`SHIFT_B_RC=0`（38 项 PASS）。班次 B 复用班次 A 的 root 和 pointer，证明两班是连续的手工 train，而不是两次孤立的单元测试。

辅助接口验证（不是主 smoke，但都是真 CLI/真测试入口）：

| 模块 | 确切命令 | rc 原文 |
|---|---|---|
| canary gate + whole-set rollback dry-run | `python3 deploy/test_canary_gate_rollback_dryrun.py` | `CANARY_TEST_RC=0`（2 tests OK） |
| pipeline 开关与真实 `serve --once` 认领路径 | `python3 deploy/test_pipeline_enabled_wiring.py` | `PIPELINE_WIRING_RC=0`（4 tests OK） |
| 脚本语法 | `python3 -m py_compile scripts/autodeploy-drill-r2-20261222.py` | `PY_COMPILE_RC=0` |
| 空白错误 | `git diff --check` | `DIFF_CHECK_RC=0` |

## 4. 关键证据

| 判据 | 证据 |
|---|---|
| 自动认领保持关闭 | 两班各两次 serve：`auto_claim=False`、`claimed=None`；认领前 `DEPLOY_READY`，手工模拟后 `CLAIMED`，第二次 serve 无第二次认领 |
| SHA 钉住 | train/request SHA 均为 40 位小写 hex 且一致；manifest 由五组件 pin file 生成 |
| 班次 A | `deploy-atomic rc=0 status=PASS phase=done`；gate1/2=`PASS`；pointer=`train-a-aaaaaaaaaaaa` |
| 班次 B 坏镜像 | gate1=`PASS`、gate2=`FAIL`；`deploy-atomic rc=1 status=FAIL phase=rolled_back`；`rollback attempted=True ok=True` |
| pointer 只退回 | `rollback-evidence.json`：`pointer_before.release_id=train-b-bbbbbbbbbbbb` → `pointer_after.release_id=train-a-aaaaaaaaaaaa` |
| live 恢复 | 五个组件 hash 全部等于班次 A 的 good 产物 |
| main/beta 未动 | 每班前后本地与远端均一致：`main=5cdc51b07605`、`beta=d025e6931cb0`（短 SHA 见 smoke log） |
| 生产零写入 | 所有 DB/manifest/live/pointer/state 都在 `$DRILL_ROOT`；没有 docker、没有生产 DB |

坏镜像回滚原文：

```json
{
  "pointer_before": {"release_id": "train-b-bbbbbbbbbbbb", "source": "drill-apply"},
  "pointer_after":  {"release_id": "train-a-aaaaaaaaaaaa", "manifest": ".../manifest-a.json"},
  "restored_obs_from": ".../obs-good",
  "request_release": "train-b-bbbbbbbbbbbb"
}
```

## 5. 登记面清单

| 面 | 本次是否有改动 | 证据/理由 | 缺项处理 |
|---|---|---|---|
| registry | 无新增、无行改动 | `docs/lifecycle-registry.md` 已有 `cred-promote-off`、`deploy-pipeline-enabled-off`、`deploy-order-escape-hatch` 等行；真实演练未做，状态必须保持 UNKNOWN | 若应有行缺失：记为欠账并上报，不臆造 PASS；shadow PASS 不能改成生产 PASS |
| env | 无新增环境变量 | 脚本只在子进程显式传 `PIPELINE_ENABLED=0`、`BRIDGE_DEPLOY_AGENT_AUTO_CLAIM=0`；调用环境已有 truthy 值时脚本拒绝运行 | 不得为演练临时打开 auto-claim；缺变量时用显式 0，不猜默认 |
| schema | 无迁移、无 schema 变更 | 隔离 SQLite 复用 `deploy/test_deploy_agent.py` 的现有建表 fixture；生产库未连接 | schema 不匹配即 FAIL；不得在生产库上试 |
| 双写面 | 无生产 writer | 只写 `$DRILL_ROOT` 下的 JSON/JSONL/SQLite 和仓库内执行包文件；pointer 也是临时文件 | 发现生产路径写入立即中止；不做生产双写 |
| 冲突面 | 只动本任务分支 | 每班前后读 `main`/`beta`；不 push 其它分支、不合并 | 其它 lane 移动 main：记录并基于新 main 重跑；绝不 force-push/覆盖 |

## 6. 全流程

| 资源 | 接触方式 | 缺失时怎么办 |
|---|---|---|
| 仓库 worktree | 新增 `scripts/`、`docs/`、`reports/` 文件；只在本任务分支提交/推送 | 先查 `insteadOf`，再隔离 clone；仍失败则 BLOCKED 零写入 |
| broker 远端 | 只读 `git ls-remote` 核对 main/beta | 不可用则 UNKNOWN 停止（rc=2）；不得匿名直连 github.com |
| `/work` 磁盘 | `$DRILL_ROOT` 证据目录；本次 <1 MiB | 不足 20 GiB 则 BLOCKED |
| python3 | 运行真实 `deploy_agent.py`、`deploy-atomic.py`、本脚本 | 缺失即 FAIL；不用其它语言重写 |
| repo deploy 模块 | 复用现有模块与测试 fixture | 缺失/签名变化即 FAIL；不复制粘贴本地实现 |
| sqlite3/jq | 仅人工查看证据（可选） | 用 `python3 -c` / `python3 -m json.tool` 替代 |
| docker/生产 DB | 不接触 | 不启动、不连接；需要时说明无法完成 |
| 凭据 | 只经 capability broker；不读取、不打印、不复制 | broker 不可用则 UNKNOWN/停止；不回退明文 token |
| PLAN | 仓库没有 PLAN 文件 | 欠账写入本报告第 7 节，并保持 registry UNKNOWN |

## 7. 新问题与欠账

1. **真实生产两班换班仍未执行**：本包只是 shadow 真跑。registry 的 `cred-promote-off` 状态仍是 UNKNOWN；真实 train、真实 canary 探针、真实 pointer 回退需要另行执行。
2. **生产坏镜像回滚演练仍未执行**：本次用隔离 fixture 注入坏标记，验证“pointer 只退回、不回前进、main 不动”的契约；没有拉取或部署真实坏镜像。
3. **没有自动 CI 测试**：drill 依赖 broker 远端 refs 读取，离线 CI 会得到 UNKNOWN；因此只保留手工执行入口和本次原始日志，不把 UNKNOWN 包装成绿色测试。
4. **仓库没有 PLAN 文件**：上述欠账记录在本报告；不新建一个无人维护的 PLAN。
5. 未启用 `BRIDGE_CRED_PROMOTE`，未启用自动认领，未部署，未合并 `beta`/`main`。

## 8. 交付自检

| 项 | 值 |
|---|---|
| 基线 | `5cdc51b0` |
| 分支 | `fix/autodeploy-drill-prep-r2-20261222` |
| 推送后 head | 由 `git ls-remote origin refs/heads/fix/autodeploy-drill-prep-r2-20261222` 填写 |
| 基线 vs head | 必须 head ≠ 基线，unique commits > 0 |
| marker | `AUTODEPLOY-DRILL-PREP-R2-DONE` |
