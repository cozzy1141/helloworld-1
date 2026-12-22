# merge 批 0303 · colab-lab · 8071 + 8081（预检报告附批）合 beta

- 任务 / 本支：`fix/merge-colab-batch-20261223-0303`
- marker：`MERGE-COLAB-BATCH-0303-DONE`
- 性质：单写者 merge 批，只合 `beta`；不合 `main`，不部署。
- `beta` before：`1673f092a1c6d891c224520962cee2af753194e5`
- 候选与合入：
  - 8071：`fix/relay-supply-thinning-r2-20261223@9f076a6d3c3e82c7a0d878007c09ec9db76c76e3` → 合入（rotation 修复 + 报告 + 真冒烟 + 回归夹具）
  - 8081：`fix/colab-beta-promote-prep-20261223@f0b214d9805eeb872fa77f738881fc01c54f0bfc` → 合入（纯预检报告，随批附带，不占代码名额）
- 跳过源支：8075 `instabox-lease-provider`（远端无对应 head）、8068 `unicom-canary-align`（远端无对应 head）

## 0. Gate0 正面核验

| 项 | 实测 | 判定 |
|---|---|---|
| hostname / 租约宿主 | hostname `89d8a1af1ec2`（12-hex 不单独作为沙箱证明）；会话存在 `BRIDGE_CRED_*` 租约环境（值不落报告） | PASS |
| `/work` 与目标仓 | `/work` 存在；`/work/colab-lab` 为 git 仓（`git rev-parse --is-inside-work-tree` = `true`） | PASS |
| remote 经 `insteadOf`→broker | 全局 rewrite：GitHub HTTPS/SSH、CNB HTTPS/SSH → `https://code.stickland.top/v1/cred/v1/git/git/...`；`ls-remote`/fetch/clone 均走 broker；未匿名直连 `github.com` 私仓 | PASS |
| 磁盘 | overlay 108G，可用约 106G（≥ 20G 门限） | PASS |
| 凭据 | 全程走 capability broker；日志/报告/提交不含 token/口令/租约值 | PASS |
| 隔离 | 独立 partial clone `/work/colab-merge0303-68bb88e3/repo`（唯一后缀，未用共享 checkout）；会话临时目录 `/tmp/colab-merge0303-68bb88e3`；clone/fetch 使用 `--filter=blob:none`，未使用 `--no-filter`/`--unshallow`/`--find-object` | PASS |

## 1. 合前源支核验（`ls-remote` + 隔离 clone）

合前 `ls-remote`：

```text
$ git ls-remote origin refs/heads/beta \
    refs/heads/fix/relay-supply-thinning-r2-20261223 \
    refs/heads/fix/colab-beta-promote-prep-20261223
1673f092a1c6d891c224520962cee2af753194e5	refs/heads/beta
f0b214d9805eeb872fa77f738881fc01c54f0bfc	refs/heads/fix/colab-beta-promote-prep-20261223
9f076a6d3c3e82c7a0d878007c09ec9db76c76e3	refs/heads/fix/relay-supply-thinning-r2-20261223
```

| 项 | 8071 | 8081（报告附批） |
|---|---|---|
| 源支 head | `9f076a6d3c3e82c7a0d878007c09ec9db76c76e3`（与任务书 `9f076a6` 一致） | `f0b214d9805eeb872fa77f738881fc01c54f0bfc`（分支名匹配，纯报告） |
| ancestry | `beta` 是源支祖先（`rc=0`）；源支不是 `beta` 祖先（`rc=1`）；merge-base = `1673f09`；behind `beta`=0 | 同左；ahead 的 3 个提交含 2 个 main 合并提交（树与 `beta` 相同，`diff --stat beta 7fd7cee` 为空）+ 1 个报告提交 |
| 内容足迹 | `harness/rotation.py` +5；`reports/relay-supply-thinning-r2-20261223.md` +155；`tests/smoke_relay_supply_thinning_r2_20261223.py` +159；`tests/test_relay_supply_thinning_r2_20261223.py` +110 | `reports/colab-beta-promote-prep-20261223.md` +151（仅报告，无代码/测试/配置改动） |
| marker | `RELAY-SUPPLY-THINNING-R2-DONE`（报告第 4 行与末尾、提交消息） | `COLAB-BETA-PROMOTE-PREP-DONE`（报告第 4 行与末尾、提交消息） |
| 冒烟节 | 报告 §3「真冒烟」：真 `RotationController.tick`，`SMOKE_OK` / `rc=0` | 报告 §3.2：无修改模块→无模块冒烟；另有真实 CLI `env_report.py` 证据 `ENV_REPORT_RC=3`（本机无 GPU，不判 PASS） |
| 结论 | 可合 | 报告附批可合（不占代码名额） |

