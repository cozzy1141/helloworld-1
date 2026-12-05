# SNT1 生存日志 schema + 写入器收尾报告

Marker（末行）：`SNT1-SCHEMA-DONE`
分支：`feat/snt1-survival-schema-20261204`
远端：`https://github.com/stickland1101/colab-lab.git`
基线：`fb149d8a193d82524cb031b013185a65538039f6`（本分支分叉点，等价 remote `merge/claim-max-ttl-20261204`）
现 main 头（合入前须 rebase 目标）：`1e662f9d23cd56a156bec9cab3e6bb265d5f4b92`

## 范围

三源（Kaggle / ModelScope / Colab）survival JSONL 追加写入器、事件折叠、sessions 桥接 join，
以及现有生命周期记录点的接线。调度 / drain / 预算语义保持不变；本分支不合 main、不部署、
不本地打包。实现与 15 条定向测试已在 `1b901cb` 推送；本回合仅收尾（复跑自证 + 报告终稿）。

## Schema 字段表（事件行，`harness/survival_log.py`）

每行一个 JSON 对象，字段契约见 `EVENT_FIELDS` 与 `validate_event()`：

| 字段 | 类型 | 语义 |
| --- | --- | --- |
| `ts` | float（epoch 秒） | 事件发生的墙钟时间戳 |
| `ts_iso` | str | 上述 `ts` 的 UTC ISO8601 表示（毫秒精度），便于人读 |
| `provider` | str，枚举 | 事件来源，`kaggle` / `colab` / `modelscope` 之一（`PROVIDERS`） |
| `account` | str | 账号 slug（三源各自的账号标识） |
| `lease_id` | str | 租约唯一 id；空串事件被 `append()` 直接丢弃 |
| `seq` | int，>=1 | 每租约单调递增序号，幂等键（见下） |
| `event` | str，枚举 | 事件名，见下 |
| `data` | dict | 事件负载，缺省 `{}`；不同事件带不同键 |

事件名（`EVENT_*` 常量）：`register_start`（起租）、`queued`（排队/部署中）、
`running`（平台 running）、`active`（注册完成/心跳到位）、`wake`（modelscope sleeping 唤醒）、
`alive`（存活心跳）、`draining`（主动排空）、`death`（终态 退休/丢失，`data.cause`+`data.lost`）、
`successor_start`（接班租约已起，写在旧租约上，`data.successor_id`+`data.gap_s`）。

## 幂等语义（重复事件折叠规则）

- **写入幂等键 = `(lease_id, seq)`**：`append()` 显式传入 `seq <= 已有最大 seq` 时为空操作，
  返回 `False`；未传 `seq` 时自动分配 `max+1`。打开文件时从现有行重建每租约最大 seq
  （`_repair_tail` 索引），故重开后幂等仍成立。
- **尾行截断容忍**：打开时若末尾无换行且为残缺 JSON，截掉；若为完整行仅缺换行则补换行
  （读侧容忍、写侧截断），保证追加不被半行污染。
- **逐行 `flush`+`fsync`**：每行落盘即持久化，进程崩溃不丢已写事件。
- **折叠（fold）**：同一 `lease_id` 事件按 `(seq, ts)` 排序聚合为一条生存记录；每类时间点
  只取首次出现（`register_start`/`wake`→push、`queued`、`running`、`active`→register、
  `alive` 取最大、`draining`、`death`、`successor_start`）。重复写入因幂等不会落到文件，
  折叠无需去重；若历史存在重复 seq，折叠按排序后首/最大值取定，结果确定。
- **记录入口 `record()` 绝不抛异常**：任何写入失败只返回 `False`，永不阻断租约主流程。

## 三源钩子落点（事件写入接线）

统一入口 `survival_log.record(provider, account, lease_id, event, data, ts=)`；三源在既有
生命周期代码点调用，均为旁路写入、失败不影响主流程（`record()` 捕获全部异常返回 `False`）。

### Kaggle — `harness/kaggle_lease.py`
- `_start_lease()`：`register_start`（data: backend/slot/ref/predecessor）。
- `_tick_lease()`：`queued`（QUEUED 且未超时）、`running`（starting→running）、`active`
  （迁入 LEASE_ACTIVE）、`alive`（active 且平台 running）、`draining`（到 drain_at 首次标脏）。
- `_retire()`：`death`（data: cause/lost）。
- `_start_successors()`：`successor_start`（写在旧租约上，data: successor_id/gap_s）。

