# P3-H3 双源补货 + 短命熔断扩展 实施报告（2026-12-03）

状态：**段2段D收口完成**（段A定向、段B双侧全量与 CPU runner、段C影子零消费证据均已回填）

- 仓库：`stickland1101/colab-lab`
- 分支：`feat/supply-dual-source-20261203`（**只推分支，不合 main，禁部署，禁本地打包**）
- 基线：`origin/main` = `d56aa9e`（H1 参数层 + churn P0-1 已在 main）
- Lane：`/work/lane-h3`（持久工作目录；只操作目标分支，不合并 main）
- 本回合环境：Python `3.13.18`、pytest `8.4.2`；以本回合同环境实测结果为准，历史报告中的测试计数不作为本回合证据。

## 1. Gate0（实测）

| 项 | 命令 | 实测 |
| --- | --- | --- |
| 远端可达 | `git ls-remote https://github.com/stickland1101/colab-lab.git HEAD` | `d56aa9e…` **rc=0** |
| 凭据 | `credential.helper="store --file=/work/credstage/.git-credentials"`（**仅写路径，值不进任何输出**） | 已配置 |
| 克隆方式 | `git clone --filter=tree:0 --no-checkout --branch main`（禁 raw 全量、禁 blob:none） | rc=0 |
| 稀疏集 | `harness/ tests/ reports/ pyproject.toml requirements*.txt` | `git read-tree -mu HEAD` 物化成功 |
| H1 产物 | `harness/lease_params.py` | 41067 bytes，存在 |
| churn P0-1 | `harness/rotation.py` / `rotation_controller.py` | 存在（短命熔断/全局 8/hr 已封板） |

## 2. 设计要点（段1 实现口径）

- **接班触发改生存分位**：当前租约"活到接班者就绪的概率" `< 0.8` 时触发接班。
  用 H1 `lease_params.survival_prob(provider, account, age, busy, H)`，`H` = 接班建立延迟实测中位：
  Colab `75s`、魔搭 `168s`、Kaggle `240s`。替代固定提前量 `lead_s`。
- **接班源优先级**：*基荷空位（Kaggle/魔搭常驻）优先* → 其次 Colab 新开。
- **BudgetGate 全路径统一**：补货 / 接班 / 恢复 / 手动 ensure 四条创建路径
  统一过分档周限 + 日启动上限 + 全局 `8/hr`；手动 ensure 显式覆盖须留审计日志。
- **全局 8/hr 队列语义**：跨账号合计超限时**排队不丢弃**（`queued` 决策，下一窗口放行）。
- **SupplyState 原子写**：熔断档位/连续短命/全局创建时间戳/queued 队列持久化到状态目录，
  原子替换（tmp + `os.replace`），重启不丢。
- **shadow JSONL**：`enabled=False` 时 `evaluate_supply` **只写** shadow 决策日志
  （`{ts, kind, source, account, count, reason, mode:"shadow"}`），**不真建租约**；
  状态目录 `supply-shadow.jsonl`，供监督轮核对。
- **启用门不变**：`floor.include_leased_pools` 默认关；Kaggle/魔搭储备**不计入 Colab floor**、
  **不进一般池准入**；Colab 侧 `release`（10 分钟释放）与 `circuit`（短命熔断）为**真实动作面**，须有护栏
  （释放前确认无在途会话与未 checkpoint 工作）。

## 3. 段1 计划（本段落地口径）

新建 `harness/supply_policy.py`（纯决策层，无网络、无真实创建副作用），对外接口：