缺失源支（`ls-remote` 全量 heads 38 支 + 隔离 clone 全量 fetch 后核 marker）：

| 任务候选 | 远端核验 | 结论 |
|---|---|---|
| 8075 `instabox-lease-provider` | 全量 heads 无 `instabox`/`lease-provider` 匹配支（仅无关旧支 `fix/lease-relay-supply-20261221`）；`git log --all --grep='INSTABOX\|LEASE-PROVIDER\|8075'` 无命中 | **缺失跳过**（无头/marker/冒烟节可核，不猜头） |
| 8068 `unicom-canary-align` | 全量 heads 无 `unicom`/`canary-align` 匹配支（仅无关旧支 `fix/spawn-canary-20261220-d7847e4c`）；`git log --all --grep='UNICOM\|CANARY-ALIGN\|8068'` 无命中 | **缺失跳过** |

## 2. 合并（不强合、无冲突）

- 合前 `git merge-tree --write-tree origin/beta <src>`：8071 `rc=0`（tree `e2f5748a0d130d2d41fea2e9369029c2d8b2266d`）、8081 `rc=0`（tree `f619a90131cf118730c12df8c49dc1af4618160f`）。
- 先 `--no-ff` 合 8071：`ad577ef3de682aa9e79222166785606475c9e30f`（4 files，+429，`ort`）。
- 再 `--no-ff` 合 8081 报告：`acbd321f19a2772128ba0e7fce7d0954eed506c6`（1 file，+151，`ort`）。
- 合后整合树相对 `beta` before：5 files，+580；无冲突、无强解、无扣押；冲突跳过清单为空。
- checkpoint：合后已在 30 分钟内推送 `origin/fix/merge-colab-batch-20261223-0303@acbd321`（19:22:49Z），`ls-remote` 自核一致。

## 3. 合后测试与真实冒烟

### 3.1 定向回归

```text
$ TMPDIR=/tmp/colab-merge0303-68bb88e3/target PYTHONPATH=.:harness \
    python3 -m pytest -q -p no:cacheprovider \
    tests/test_relay_supply_thinning_r2_20261223.py \
    tests/test_rotation.py tests/test_pool_scaleout_optimizations.py \
    tests/test_rotation_controller.py tests/test_colab_supply_thin2_20261221.py \
    tests/test_bringup_backoff_counted_20261220.py tests/test_rotation_dual_lease.py
387 passed, 8 subtests passed in 9.39s
TARGET_RC=0
```

### 3.2 整树 pytest（全量）

```text
$ TMPDIR=/tmp/colab-merge0303-68bb88e3/full PYTHONPATH=.:harness \
    timeout 1800 python3 -m pytest tests/ -q -p no:cacheprovider
25 failed, 2475 passed, 9 skipped, 4 warnings, 68 subtests passed in 1719.52s (0:28:39)
FULLTEST_RC=1
```

失败集合（25 项，8 个文件）在合前 `beta@1673f09` 干净隔离 worktree 上原样复跑：

```text
$ TMPDIR=/tmp/colab-merge0303-68bb88e3/base PYTHONPATH=.:harness \
    python3 -m pytest -q -p no:cacheprovider \
    tests/test_colab_auth.py tests/test_config.py tests/test_env_report.py \
    tests/test_login_finish.py tests/test_login_start.py \
    tests/test_okx_sweep_lifecycle_20261211.py tests/test_remote_runner.py tests/test_run_remote.py
25 failed, 48 passed in 7.28s
BASELINE_RC=1
$ diff <(baseline FAILED) <(merged FAILED)
（空）FAILED_SET_DIFF_EMPTY
```