### ModelScope — `harness/modelscope_lease.py`
- `_start_lease()`：`register_start`（data: backend/site/generation/predecessor）。
- `_wake()`：`wake`（sleeping 重建，data: attempts）。
- `_tick_lease()`：`active`、`alive`、`queued`（PLATFORM_STARTING）、`draining`。
- `_retire()`：`death`；`_start_successors()`：`successor_start`。

### Colab — `harness/executor_lease.py`
- `LeaseManager.create()`：`register_start`（data: name/role/accelerator）。
- `_bootstrap()`：`active`（data: endpoint/pi_version）、失败分支 `death`（cause=bootstrap_failed, lost=True）。
- `mark_draining()`：`draining`；`promote()`：`active`（data: role=promoted）。
- `_stop_worker()`：`death`（cause=reason, lost=False）；`_recover()`：`death`（lost=True）。
- `_rotate_worker()`：`successor_start`（写在旧租约上）；`_probe_active()`：`alive`（探活成功）。

## 双侧对账（本回合复跑自证）

同一解释器、同一命令 `python3 -m pytest -q --tb=no` 两侧复跑：

| 侧别 | 提交 | collected | passed | failed |
| --- | --- | ---: | ---: | ---: |
| 分支 | `1b901cb85734b9ed16e8bd289c064ad85d51fdf2` | 1214 | 1189 | 25 |
| 基线 | `fb149d8a193d82524cb031b013185a65538039f6` | 1199 | 1174 | 25 |

- 失败集**对称差 = 0**（两集合完全相同；25 条相同失败均为既有环境/主机/MCP-SDK 兼容问题，
  集中在 `test_admin_app`、`test_colab_auth`、`test_config`、`test_env_report`、`test_login_*`、
  `test_remote_runner`、`test_run_remote`；本分支未引入新失败）。
- 分支比基线多 **15** 条测试（1214-1199），即新增的 `tests/test_survival_log.py` 定向测试，
  且全部通过（+15 passed 完全对齐 1189-1174）。
- **合入前须先 rebase 至现 main `1e662f9` 后重跑双侧对账**：本对账基于分叉点 `fb149d8`，
  main 已前进；rebase 后失败集与通过数须重新确认再合入。

## T104708 fixture fold 证据

`tests/fixtures/survival-t104708-events.jsonl`（10 行，真实 Kaggle 事件序列）离线 fold
（用例 `test_t104708_fixture_fold`）：

- `queue_s=540`、`register_s=600`、`t_register=+600`、`last_alive=+1800`。
- `death_cause="drained"`、`regime="planned"`（落在 `PLANNED_CAUSES` 内）、`death_interval=39300`。
- `successor_gap=62`（写在旧租约的 `successor_start`）、`busy_timeline=[[+600,+39900]]`。
- `starts_24h=2`（T104708 与 T104709 两次起租同在 24h 窗内）；`fold_all` 得
  `{T104708, T104709}`，T104709 为 `regime="active"`。

## 部署边界

本报告中的 Kaggle T104708 是**离线 fixture fold** 证据，非线上抓取。首个真实部署后产生的
全生命周期行（register_start→running→active→alive…→draining→death→successor_start）由
**合入车（merge 车）**在真实运行时写入，届时才具备端到端线上生存记录；本分支只交付
schema、写入器、折叠与接线，不含线上真实数据。

## 安全与范围

- Gate0：凭据 staging 到 `~/.config/git/credentials`（权限 600），显式远端 `git ls-remote` rc=0；
  分支头 `1b901cb`、main 头 `1e662f9` 与预期一致。
- 凭据内容未读取/打印/写入测试输出、报告或提交；密钥不入代码/报告/提交。
- 只推 `feat/snt1-survival-schema-20261204`；不合 main、不部署、不本地打包、不改调度/drain/预算语义。
- 独立工作目录 `/work/colab-lab-snt1`（未共用 `/work/colab-lab`）；基线用独立 worktree
  `/work/colab-lab-snt1-baseline`（detach `fb149d8`），互不干扰。
- 执行落点：本轮在 remote 后端（pi-remote）工作目录内完成定向复跑、全量双侧对账与报告撰写，
  推送至远端 origin 本分支。

## 提交与检查点

实现 + 15 定向测试在 `1b901cb`（自分叉点 `2e5fbbe` 起共 17 个 checkpoint commit）；本回合
仅新增报告终稿提交，按 ≤80 行/块逐块 commit+push 检查点。分支最终头见收尾消息回读。

SNT1-SCHEMA-DONE
