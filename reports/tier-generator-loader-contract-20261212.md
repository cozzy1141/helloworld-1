# 档位 generator/loader 样本数契约（TIER-CONTRACT-20261212-DONE）

Lane：`fix/tier-generator-loader-contract-20261212`
隔离目录：`/work/colab-lab-tier-contract-20261212`（未用共享 `/work/colab-lab`）
临时目录：`/tmp/lane-tier-contract-20261212/`（日志、基线输出只写这里）
合入目标：`beta`（不动 `main`，不部署，不改 `survival-tiers.json`）

## 0. Gate0

```
$ hostname
d616546cf4e2
$ ls -ld /work            -> drwxr-xr-x 7 root root 4096 Dec 12 06:27 /work
$ ls -l /work/gitcred-stage/.git-credentials
-rw------- 1 root root 128 Dec 12 05:33 /work/gitcred-stage/.git-credentials
$ df -h /work             -> 108G 总量，可用 108G（>> 20G 门限）
```

落在租约宿主（非控制面 `hcss-ecs-47d5`），`/work` 与 staged 凭据在位 → Gate0 通过。
clone / fetch / push 全程带
`-c credential.helper='store --file=/work/gitcred-stage/.git-credentials'`。
分支核查只用 `ls-remote` + 本地已有对象，未做全量抓取式比对。

## 1. 契约缺口（代码级根因）

`harness/survival_tiers.py` 旧版只从**条目内部**读样本数：
`{"tiers": {"<slug>": {"tier": "T4", "n": 0}}}`。而控制面生成器
`/home/collin/bin/survival-tiers.py`（**不在本仓库**，且本 lane 无控制面 SSH）
实际写出的是：

```json
{
  "updated_at": "2026-12-12T14:17:05Z",
  "tiers": {"primary": "T4", "cozzy1141": "T3", "cozzy1148": "T3"},
  "stats": {
    "primary":   {"n": 88, "note": "recomputed"},
    "cozzy1141": {"n": 1,  "note": "small-sample keep"},
    "cozzy1148": {"n": 0,  "note": "small-sample keep"}
  }
}
```

样本数在**顶层 `stats`**，`tiers` 是扁平 `slug -> "T3"`。旧 loader 于是恒定读到
`samples={}`、`is_small_sample()` 恒 False → 4651 的“小样本 T4 解除钉死”
从未触发；若生成器之后再把某个小样本写回 `T4`，账号就会被重新钉死，只能靠
手改/keep-prev 维持。`probe_eligible` 也从未被填过，资格日志看不到探针标记。

## 2. 修复内容（仓库侧）

### 2.1 `harness/survival_tiers.py`

- 新增 `_extract_top_level_counts(payload)`，读取**顶层**每账号样本数/探针标记，
  三种写法任一即可：
  1. **现行生成器格式**：`stats.<slug>.n`（别名 `n`/`samples`/`sample_n`/
     `sample_size`/`observations`/`deaths`/`events`），可选
     `stats.<slug>.probe_eligible`；`accounts` 容器名同义；
  2. **条目内联格式**（原行为，保留）；
  3. **可选新格式**：顶层 `"samples": {"<slug>": <n>}` 与
     `"probe_eligible": ["<slug>", ...]` 或 `{"<slug>": true}`。
- 合并优先级：条目内联值优先，顶层值只补缺（`setdefault`）；
  `probe` 标记取并集。
- 只收录**已出现在 `tiers`** 里的账号的顶层统计：无档位的账号本来就不受
  T4 门控，不必靠样本数解除钉死，避免把无关键（`stats.total` 等汇总项）误当账号。
- `_probe_flag()` 抽出统一的布尔归一化（bool/数字/`"1"/"true"/"yes"/"on"/"probe"`）。
- 解除钉死语义不变：仅 `T4` + （样本数 < `MIN_TIER_SAMPLE_N`(3) 或
  `probe_eligible`/`small_sample` 为 true）时降为未知档位（T3 等效、有资格），
  快照记 `small_sample`，`tier_samples` / `probe_eligible` 透传到账号视图与
  资格日志。T1/T2/T3 一律不动。

