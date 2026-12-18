# COLAB-BETA-PROMOTE-PREFLIGHT-20261219

- 结算 marker：`COLAB-BETA-PROMOTE-PREFLIGHT-DONE`
- 性质：纯调查报告。**未提升 beta→main、未部署、未重启服务、未改配置、未删除任何分支。**
- 仓库：`colab-lab`；隔离目录：`/work/colab-promote-pre-0603/repo`
  （会话临时目录 `/tmp/colab-promote-pre-0603/`）。
- 观测时间：2026-12-18T22:40Z 前后；头是动态的，提升前必须重新 `ls-remote`。

## 结论

**GO（可整提）**：`main=d61da98` 是 `beta=5ec7a9e` 的祖先，
`main-only=0`、`beta-only=53`，merge-base 就是 main 头，**beta→main 可快进，
无合并冲突**。三选一建议：**整提（fast-forward），不 cherry-pick、不作废**。

限定条件：

- 任务背景给的 beta≈`7a203a2` 已被在飞批次推进：`7a203a2`（batch K）→
  `82248fe`（batch J 报告）→ `5ec7a9e`（beta 自合并）。本报告以
  `5ec7a9e` 为准；若提升时头再变，需按新头复核。
- 上一份 preflight（`70bcbdf`，beta=`b52773c`）的限定
  “`fix/kaggle-shaping-conflict@1234619` 仍未合入、冲突仍在” **已解除**：
  `1234619` 现为 beta 祖先（`84a345f` 合入），且其后 `9d4853c`（4h 提交硬底）、
  `37f1910`（主动回收保 online floor）继续修正 shaping。
- “GO”指拓扑/测试可提升，不等于线上已验收；部署后仍按下文 canary/回测清单执行。

## Gate0（先做，已通过）

- hostname：`9a6d10f0bbfa`（容器 id，非 `hcss-ecs-47d5`）。按规则
  “hostname 为 hcss-ecs-47d5 **或** 存在 `/work/colab-lab`”，后者存在，故不 BLOCKED。
- `/work/colab-lab` 正向核验：`git rev-parse --is-inside-work-tree` → `true`。
- remote：`origin https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`
  （broker），并已注入
  `url.https://code.stickland.top/.../.insteadOf https://github.com/`（及
  `git@github.com:`、CNB 两条）；`credential.helper=!cred-git-helper`。
  **未读取、未回显任何凭据值。**
- 磁盘：`df -h /work` → `overlay 108G ... 103G avail`（≥20G）。
- 结论：**PASS**，未写 blocked。

## 头与拓扑（ls-remote + 本地对象，无懒取回）

```text
$ git ls-remote origin refs/heads/main refs/heads/beta
5ec7a9edecf2a4e0890617c1e10525d82ece1be9  refs/heads/beta
d61da98f3642e8a68e3d2792d5f79684a6e7a601  refs/heads/main

$ git rev-list --left-right --count origin/main...origin/beta
0       53
$ git merge-base origin/main origin/beta
d61da98f3642e8a68e3d2792d5f79684a6e7a601
```

- beta 相对 main：**超前 53、落后 0**；main 无独有提交。
- 隔离 clone 为普通完整 clone（仓库 `.git` 仅约 3.2M），**未用**
  `--filter`/`--no-filter`/`--unshallow`，本地对象齐全，无懒取回。
- 树差异：`51 files changed, 5148 insertions(+), 283 deletions(-)`；
  23 个新增、28 个修改、**0 删除**。

## beta 独有项清单（53 = 37 内容提交 + 16 merge）

内容提交按主题（`git log --no-merges main..beta`，共 37）：

- **租约/执行器（3）**：`801d508` 死 kernel 不再重打心跳/OKX sweep；
  `5355309` 404 证据终态且共享；`bbc8b1a` workspace 源缺失显式 `no_data`。
- **遥测/provider（2）**：`2b5f17a` 缺失 colab session 保持 `no_data`（不伪造 0）；
  `7486ead` colab overflow/租约生命周期/alive producer + JSONL store。
- **harness 入口/凭据（2）**：`a1fbc8e`、`3e04b0c` 把 `harness/` 加入
  `python -m harness` 的 `sys.path`（`cred` 可裸 import `config`）。
- **Kaggle shaping/stagger（7）**：`afcef73`、`abcd934`、`a1899e1`（4h shaping
  与 min-online 冲突）、`9d4853c`（4h push gap + 4/5 轮转）、`37f1910`
  （proactive reclaim 保 online floor）、`37333f0`/`0c18dc1`（2 槽接班流水线
  72h 回测脚本与同 tick 替换计数）。