- 失败集合与合并树**完全一致**（既有环境基线：`mcp_server_colab_exec` 模块缺失、`XDG/HOME` 配置路径断言、宿主 `env_report` 差异、旧文档路径断言）；合并未新增失败。
- 新增的 2 条 rotation 回归测试已计入 `2475 passed`（定向 `TARGET_RC=0`）。
- 整树判定：**PASS（带既有环境基线失败；合并增量无新增失败）**；不把整树写成全绿。

### 3.3 修改模块真实冒烟（非仅 unit/build）

模块：`harness/rotation.py`（真启动 `RotationController.tick()` enabled，临时部署目录真实落盘状态/策略；非 unit/build）：

```text
$ TMPDIR=/tmp/colab-merge0303-68bb88e3/smoke PYTHONPATH=harness \
    python3 tests/smoke_relay_supply_thinning_r2_20261223.py
SMOKE_OK
{"actions": ["Alert"], "alerts": ["create_rate_limited"], "creates": [], "creates_last_hour": 8, "max_creates_per_hour": 8, "plan_reason": "healthy, remaining=21600s + min_serving unmet 1/2（缺口 1）, 未补位原因: rate limited（近 1h 已创建 8/8）", "pool_state": {"accounts": 3, "backoff_accounts": 0, "gap": 1, "max_serving": 2, "min_serving": 2, "serviceable": 1, "starting": 0, "starting_stalled": 0, "top_up": "warm", "top_up_blocked": "rate_limited", "top_up_blocked_detail": "近 1h 已创建 8/8", "unreachable": 0, "warm_present": false, "warm_valid": false}}
SMOKE_RC=0
```

（输出已脱敏，无凭据。）

8081 为纯报告支：**无修改模块，无模块冒烟**；合并树真跑相关 CLI 环境证据（非提升路径、不判 PASS）：

```text
$ TMPDIR=/tmp/colab-merge0303-68bb88e3 PYTHONPATH=.:harness \
    python3 harness/env_report.py --out /tmp/colab-merge0303-68bb88e3/env-report.json --skip-net
-> /tmp/colab-merge0303-68bb88e3/env-report.json   usable=False
ENV_REPORT_RC=3
```

冒烟判定：修改模块 rotation **PASS**（`SMOKE_OK` / `SMOKE_RC=0`）。生产镜像重建 / compose 重启 / 线上台数与 30min canary 因不部署保持 **UNKNOWN**（不以本地冒烟替代）。

## 4. `beta` 推送与源支删除尝试

- `beta` before：`1673f092a1c6d891c224520962cee2af753194e5`
- 合并提交：`ad577ef3de682aa9e79222166785606475c9e30f`（8071）、`acbd321f19a2772128ba0e7fce7d0954eed506c6`（8081 报告）；本报告提交后一次性推送 `HEAD:beta`，最终 `beta` 头由 `git ls-remote origin refs/heads/beta` 自核并报 keeper。
- 只推 `beta` 一次；不推 `main`，不部署；checkpoint 支已推 `fix/merge-colab-batch-20261223-0303@acbd321`。

源支删除尝试（如实记录 403；8075/8068 远端无支，未做删除）：

```text
$ git push origin --delete fix/relay-supply-thinning-r2-20261223
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
DELETE_RC=1

$ git push origin --delete fix/colab-beta-promote-prep-20261223
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
DELETE_RC=1
```

403 清单：`fix/relay-supply-thinning-r2-20261223`、`fix/colab-beta-promote-prep-20261223`（均 HTTP 403，未删除，`ls-remote` 复核头保持 `9f076a6d` / `f0b214d9` 不变）。

## 5. 登记面清单