| 符号 | 职责 |
| --- | --- |
| `SupplyState` | 可持久化状态：熔断档位/连续短命计数/全局创建时间戳环/queued 队列；`load()`/`save()` 原子写（tmp + `os.replace`） |
| `BudgetGate` | 统一分档周限 + 日启动上限 + 全局 `8/hr`；`admit()` 返回 allowed / queued / denied，四类创建路径（补货/接班/恢复/手动 ensure）共用 |
| `successor_triggered()` | 用 `lease_params.survival_prob()` 判 `S(H) < 0.8`；`H` = 接班建立延迟实测中位（Colab 75s / 魔搭 168s / Kaggle 240s） |
| `replenish_plan()` | 按优先级产出补货计划：基荷空位（Kaggle/魔搭常驻）→ Colab 新开；含预算分摊 |
| `evaluate_supply()` | 入口：`enabled=False` 只写 shadow JSONL 决策日志、不建租约、不消费预算与全局启动计数；`enabled=True` 才走真实动作面 |
| `shadow log` | `supply-shadow.jsonl`，每行 `{ts, kind, source, account, count, reason, mode:"shadow"}` |

关键约束（不可退让）：

1. **影子模式零消费**：`enabled=False` 时既不扣预算、也不进全局 `8/hr` 计数，只写日志。
2. **真实动作面**：`release`（10 分钟释放）与 `circuit`（短命熔断）在启用后为真实动作，须有护栏（释放前确认无在途会话/未 checkpoint）。
3. **参数不另造表**：熔断退避 `120→600→1800→7200`、3 连休整、全局 8/hr、`S(H)<0.8`、接班延迟中位全部取自 `harness/lease_params.py` / `harness/rotation.py` 既有常量，`supply_policy` 只 import 复用。
4. **储备隔离**：Kaggle/魔搭储备不计入 Colab floor、不进一般池准入（沿用 `floor.include_leased_pools=False` 口径）。

段1 单测（`tests/test_supply_policy.py`）覆盖：补货优先级、预算分摊、熔断触发/半开/恢复、
影子日志字段完整性、影子模式不消费预算/计数。定向绿后 commit+push；段2 再做全量 junitxml 与基线 diff。

## 4. 段1 实施计划（r3 回合登记）

**当前检查点**：`17e43cb`（`harness/supply_policy.py` 956 行初稿已推远端；**尚无**
`tests/test_supply_policy.py`，本段只登记计划，不写实现代码）。

段1 单测清单（`tests/test_supply_policy.py`，全部离线、临时目录、无网络）：

| # | 组 | 断言要点 |
| --- | --- | --- |
| 1 | 接班生存分位 | `H` = Colab 75s / 魔搭 168s / Kaggle 240s；`successor_survival` 与 `lease_params.survival_prob` 同值；`S(H)<0.8` 触发；阈值 0/1 边界；同危害下 provider 的 `H` 差异改变结论 |
| 2 | 预算全路径 | 日启动上限拒绝；24h/7d 时长拒绝；补货/接班/恢复/手动 ensure 四类共用同一门；全局 8/hr 超限 `queued` 且下一窗口 `release_queued` 放行；`consume=False` 零写状态；手动 ensure 必留审计；未知 kind 抛错 |
| 3 | 状态持久化 | `SupplyState` 原子写（无 `.tmp` 残留）、嵌套目录、load/save 往返；坏 JSON 回空态；`prune` 只留 1h 内创建时间戳 |
| 4 | 短命熔断扩展 | 短命死亡 120→600→1800→7200；3 连短命至少 7200s 休整；长命死亡清零；未知寿命按短命；熔断按 provider+account 隔离 |
| 5 | 双源有效库存 | provider 别名归并；`deficit` / `reserve_total` / `effective_total` / `coverage`；补货优先级 Kaggle → 魔搭 → Colab；无来源返回 shortfall；预算预演累计但不消费 |
| 6 | 影子零消费 | `enabled=False` 写 JSONL 且每行恰好 `{ts,kind,source,account,count,reason,mode}`；`mode="shadow"`；`state.to_dict()` 前后完全不变；不占全局计数、不进排队、不写审计 |
| 7 | 真实动作面护栏 | 空闲满 600s 才释放；有会话/在途/未 checkpoint 阻断；ACTIVE 角色不释放；双源储备覆盖 floor 才取消 warm；warm 有会话时 `cancel=False` |
| 8 | 回放对比 | 先比 `ratio`（高者 better），平手再比 `p95_successor_latency_s`（低者 better）；`ReplayResult` 对象与 dict 均可 |