- **okx 工作区 provisioning（1）**：`ebab228` bootstrap 期在 `/work/okx`
  落下真实 checkout。
- **文档/报告（22）**：`1234619`、`1f8e49c`、`36efb81`、`70bcbdf`、`19861ea`、
  `cf83b6d`、`3c48de8`、`b8d8679`、`59a720a`、`b396178`、`1ae3378`、`a9e2b51`、
  `129360b`、`cc34df5`、`9d9ef1c`、`328c5ca`、`03c5910`、`0ec5470`、`af034e9`、
  `57a86df`、`2fc3245`、`82248fe`。

Merge（16，均为把已验证分支/自合并并入 beta）：

`e0dcb76`、`859647e`、`a2534d2`、`835172f`、`b52773c`、`8aa74be`、`84a345f`、
`f0392ae`、`92271c7`、`4e5f595`、`f054f45`、`bb2dd01`、`721a6d6`、`b8962bd`、
`7a203a2`、`5ec7a9e`。

## 三选一建议

### 1. 整提（推荐）

```bash
# merge lane 在 main 上执行（本 lane 不推 main/beta）
git fetch origin
git merge --ff-only origin/beta      # main 前进到 5ec7a9e，无 merge commit
git push origin main                # 只推一次
```

- 理由：main 是 beta 祖先，快进即可；37 个内容提交与对应测试同进同出，
  保留完整 merge 证据；回滚锚点明确（`d61da98`）。
- 注意：这是 ff 提升，main 历史将包含 beta 的自合并提交（`5ec7a9e` 等），
  属正常历史噪声，不影响树。

### 2. cherry-pick（不推荐）

53 项含 16 个 merge，且 shaping 修复彼此依赖（冲突解 → 4h 硬底 → online
floor），测试与实现同 commit 变更。挑单会漏测试/常量、易制造“代码新而测试旧”
或不一致默认值，并丢掉 merge 记录。仅当明确只要个别修复且能逐项补测试时才考虑。

### 3. 作废（不推荐）

beta 无 main 独有内容，所有改动已合入且有测试证据。作废会丢弃 37 个已验证
内容提交；若产品上否决 shaping 方向，应在 beta 上 revert 具体提交，而不是
整体作废。

## 部署/回测清单

### 0. 提升前

- 记录 `main_prev=d61da98`、`beta_verified=5ec7a9e`；重新 `ls-remote` 确认
  头未再动（在飞批次可能推进 beta）。头变了就重跑本 preflight。
- 备份/确认可回滚的上一版 harness 部署；确认 executor 磁盘 ≥20G。

### 1. okx provision 五仓（executor bootstrap）

- 变更：`WORKSPACE_REPOS` 由四仓变五仓
  `bridge / colab-lab / newapi / one-agent / okx`，okx 追加在最后；
  `PROVISION_VERSION` 提升为 `provision-okx-workspace-20261219.1`，
  monitor 会对存量 active 租约强制重跑一次 provisioning。
- 验证（在 lease executor 上）：

  ```bash
  for r in bridge colab-lab newapi one-agent okx; do
    test -d "/work/$r/.git" && echo "$r git=ok" || echo "$r git=MISSING"
    git -C "/work/$r" rev-parse --verify HEAD | head -1
    git -C "/work/$r" config --get remote.origin.url
  done
  git config --get-regexp 'url\..*insteadOf'
  df -h /work
  # 状态文件只看摘要，不整读：
  python3 - <<'PY'
  import json
  d=json.load(open('/work/.colab-lab/workspace-provision.json'))
  print(d.get('version') or d.get('provision_version'))
  for r in (d.get('repos') or {}):
      print(r, (d['repos'][r] or {}).get('status'))
  PY
  ```

- 期望：五仓都有 `.git`、remote 为 GitHub 形态且由 broker `insteadOf`
  改写（绝不匿名直连）、状态五仓 complete、okx 克隆不触发 20 GiB 预检失败。
  okx 的**隔离 lane** 工作区仍走 `okx_hygiene.clone_lane()`
  （`/work/ref/okx.git` + `/work/.okx-lanes/okx-<id>`），与 `/work/okx`
  常驻派发目录职责不同，勿混删。