| 登记面 | 逐项结果 | 判定 |
|---|---|---|
| registry | 无新增服务/入口；仍由既有 `RotationController` 与 CLI 调用；本批只修 rotation 限流发布态残留并加报告 | 无缺口 |
| env | 无新增环境变量；沿用既有 rotation/state/policy 与 `PYTHONPATH` 入口 | 无缺口 |
| schema | 无 DB schema/表结构变更；rotation 状态字段只去掉限流全丢后的 `stagger_bypass*` 残留，未改结构 | 无缺口 |
| systemd / 部署配置 | 无新增/修改 unit、Dockerfile、compose、cron | 无缺口 |
| 双写 | 单写者 merge 批；仅一次推 `beta`；checkpoint 支仅用于整合 | 无 |
| 冲突面 | 8071 足迹 `harness/rotation.py`+report+smoke+test；8081 仅新增独立 report；交集为空；`merge-tree` 两支均 `rc=0`，无冲突跳过 | 无交集 |
| 源支核验缺口 | 8075 `instabox-lease-provider`、8068 `unicom-canary-align` 远端无对应 head，已按缺失跳过并登记；无 marker/冒烟节可核 | 跳过清单 |
| 源支删除 | 2 支删除尝试均 HTTP 403，未删；头未变 | 403 清单 |
| 生产部署面 | 镜像 revision、compose 重启、线上 `pgrep`/lease mtime、台数与 30min canary 本执行端不可见 | **UNKNOWN**（不把合 beta 当已部署） |

## 6. 新问题与观察

- 新问题（产品/代码）：**无**（本节照实保留）。
- 观察：
  - 整树既有 25 项环境失败见 §3.2；已在 `beta` 基线复现同一失败集合，未新增失败。
  - 8075/8068 源支在远端缺失，按任务规则跳过，未猜头、未强合、未编造 marker/冒烟。
  - 8081 预检报告结论为 beta 已是 main 祖先、树相同（提升 no-op）；作为报告附批合入，不算新问题。
  - 源支删除 HTTP 403 已如实登记，未绕过保护；8075/8068 无支可删。
  - 生产部署/现网状态本执行端不可见，保持 **UNKNOWN**。

## 7. 全流程资源清单与 PLAN 欠账

| 资源/路径 | 用途 | 不存在/异常时怎么办 |
|---|---|---|
| `/work/colab-lab` | 目标 git 仓（Gate0） | 缺失先查/补 GitHub→broker `insteadOf` 再隔离 clone；仍不通 blocked 零写停；本次正常 |
| `/work/colab-merge0303-68bb88e3/repo` | 隔离 partial clone（唯一后缀） | 本次成功；未共享 checkout |
| `/work/colab-merge0303-68bb88e3/base` | 合前 `beta@1673f09` 基线 worktree | 只读隔离；用于失败集合对齐 |
| `/tmp/colab-merge0303-68bb88e3` | 会话临时目录（pytest/冒烟/CLI/日志） | 每次重建；不是真相源 |
| broker remote + `insteadOf` | fetch/push/删除 | 缺失先补 rewrite；仍不通 blocked 零写停；本次正常，删除 403 |
| `fix/relay-supply-thinning-r2-20261223@9f076a6d` | 8071 源支（已合） | 403 未删，保留登记 |
| `fix/colab-beta-promote-prep-20261223@f0b214d9` | 8081 报告附批（已合） | 403 未删，保留登记 |
| 8075/8068 源支 | 任务候选 | 远端缺失，跳过登记；无头/marker/冒烟节 |
| `fix/merge-colab-batch-20261223-0303@acbd321` | 合入 checkpoint | 已推；最终结算提交随 `beta` 一次推送 |
| `beta` | 合入目标 | before `1673f09`；合后整树/冒烟核验后一次性推送并 `ls-remote` 自核 |

PLAN 欠账：

1. 本批只合 `beta`，未合 `main`、未部署；生产台数/背压/30min canary 仍 UNKNOWN，待授权部署后跑现网验收。
2. 8075 `instabox-lease-provider`、8068 `unicom-canary-align` 远端源支缺失，需对应 lane/keeper 补齐头、marker、冒烟后再入后续批。
3. 源支 `fix/relay-supply-thinning-r2-20261223`、`fix/colab-beta-promote-prep-20261223` 删除遇 HTTP 403，保留待后续清理窗口重试。
4. 整树既有 25 项环境失败属仓库既有测试基线债务，建议后续环境对齐或测试隔离；非本合并引入。

`MERGE-COLAB-BATCH-0303-DONE`