**全量对照口径**：基线 `origin/main d56aa9e`（`d56aa9e8222b57a0f9695ef1d8962e99d77f8572`），
全量 pytest 基线为 **4 failed / 1114 passed**；本分支全量必须得到**同一失败集**
（按 nodeid 排序后 `diff=0`，不得新增失败、不掩盖既有 4F）。

**执行顺序**：

1. 写 `tests/test_supply_policy.py`，先跑
   `python3 -m unittest discover -s tests -p 'test_supply_policy.py' -v` 定向绿；
2. 在 `d56aa9e` 与分支各跑一次全量 pytest 并落 `--junitxml`，抽失败 nodeid 排序 diff；
3. 定向 + 全量证据回填本节，commit + push，`ls-remote` 自证头值。

段1 完成标志：定向全绿 + 全量失败集与基线 `diff=0`。段2 才做报告终稿与
`H3-SUPPLY-DONE` 标记。

## 5. 测试与证据（段2分块回填）

### 5.0 证据登记表

| 证据块 | 状态 | 结果/产物 |
| --- | --- | --- |
| Gate0、分支头与报告骨架 | 已完成 | `1d886ad`；远端目标分支头核实为 `1d886ade...` |
| 定向 `test_supply_policy.py` | 已完成 | **41 passed**；JUnit `artifacts/targeted-supply-policy.xml`；日志 `artifacts/targeted-supply-policy.log` |
| 分支与 `d56aa9e` 全量 pytest/JUnit/失败集 diff | 已完成 | 基线 `1093P/25F`；分支 `1134P/25F`；失败集 `diff=0` |
| `cpu_runner` 两侧各 3 次 | 已完成 | 两侧各 3 次均 `19 passed`，无 flake |
| 段C影子零消费复核 | 已完成 | 静态无生产调用点；动态定向 **42 passed**；`artifacts/segment-c-targeted.xml`、`artifacts/segment-c-targeted.log` |
| 最终 `ls-remote` | 已完成 | 目标分支最终头 `167b52de...`，显式 URL 核验 rc=0 |

本回合统一环境为 Python `3.13.18`、pytest `8.4.2`。全量对照使用 `/work` 下独立基线 worktree，命令为 `python -m pytest -q --tb=no -p no:cacheprovider --junitxml=...`；JUnit XML 与日志保存于 `/work/lane-h3/artifacts/`。

### 5.1 段B：双侧全量对照

基线使用独立 worktree `/work/lane-h3-baseline`，提交
`d56aa9e8222b57a0f9695ef1d8962e99d77f8572`；分支使用 `/work/lane-h3`，段B提交
`61ee4ffd2f727e69919d7953f88a66728172ee89`。同一环境为 Python `3.13.18`、pytest `8.4.2`。

| 侧 | 结果 | 产物 |
| --- | --- | --- |
| `d56aa9e` 基线 | **1093 passed / 25 failed / 0 errors**（1118 tests） | `artifacts/baseline-full.xml`、`artifacts/baseline-full.log` |
| `0ff5b83` 分支 | **1134 passed / 25 failed / 0 errors**（1159 tests） | `artifacts/branch-full.xml`、`artifacts/branch-full.log` |

从两份 JUnit XML 提取 nodeid 并排序后，`ONLY_BASELINE` 为空、`ONLY_BRANCH` 为空、`DIFF_ZERO=True`；完整输出保存为 `artifacts/full-failure-diff.txt`。因此本分支没有新增失败。两侧共同的 25 个失败节点为：

