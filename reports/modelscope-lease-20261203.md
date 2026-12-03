# P1-S4B：魔搭租约控制器 `harness/modelscope_lease.py`

- 日期：2026-12-03
- 分支：`modelscope-lease-20261203`（基于 `origin/main` = `936b212` 之上的 S4A 检查点 `64a2435`；
  **只推分支，不合 main、不部署**）
- 范围：控制器代码 + 站点/账号配置 + mock 测试 + 本报告。**不真调魔搭 API、不读任何 staging token 值**。
- 对齐基线：bridge `main` @ `514724f`（leased-runtime 泛化：`kind=colab|kaggle|modelscope`、
  relay 组 B `:18882`、`floor.include_leased_pools` 缺省 `false`；**未部署**）。

## 0. 结论

- 新增 `harness/modelscope_lease.py`：把「魔搭 docker 创空间」建模成与 colab/kaggle 同形态的
  租约实体（create → deploy → status 轮询 → 12h 上限/11h 排空 → 死亡接班），并发布与
  `colab-lease.json` **同 schema** 的 `modelscope-lease.json`（`kind=modelscope`）。
- 双站（`cn` = modelscope.cn / `ai` = modelscope.ai）差异全部走配置（`modelscope-accounts.json`
  的 `sites` 段）：base URL、studio git 端点、应用域名（`ms.show` / `ms.fun`）、免费档硬件
  （`platform/2v-cpu-8g-mem` / `platform/2v-cpu-16g-mem`）、token staging **路径**（只写路径，不读值进代码/日志）。
- `Sleeping` 是**销毁态**（FC 域名已删），唯一唤醒手段是 `POST /studios/{o}/{r}/deploy` 重建；
  控制器把 `Sleeping` 当「实例死亡 + 重建」处理，而不是「重连」。
- nonce 只经 studio **secrets** 通道注入（默认 `BRIDGE_CLAIM_NONCE`），明文不写空间文件、
  不进 git、不进日志、不进租约文件；relay token 完全不经过控制器（bootstrap 凭 nonce 向
  claim 端点领取，只进 `bridge serve` 子进程环境）。
- 测试：新增 `tests/test_modelscope_lease.py`，全 mock（不触网、不读任何 staging token）。
  34 项全绿；全量 pytest 失败集与基线逐条一致（25F，见 §5 的口径说明）。

## 1. 设计

### 1.1 模块结构

```
SiteConfig              站点差异（api_base / studio_git / 应用域名 / 免费档硬件 / token 路径 / app_port）
MsAccount               账号配置（slug/site/owner/token_file/enabled/每日 deploy 预算/并发槽）
MsLeaseConfig           控制器配置（会话上限、排空点、REGISTER 超时、claim、状态/租约路径）
StudioApi               平台适配层协议（create/deploy/stop/status/put_secret/put_variable/logs）
HttpStudioApi           stdlib urllib 实现；token 只在内存，异常/日志先脱敏
FakeStudioApi           测试用内存实现（调用序可断言）
NonceChannel            nonce → 空间 的注入通道（secrets 默认 / variables 兼容）
SpaceBuilder            生成空间文件（Dockerfile + app.py），**无任何秘密**
ClaimIssuer             控制面 nonce 签发（复用 harness.claim 的 issue 语义）
LeaseStore              租约记录持久化 + 原子发布 colab 同格式租约文件
DeployBudget            按账号/UTC 日的 deploy 预算（跨重启持久）
ModelscopeLeaseController  生命周期编排（reconcile 一次 = 一个 tick）
```

依赖注入：`StudioApi`、`ClaimIssuer`、`now`、`space builder` 全部可替换，测试完全离线。

### 1.2 平台状态机（8 值，P0 实证枚举）

`Running / Stopped / Initialized / Sleeping / Building / Deploying / DeployFailed / BuildFailed`

| 平台 status | 控制器判定 | 动作 |
| --- | --- | --- |
| `Running` | 可用 | `starting → active`；续租（刷新 `updated`） |
| `Building` / `Deploying` / `Initialized` | 启动中 | 保持 `starting`，等 REGISTER 超时 |
| `Sleeping` | **销毁**（FC 域名已删） | `POST /deploy` 重建 → 回 `starting`，`wake_attempts += 1` |
| `Stopped` | 已停 | 判死 → stop → 重新 deploy → 新租约（接班） |
| `DeployFailed` / `BuildFailed` | 失败 | 同上（接班，`lost_reason=platform_deployfailed` / `platform_buildfailed`） |
| 未知/解析空 | 不确定 | 只累计 `probe_failures`，连续 ≥2 标 `degraded`，≥5 判死 |

`Sleeping` 唤醒次数上限 `max_wake_attempts`（默认 3）：超过即认为该槽位是「僵尸槽位」，
停掉 → 让出账号 → 接班。

### 1.3 租约生命周期

1. **启动**：选账号（enabled、预算未耗尽、槽位空闲）→ 签发 nonce → 生成空间文件 →
   `POST /studios`（空间不存在时，`AlreadyExists` 视为幂等成功）→ 推代码（`git push`，
   `GIT_ASKPASS` 传 token）→ nonce 写 secrets → `POST /deploy` → 记租约 `starting`。
