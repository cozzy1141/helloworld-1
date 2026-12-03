# P3-H3 双源补货 + 短命熔断扩展 实施报告（2026-12-03）

状态：**段0 进行中**（骨架已落，实现与测试待段1）

- 仓库：`stickland1101/colab-lab`
- 分支：`feat/supply-dual-source-20261203`（**只推分支，不合 main，禁部署，禁本地打包**）
- 基线：`origin/main` = `d56aa9e`（H1 参数层 + churn P0-1 已在 main）
- Lane：`/work/colab-lab/lane-supply-2730`（`tree:0 --no-checkout` 稀疏克隆，sparse 取 `harness/ tests/ reports/`）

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

## 3. 测试与证据（段1 回填）

（待回填：定向 pytest、全量失败集与基线 diff、push 记录）

<!-- END-MARKER -->