- 回滚：重新部署 `d61da98` 版 harness；`/work/okx` checkout 可保留（无害），
  需要强制重跑时删除/改名 `workspace-provision.json` 后重启 monitor。
  不要删除 `/work/okx` 之外的 lane 目录。

### 2. Kaggle shaping

- 变更：`DEFAULT_STAGGER_MIN_PUSH_GAP_S=4h`（滚动 4h 至多 1 次提交）、
  `DEFAULT_STAGGER_MIN_INTERVAL_S=0`、有效间隔
  `max((12h+queue_est)/slots, 4h)`；5 槽 queue≈3.9h 时只轮转 4/5 槽
  （第 5 槽备用补位），online 目标仍为 3；`proactive_reclaim` 不得把在线数
  打到 floor 以下。
- 回测/验证：

  ```bash
  python3 -m pytest -q tests/test_kaggle_autostart.py tests/test_kaggle_stagger.py \
    tests/test_kaggle_stagger_plan_20261218.py tests/test_kaggle_stagger_phase_20261215.py \
    tests/test_kaggle_stagger_sim.py tests/test_kaggle_lead_stagger_20261215.py \
    tests/test_kaggle_lease.py tests/test_kaggle_shaping_conflict_20261218.py
  python3 harness/kaggle_stagger_sim.py --hours 72 --json        # 见冒烟节
  python3 scripts/kaggle_pipeline_backtest_20261218.py --hours 72 --json
  ```

- 验收看：`min_online>=3`、`no_same_tick_batch_push`、
  `push_gap_floor>=4h`、`submit_at_most_one_per_4h<=1`、
  `same_tick_replacement_at_most_one<=1`、`phase_cycle` 不更快。
- canary 观察：11h `drain_at` 时在线数不跌破 3、第 5 槽是否长期闲置、
  相邻提交间隔、queue≈3.9h 时的实际吞吐。
- 回滚：`harness/kaggle_lease.py`、`harness/kaggle_stagger_sim.py` 回到
  `d61da98` 版本并重启 controller；租约状态文件可保留（旧代码忽略未知字段）。
  若只是节奏过慢，可先调 `stagger_min_push_gap_s` 配置，不必整包回滚。

### 3. autostart

- 变更：**运行时代码未变**（本区间只改了
  `tests/test_kaggle_autostart.py`，断言默认 push gap 为 4h）。
  机制仍是 cron → `harness/keepalive.sh` → `harness/kaggle_autostart.py`。
- 验证：

  ```bash
  python3 harness/kaggle_autostart.py --dry-run --json   # rc=0
  python3 harness/kaggle_autostart.py --help
  # 生产机：确认 controller_alive=true / action=none，状态文件 0600，无重复 controller
  ```

  本沙箱内 dry-run 为 `would_launch`（无 controller，属预期）；生产机应 no-op。
- 回滚：无需回滚 autostart 代码；若 4h 默认导致 controller 起不来，
  回滚 `harness/kaggle_lease.py` 常量即可。

### 4. executor 租约/遥测

- 验证：provider-status 中 `sessions.active/max` 允许 `null`（no_data）；
  `overflow` 事件、`activated_at/reclaimed_at/reclaim_reason/alive_s` 正常；
  telemetry JSONL 路径/权限正确。canary 至少观察一个完整租约周期。
- 风险：JSONL 只追加、无轮转/保留，且逐条 `flush+fsync`；需监控磁盘增长。
- 回滚：`harness/executor_lease.py`、`executor_telemetry.py`、
  `provider_status.py`、`admin_pools.py`、`survival_log.py` 回到 `d61da98`；
  JSONL 可手工轮转/截断；仓外消费方需能容忍未知字段（提升前确认）。

### 5. cred / harness 入口

- 验证：仓库根 `python3 -m harness cred --help`（rc=0），临时 vault 上
  `cred doctor`（rc=0）；不输出任何凭据。无配置/算法变更。
- 回滚：`harness/__main__.py`、`harness/cred.py` 回旧版。

### 6. 提升与回滚流程

- 提升：merge lane 在 main 上 `git merge --ff-only origin/beta` 并只推一次
  main；本 lane 只推自己的 fix 分支。
- 部署后可回滚窗口：先回滚部署（上一版 harness），再决定是否回滚 main。
- main 回滚（需显式批准，因改写公共分支）：
  `git reset --hard d61da98 && git push --force-with-lease origin main`；
  或保留历史用 `git revert` 区间（53 项，较吵）。优先部署回滚。
- 状态文件：`workspace-provision.json` 可重建；`kaggle-lease.json` 不删
  （旧代码忽略新字段）；`executor-telemetry.jsonl` 手工轮转。