### 2.2 `docs/LEASE-ROTATION.md` §3.1.4

写明三种兼容格式、合并优先级、14:17 现场格式，以及生成器侧最小配套改动。

### 2.3 `tests/test_tier_small_sample_20261212.py`

新增 `RealTiersFileContractTest`（9 个用例），用 **14:17 真实格式**（`stats` 在
顶层、无 `samples` 字段）构造 tiers 文件：

- 顶层 `stats.<slug>.n` 能被读到（`cozzy1148`→0、`cozzy1147`→2、`primary`→88）；
- 小样本被标 `probe_eligible`；真 T4（`primary` 88 / `cozzy1178` 40 / `cozzy1180` 7）
  不被标；
- **小样本即使写 `T4` 也解除钉死**（6 账号 T4 变未知档位 + `small_sample` 留痕）；
- **真 T4（n 达标）池已满时仍被门控**（`blocked_by=tier`）；
- **池低于 `min_serving` 时真 T4 兜底仍生效**（`tier_fallback_allowed` +
  `allow_t4` 放行，候选行带 `tier_fallback`）；
- 真实格式下池空时优先小样本拉起池子，而不是真 T4；
- 显式新格式（顶层 `samples` + `probe_eligible` 列表）兼容；
- 条目内联值优先于顶层值；`stats` 汇总键忽略；只有 `stats` 没有 `tiers` 时
  不凭空造账号。

### 2.4 生成器侧配套（控制面，最小 diff 说明，本 lane 不执行）

生成器源码**不在本仓库**，无法从该 lane 修改。好消息：**现行代码不改也能生效**
—— loader 现在读的就是它已经在写的 `stats.<slug>.n`。建议的最小配套改动：

```python
# control plane: ~/bin/survival-tiers.py, 每个账号统计条目
stats[slug] = {
    "n": n,                                   # 已经在写，保持
    "note": "small-sample keep" if n < 3 else "recomputed",
    "probe_eligible": n < 3,                  # 新增（可选但推荐）：显式契约字段
}
```

- 阈值与仓库一致：`n < 3` → `probe_eligible: true`。
- `tiers` 可继续写扁平 `slug -> "T3"`；若确实要写 `T4`，**必须**同时保留
  `stats.<slug>.n`，否则 loader 无据可依，账号仍会被当“真 T4”门控。
- 建议日志打印本轮回写 `T4` 的账号与样本数，便于核对（
  `tier_written=slug:T4(n=0,probe)`）。
- 不要写空的 `"samples": {}` 覆盖真实值；顶层 `samples` 只作为可选新格式。

## 3. 测试与基线对比（离线，未部署）

基线 = 合入前 `origin/beta 6903258`（同一隔离 checkout，未改代码）。

| 运行 | 结果 | 失败集 |
| --- | --- | --- |
| 基线 `python3 -m pytest tests/ -q --tb=no` | **25 failed, 1749 passed**, 8 skipped | `/tmp/lane-tier-contract-20261212/baseline-failed.txt` |
| 修复后（同一命令） | **25 failed, 1758 passed**, 8 skipped | `/tmp/lane-tier-contract-20261212/post-failed.txt` |

- 失败集合 `diff` 为 **完全一致（IDENTICAL-FAILURE-SET）**，全部是预存环境缺口，
  与档位代码无关：缺 `google-auth`/`google-auth-oauthlib` 等依赖
  （`test_colab_auth`、`test_login_start`、`test_login_finish`、
  `test_remote_runner`、`test_run_remote` 的 `ModuleNotFoundError`），以及
  `test_admin_app::test_check_optional_deps_reports_status`、
  `test_config::test_defaults_with_clean_env`、`test_env_report::CollectHostTest`
  等宿主环境断言。