2. **轮询**：`GET /studios/{o}/{r}` 的 `status`（**只信 API status**；`ms.show`/`ms.fun` 页面
   在休眠态可由边缘缓存返回 200，是假活）。状态按 §1.2 分派。
3. **12h / 11h**：`expires_at = started + 12h`；`started + 11h` 进 `draining`（停新会话），
   等会话归零或宽限期到后 `POST /stop`；12h 硬上限无条件停。
4. **死亡接班**：判死 → `POST /stop`（幂等，失败只记 `last_error`）→ 同一空间
   `POST /deploy` 重建 → 写**新一代**租约（`generation+1`、`predecessor` 指向前一代）。
   魔搭 OpenAPI **没有删空间路由**，所以槽位（空间名）长期复用，`stop → deploy` 即重建。

### 1.4 租约文件（与 `colab-lease.json` 同 schema）

字段逐条对齐 `harness/executor_lease.py::_publish` 的行（`backend/account/id/status/
accelerator/degraded/role/draining/draining_since/expires_at/started/updated/role/
probe_failures/last_probe_at/last_error/lost_reason/endpoint`），额外显式写：
`kind="modelscope"`、`site`（`cn`/`ai`）、`generation`、`space`。

顶层 `{"version":1,"updated":<int>,"leases":[...]}`；0600 + 原子替换；**不含任何 token / nonce**。
`expires_at` / `started` / `updated` 一律 `int`（bridge 按 int64 解析）。

### 1.5 secrets 注入（硬约束）

- nonce 明文只出现在两处：控制器进程内变量、`PUT /studios/{o}/{r}/secrets` 的请求体。
- **不出现**在：空间文件（`Dockerfile` / `app.py`）、git 提交、`GET secrets` 回读（平台只回 key）、
  日志、状态文件、租约文件、`str(lease)`、`snapshot()` 输出。
- 非秘密配置（`BRIDGE_CLAIM_URL`、`BRIDGE_CLAIM_BACKEND`）走 `variables`（明文通道即可）。
- 兼容模式 `nonce_channel=variables`（平台不支持 secrets 时）：值走 `variables`，仍不落文件。
- 单次 nonce：控制器每个租约代签发一枚（`harness.claim` 的 `issue`），TTL 默认 600s。

### 1.6 relay token

控制器**从不接触** relay token：空间 `app.py` 启动时凭 nonce `POST /v1/executor/claim` 领取，
`env.pop("BRIDGE_CLAIM_NONCE")` 后只把 `BRIDGE_TOKEN` 放进 `bridge serve` 子进程环境；
token 不写文件、不进 argv、不进日志。控制器只写 3 个非长期凭据
（`BRIDGE_CLAIM_URL` / `BRIDGE_CLAIM_BACKEND` / secret 名）。

### 1.7 与现有体系的接口

- 遵循 `harness/` 既有风格：单文件脚本、`sys.path` 自举、裸 import（`config`/`claim`）、
  `python3 harness/modelscope_lease.py <cmd>` 直跑；`python3 -m harness modelscope-lease` 注册。
- 不接管 `RotationController`：colab 热轮转仍是唯一 rotation 路径；本控制器只发布租约文件，
  由 bridge 多源视图（`BRIDGE_MODELSCOPE_LEASE` / `~/.config/bridge/modelscope-lease.json`）消费。

## 2. 交付物

```
harness/modelscope_lease.py        控制器（新增）
harness/modelscope-accounts.json   站点 + 账号配置（新增；只含 token 路径，不含值）
tests/test_modelscope_lease.py     mock 测试（新增）
harness/__main__.py                注册 `modelscope-lease` 子命令（改 1 行）
reports/modelscope-lease-20261203.md 本报告
```

## 3. 测试计划（全离线 mock）

- 双站配置：`cn`/`ai` 的 api_base、git 端点、应用域名、硬件、token 路径互不相同；
  URL 拼装各自正确；账号加载**从不打开** token 文件。
- Sleeping 重建：`Running → Sleeping` → `deploy` 被调用一次、租约回 `starting`、`wake_attempts` 递增；
  唤醒超限 → 判死 + 接班。
- secrets 注入断言：nonce 只出现在 secrets 调用值里；空间文件内容/git 目录/租约文件/日志/
  `str(rec)`/`snapshot()` 全文搜不到明文。
- 租约文件格式：字段集合与 colab 行一致 + `kind/modelscope` + int 时间戳 + 0600 + 原子写。
- 接班流程：判死 → `stop` → `deploy` → 新一代租约（`generation+1`、`predecessor`）+ 预算记账。
- 预算：耗尽后不再接班（保持现有租约）。
- 状态机：8 个平台状态全部映射到预期内部判定。
- 排空/上限：11h 进 draining、12h 硬停。
- 跨账号接班：首选账号额度用尽 → 接班落到另一站点账号（`cn` → `ai`），后端名/域名随之切换。

实现落在 `tests/test_modelscope_lease.py`，共 **34 项**，分布：