## 冒烟（模块 / 确切命令 / 结果原文脱敏，rc）

在隔离 clone 的 beta 树（`5ec7a9e`）上实跑：

| 模块 | 命令（TMPDIR=/tmp/colab-promote-pre-0603，pytest -q -p no:cacheprovider） | 结果 |
|---|---|---|
| workspace provision | `tests/test_workspace_provision_4repo_20261217.py tests/test_workspace_provision_okx_20261219.py tests/test_workspace_provision_per_repo_env_20261218.py tests/test_workspace_provision_stage_repo_env_20261218.py tests/test_gitcred_renew_socket_provision_20261218.py` | `20 passed in 15.35s`，rc=0 |
| Kaggle shaping/autostart/lease | `tests/test_kaggle_autostart.py tests/test_kaggle_stagger.py tests/test_kaggle_stagger_plan_20261218.py tests/test_kaggle_stagger_phase_20261215.py tests/test_kaggle_stagger_sim.py tests/test_kaggle_lead_stagger_20261215.py tests/test_kaggle_lease.py tests/test_kaggle_shaping_conflict_20261218.py` | `164 passed in 441.74s (0:07:21)`，rc=0 |
| executor lease/telemetry/cred | `tests/test_executor_lease.py tests/test_gitcred_dead_lease_20261218.py tests/test_harness_main.py tests/test_colab_provider_status_20261216.py tests/test_executor_telemetry_colab_20261218.py tests/test_executor_telemetry_colab_producer_20261218.py` | `247 passed, 23 subtests passed in 75.23s (0:01:15)`，rc=0 |
| 重建 clone 后复核子集 | `tests/test_workspace_provision_okx_20261219.py tests/test_kaggle_autostart.py tests/test_kaggle_shaping_conflict_20261218.py` | `19 passed in 3.57s`，rc=0（上述子集，不重复计数） |
| harness cred 入口 | `python3 -m harness cred --help` | rc=0；`usage: cred.py ...` |
| autostart 真实入口 | `python3 harness/kaggle_autostart.py --dry-run --json` | rc=0；`"action": "would_launch"`（沙箱无 controller，预期） |
| 五槽仿真（短窗粗 tick） | `python3 harness/kaggle_stagger_sim.py --hours 24 --tick-s 300 --slots 5 --queue-h 5 --json` | rc=1；`min_online/no_same_tick/push_gap/4h/same_tick` 均 true，`phase_cycle=false`（300s tick 量化误差，非验收口径） |
| 接班流水线（短窗） | `python3 scripts/kaggle_pipeline_backtest_20261218.py --hours 24 --tick-s 300 --json` | rc=1；`measured_h=0`（24h 等于默认 warmup 24h），非验收口径 |
| 五槽仿真 72h 全量 | `python3 harness/kaggle_stagger_sim.py --hours 72 --json` | `ok=true`，7/7 checks（`min_online`、`no_same_tick_batch_push`、`push_gap_floor`、`submit_at_most_one_per_4h`、`same_tick_replacement_at_most_one`、`phase_cycle`、`phase_gap`）全 true；`max_pushes_in_rolling_4h=1`、`max_same_tick_slot_replacements=0`、`min_push_gap_s=14400` |
| 接班流水线 72h 全量 | `python3 scripts/kaggle_pipeline_backtest_20261218.py --hours 72 --json` | `ok=true`，9/9 checks 全 true（`measured_h=48`、`tick_s=300`、`min_online=2` 为脚本默认，非生产口径） |

说明：短窗粗 tick 的 rc=1 是因为参数不是验收口径，不是产品回归；验收以
72h 默认 tick 或 pytest 仿真用例为准。okx provisioning 的真实网络克隆路径
未在本沙箱跑（会拉私仓并写 `/work`），由单测覆盖、部署 canary 验收。

## 新问题

无阻塞提升的新问题。非阻塞观察：

1. 任务背景的 beta 头（`7a203a2`）已过时，在飞合并会继续移动 beta 头；
   提升必须以当次 `ls-remote` 为准，勿按旧 SHA 操作。
2. 默认 tick 的 72h 仿真 CLI 本次约 14 分钟、接班流水线约 5 分钟，CI/人工
   验收需留足超时；不是功能缺陷。
3. 短窗粗 tick 仿真会因相位量化返回 rc=1，建议验收脚本只认 72h 默认口径，
   避免误判。