- 新增 9 个用例全部通过（1758-1749=+9），档位相关子集
  `test_tier_small_sample_20261212 + test_rotation_tiers + test_rotation_controller
  + test_rotation + test_pool_scaleout_optimizations + test_supply_policy`
  在合并后的 beta 上 **339 passed**。
- 注：首轮基线跑时 `test_executor_lease::test_maybe_rotate_switches_before_expiry`
  偶发失败一次（并行 lane 抢 CPU 的时序敏感用例），复跑未再现，不在失败集合中。

## 4. 合入

- 合入前重新 `fetch origin beta`：仍为 `6903258`（并行 kaggle lane 未先合），
  **无需 rebase**，修复分支即基于它。
- 仅合入 `beta`，未合 `main`，未部署，未改 `survival-tiers.json`。
- 修复 commit：`0a87a4c`
- 合并 commit：`410be5c`（`--no-ff`）
- beta 新头：合并 commit `410be5c`（本报告 commit 紧随其后，单次 push）
- 只 push `beta` 一次；push 后 `git merge-base --is-ancestor
  fix/tier-generator-loader-contract-20261212 origin/beta` 通过，随后删除远端与
  本地修复分支。

## 5. 部署后复验清单（只合 beta，不部署）

1. 控制面部署/重启后，下个 `:17` 重算的下一个 tick：
   `~/.local/state/colab-lab/survival-tiers.json` 的 6 个小样本账号
   （cozzy1141/1147/1148/1149/1163/1174）**不再**出现“T4 钉死”：日志/状态里
   表现为 `tier=""`（未知档位）+ `probe_eligible=true` + `tier_samples` 为真实 n。
2. 若某轮生成器把其中某个账号写回 `T4`：因为 `stats.<slug>.n` 存在，
   loader 必须仍然解除钉死（`small_sample{slug: "T4"}`）；若没解除，说明控制面
   在用旧 loader 或 `stats` 里丢了 `n`——按 §2.4 核对生成器输出字段。
3. 池 `serviceable` 保持 `>= min_serving=2`：`rotation.json` 的 `capacity` /
   `serviceable` 不低于 2；池空或低于 2 时 T4 兜底日志
   （`档位兜底：可服务租约低于 min_serving`）应出现且能拉起。
4. 资格日志可见小样本探针标记：逐账号 eligibility 行里
   `probe_eligible=true`、`tier_samples=<n>`、`reason="档位探针：小样本账号按未知
   档位（T3 等效）放行攒样本"`；真 T4（primary/cozzy1178/cozzy1180）仍是
   `blocked_by=tier`。
5. 观察一个小样本账号能真正跑起来并攒到 `n>=3` 后再被重新评估档位（说明
   “没数据 → T4 → 永不运行”死循环已解除）。
6. 若控制面按 §2.4 补了 `probe_eligible` 字段：`stats.<slug>.probe_eligible`
   与本报告阈值（`n<3`）一致，且与 loader 判定无冲突。

## 6. 收尾核实

push 前已确认修复 commit/分支是 beta 合并 commit 的祖先：

```
$ git merge-base --is-ancestor 0a87a4c 410be5c; echo $?
0
$ git merge-base --is-ancestor fix/tier-generator-loader-contract-20261212 beta; echo $?
0
```

push（单次 `git push origin beta`）后执行并核对：

```
$ git rev-parse origin/beta                        # = 本地 beta HEAD
$ git merge-base --is-ancestor fix/tier-generator-loader-contract-20261212 origin/beta; echo $?
0
$ git push origin --delete fix/tier-generator-loader-contract-20261212
$ git branch -D fix/tier-generator-loader-contract-20261212
$ git ls-remote --heads origin fix/tier-generator-loader-contract-20261212   # 空
```

实际输出见本 lane 结算报告（chat closeout）。