## 4. 真实只读冒烟

不做（任务书要求不真调魔搭 API）。报告只登记「token 路径存在性」这一条离线检查，
值不读、不打印。

## 5. 测试数字

### 5.1 本模块

```
$ python3 -m pytest -q tests/test_modelscope_lease.py
34 passed in 5.06s
```

| 用例组 | 数量 | 覆盖 |
| --- | --- | --- |
| `DualSiteConfigTest` | 5 | 双站差异、账号→站点映射、URL 拼装、加载不读 token、未知站点丢弃 |
| `HttpStudioApiTest` | 4 | `cn`/`ai` 端点与硬件、Bearer 头、401 报文不含 token、响应信封解析 |
| `StatusNormalizeTest` | 1 | 8 个平台状态 + 大小写 + 未知值 |
| `StartAndLeaseFileTest` | 5 | 起租调用序、`Running→active`/12h 上限、租约行字段+0600、`ai` 站行、注册超时接班 |
| `StatusProbeTest` | 1 | 探活失败 → degraded → 判死（`status_probe_failed`） |
| `SecretsInjectionTest` | 4 | nonce 仅进 secrets、明文不在空间文件/状态/租约/快照/repr、variables 模式、生成 app.py 自检 |
| `SleepingWakeTest` | 3 | Sleeping→`deploy` 重建+换新 nonce、唤醒超限判死、`deploy` 失败判死 |
| `TakeoverTest` | 5 | `deployfailed`→`stop`+接班、11h 排空、12h 硬停、预算耗尽不接班、重建前额度拦截 |
| `CrossAccountFailoverTest` | 2 | 额度耗尽跨站接班、全账号禁用时不动作 |
| `CliAndSnapshotTest` | 4 | 快照无密钥、`status` 离线读、`stop` 不接班、未知站点账号被拒 |
| **合计** | **34** | |

### 5.2 全量回归（对比基线）

同一台机器、同一环境、纯离线：

| 运行 | 结果 |
| --- | --- |
| 基线（`64a2435`，未含本分支改动） | `27 failed, 917 passed in 407s` |
| 本分支 | `25 failed, 983 passed in 476s` |

失败集逐条比对（`comm` 双向差集）：

- 本分支新增失败：**0**
- 基线失败、本分支未失败：2 项 —— `test_account_prep.py::AccountPrepDryRunTest::test_proxy_coverage_gap_reported`、
  `test_cpu_runner.py::CpuRunnerTest::test_abort_event_terminates_quickly`。两项均为**基线自身抖动**
  （环境/超时敏感），单独重跑 5 次 **0 失败**，且与魔搭控制器无调用关系。
- 剩余 **25 F 全部是环境缺依赖类**（`ModuleNotFoundError: mcp_server_colab_exec` 等），
  分布在 `test_colab_auth`/`test_login_*`/`test_run_remote`/`test_remote_runner`/
  `test_admin_app`/`test_config`/`test_env_report`，与本分支改动无关。

即：**失败集与基线一致（0 新增）**；任务书写的「25F」与本机基线 27F 的差异已定位为上述两项抖动。

### 5.3 纪律核验

- 全测试用 `FakeStudioApi` 注入 transport，**零真实网络请求**，`load_token` 被 mock 成抛错也照常通过。
- 断言用的 token/nonce 明文是测试自造的哨兵串（`TOKEN_SENTINEL` / `NONCE_SENTINEL`），
  不是任何真实凭据；断言方向是「明文不出现在落盘/日志/快照面」。
- 测试未打开、未读取 `~/.config/modelscope/token-staging*`。

## 6. S5 接线清单

1. **policy**：`~/.config/bridge/executors/modelscope-<site>-<slug>.json`
   `{"kind":"modelscope","lease_file":"~/.config/bridge/modelscope-lease.json",
     "listen":{"relay":18882,"backend":<组 B 端口>},"token_file":"<组 B 共用 token 文件>"}`
2. **lease 文件**：控制器发布 `~/.config/bridge/modelscope-lease.json`（§1.4 schema）。
3. **claim 隧道**：控制面放 `harness/executor-modelscope.json`（`{"tunnel": ...}`）后
   claim 自动返回魔搭隧道；否则回退默认 relay。
4. **secrets**：空间侧 `secrets` 由控制器写入（无需手工预置）；`GET secrets` 只回 key。
5. **sched**：`floor.include_leased_pools` 保持 `false`，直到 S5 启用门翻牌。

## 7. 已知边界

- 魔搭 OpenAPI **无删空间路由**：槽位长期存在，回收只能复用（本控制器的做法）或走 Web 控制台。
- 无 exec/attach：容器内排障只靠 `logs/{build,run}`。
- 休眠阈值未定（P0 案例 B 证伪「24h 无访问」）；控制器把 Sleeping 当常态事件处理。
- WAF 按 UA 过滤：控制器的页面侧 ping 一律带浏览器 UA，但**判活只信 API status**。
- 冷启动分钟级（P0 观测 13min 含排队）→ 魔搭定位「溢出/补位」，不作 floor。