```text
tests.test_admin_app.AdminHTTPTest::test_check_optional_deps_reports_status
tests.test_colab_auth.GetCredentialsTest::test_expired_creds_refresh_and_store
tests.test_colab_auth.GetCredentialsTest::test_expired_without_refresh_token
tests.test_colab_auth.GetCredentialsTest::test_get_account_token_no_token
tests.test_colab_auth.GetCredentialsTest::test_get_account_token_refreshes
tests.test_colab_auth.GetCredentialsTest::test_get_account_token_valid
tests.test_colab_auth.GetCredentialsTest::test_install_patches_both_modules
tests.test_colab_auth.GetCredentialsTest::test_valid_creds_no_refresh
tests.test_config.NamedAccessorsTest::test_defaults_with_clean_env
tests.test_env_report.CollectHostTest::test_keys_present
tests.test_env_report.CollectHostTest::test_runtime_quirks_keys
tests.test_login_finish.MainArgsTest::test_empty_arg_returns_2
tests.test_login_finish.MainArgsTest::test_no_args_returns_2
tests.test_login_finish.MainArgsTest::test_url_without_code_returns_2
tests.test_login_start.PkceTest::test_charset_and_length
tests.test_login_start.PkceTest::test_pair_consistent
tests.test_login_start.PkceTest::test_random_each_time
tests.test_login_start.PkceTest::test_redirect_uri
tests.test_remote_runner.RunCodeTest::test_execute_failure_still_releases
tests.test_remote_runner.RunCodeTest::test_success_releases
tests.test_run_remote.MainTest::test_main_artifact_written
tests.test_run_remote.MainTest::test_main_remote_failure_rc
tests.test_run_remote.MainTest::test_main_returns_remote_rc
tests.test_run_remote.MainTest::test_no_args_returns_2
tests.test_run_remote.MainTest::test_template_executes_locally
```

这些共同失败来自同一宿主环境差异（可选模块缺失、`/root`/`/tmp`/`/content` 路径假设及 Python 3.11 假设），不属于 H3 分支新增回归；历史报告中的 `4F/1114P` 是另一环境的旧数字，本回合以 JUnit 实测为准。

### 5.2 段C：影子零消费与生产选路不变

- 静态扫描 `harness/` 的 Python 生产代码未发现 `import supply_policy`、`from supply_policy` 或 `supply_policy.` 调用点；`evaluate_supply` 仅由专用离线测试调用。入口位于 `harness/supply_policy.py:742`，签名默认 `enabled: bool = False`，其影子分支只写 JSONL，不建租约、不扣预算、不增加全局 8/hr 计数。
- `harness/rotation.py:243-245` 的 `PoolConfig.enabled` 默认值为 `False`，`harness/rotation_controller.py:594-602` 的缺省解析也使用 `DEFAULT_POOL_ENABLED=False`。`floor.include_leased_pools` 启用门保持默认关闭；Kaggle/魔搭只作为储备来源，继续影子-only，不计入 Colab floor，也不进入一般池准入。
- 新增 `TestShadowEvaluate.test_shadow_does_not_change_production_selection`：对同一账号/租约输入调用 `rotation.pick_account()`，将完整 `{chosen, rows}` 结果按排序 JSON 序列化；在中间调用 `evaluate_supply(..., enabled=False)` 后再次序列化，前后逐字相同。测试同时断言函数默认 `enabled` 为 false、返回 `mode=shadow`/`consumed=false`，且 `SupplyState.creates`、`queued`、`audit` 均为空。
- 段C定向实跑：`python -m pytest -q tests/test_supply_policy.py --junitxml=artifacts/segment-c-targeted.xml` → **42 passed in 0.16s**；日志与 JUnit 已落盘。段C检查点先后为 `e7f720e`、`167b52d`，均已推送。

## 6. 收口与合并前置

- H3 双源补货实施仅停留在分支；未合并 main、未部署、未本地打包，任何启用门语义均未修改。
- 若进入合并流程，必须排在危害合并之后，将目标分支 rebase 到最新 main，再重跑段C定向测试并复核段B失败集 `DIFF_ZERO`；本报告不执行该合并前置动作。
- 最终显式远端核验：`git ls-remote https://github.com/stickland1101/colab-lab.git refs/heads/feat/supply-dual-source-20261203` 返回 `167b52de809153f9d2d57c4d69703514fe579d3e`。

`tests/test_cpu_runner.py` 两侧分别单跑 3 次，6 次均为 **19 passed**、rc=0，无时序 flake。逐次 XML/日志与汇总位于 `artifacts/cpu-{baseline,branch}-{1,2,3}.{xml,log}` 和 `artifacts/cpu-runner-flake.log`。

<!-- END-MARKER -->
