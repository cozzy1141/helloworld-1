# plug-admin-ui-20261206 — colab-lab admin UI 与状态发布「随接随显示」泛用适配

Status: DONE（仅推分支，未合 main）
Branch: `feat/plug-admin-ui-20261206`（基于 `origin/main@e9ddb03`）
Remote（显式 URL）: `https://github.com/stickland1101/colab-lab.git`

完成标记：PLUG-ADMIN-UI-DONE

## 报告实际落点（后端）

- 本报告写于 executor 工作区克隆 `/work/colab-lab-plug-admin-ui-20261206/reports/plug-admin-ui-20261206.md`，
  并随分支推送到上述 GitHub 远端分支（代码批远端头 `35e95d574ff82e3e643f99d499ac7ede9b481269`，
  骨架批 `fac4ebe42121e615ab45f9f898b8729a08230998`，均以 `git ls-remote` 逐批核对与本地 HEAD 一致；
  本报告提交推送后分支头再变，以最终 `ls-remote refs/heads/feat/plug-admin-ui-20261206` 为准）。
- 截图落点：同克隆 `reports/plug-admin-ui-assets-20261206/`（4 张 PNG，见下，随分支推送）。
- 非 git 的控制面工作区副本 `/work/colab-lab` 未被本 lane 修改。

## Gate0

1. 凭据：`mkdir -p ~/.config/git && cp … ~/.config/git/credentials && chmod 600` 已执行。
   字面路径 `/work/credstage/credentials` 在本环境不存在；按任务「任意可达」备选，
   实际来源为 `/work/credstage/.config/git/credentials`（与 `/work/credstage/.git-credentials` 同内容），
   落点 `/tmp/.config/git/credentials`（`HOME=/tmp`），mode 600。
2. `git ls-remote https://github.com/stickland1101/colab-lab.git HEAD` → rc=0，
   `e9ddb0344b171b4ec28da9832e532eac30a8bdcc HEAD`。
3. 克隆显式 URL 到 `/work/colab-lab-plug-admin-ui-20261206`，基于 `origin/main` 建分支
   `feat/plug-admin-ui-20261206`，先推骨架提交 `fac4ebe` 并 `ls-remote` 核对一致，再写代码；
   代码批 `35e95d5` 推送后同样以 `ls-remote` 核对一致。每批 push 均核对头。

## 审计：admin UI 与 pools API 的 provider 硬编码点（改前清单）

| # | 位置（改前） | 硬编码内容 | 本次处置 |
|---|---|---|---|
| 1 | `harness/admin_ui.html` `POOL_NAMES` | 池名映射三池字面量（kaggle/modelscope/survival 显示名写死） | 删除，列标题改为在场 provider 名 + kind |
| 2 | `admin_ui.html` `renderPools()` / `refreshPools()` | 三池循环 + 每池单拉 `/api/pools/<name>`；`survival` 事件表特判 | 改为单拉 `GET /api/pools` 聚合，按 kind 分 leased 区 / resident 区生成 |
| 3 | `admin_ui.html` `poolCardHtml()` | 预算条只认 `budget.used/limit`；REGISTER 行恒显示（nonce 语义）；动作按钮恒显示 | 预算条数据源泛化（见下）；resident 改就绪三件套；按钮按 `controls` 渲染 |
| 4 | `admin_ui.html` 哨兵徽标 | `c.sentinel` 布尔本身通用，但只出现在三池卡片模板内 | 徽标逻辑保留并泛化到任意 provider 卡片（标记表按 lease id 查） |
| 5 | `admin_ui.html` 导入区 | provider `<option>` 写死两池、placeholder 含池名举例 | option 由聚合接口 `importable_providers` 填充，placeholder 去池名 |
| 6 | `admin_ui.html` GPU/CPU 文案 | 「GPU · Colab」「不碰 Colab 账号」等平台字面量 | 改为「GPU 账号」泛化文案（品牌 `colab-lab`、`X-Colab-Lab` 请求头、`colab/account/` 凭据路径为产品名/协议头/目录名，非池发现字面量，保留） |
| 7 | `harness/admin_pools.py` `PROVIDERS` / `POOL_PROVIDERS` | 三池元组白名单；`snapshot_pool` 未知池直接抛错 | 元组保留为 legacy 兼容集；`snapshot_pool` 未知池改走 discovery 状态文档 |
| 8 | `admin_pools.py` `PoolPaths` / `_pool_state_file` / `_pool_budget_file` / `load_pool_accounts` | 每池一个 state/budget/accounts 文件字段与分支 | legacy 路径保留（兼容与文件池控制需要）；新增 `provider_status_dir` discovery 入口，不再为新 provider 加字段 |
| 9 | `admin_pools.py` `register_trio()` | 超时按 provider 名查表（5400/1800/5400） | leased 卡片保留该三件套；resident 卡片 `register=null` + `readiness` 三件套，不走此表 |
| 10 | `admin_pools.py` `build_card()` 预算条 | `budget.limit` 仅文件池（POOL_PROVIDERS）非零，其余池恒 0 | 卡片新增泛化 `balance`：有 balance 用之，无则 starts 日预算合成为 `balance{amount=剩余次数,currency=starts}` |
| 11 | `harness/admin_app.py` 路由 | 三条精确池路由 + `_pool_route` 白名单校验；POST 池名正则 `([a-z]+)` | 新增 `GET /api/pools` 聚合与通用 `GET /api/pools/<provider>`；POST 正则放宽为 `([a-z0-9_-]+)`（超集兼容）；精确三路由保留 |
| 12 | `admin_app.py` `pool_snapshot/pool_stop/pool_takeover/pool_sentinel` | `survival` 特判走 LeaseManager，其余走 `admin_pools` | 特判保留；新增 `colab`→`survival` 别名归一（colab 为 colab 控制器规范 provider 名） |
| 13 | `admin_pools.py` 导入校验/探针/落盘（`validate_import_entry`、`default_probe`、`_upsert_account` 等） | 按两池分别实现凭据探针与 token 路径 | **保留不动**：这是后端凭据导入能力（真探针端点与池相关），不是 UI 渲染；UI 侧仅把可选列表改为接口驱动。后续新 provider 的导入探针由其 provisioner 能力注册时再扩展 |
| 14 | `harness/sentinel.py` | 哨兵策略按 provider 名分支（slot/mode） | 本 lane 不动（非 admin UI/渲染面）；admin 侧哨兵徽标只读标记表，本身与 provider 名无关 |

## 冻结契约实现（与 bridge UI lane 同一口径，未单方改）

新模块 `harness/provider_status.py`（纯标准库）：

- 状态归一/发布：`normalize_backend` / `normalize_status_doc` 把任意后端行归一到冻结字段
  `{name,state,health_ok,load,mem_pct,sessions:{active,max},lease:{role,remaining_s,expires_at}|null,balance:{amount,currency,runway_h}|null,region,size,instance_id}`
  （可选扩展 `migration_gate`），文档为 `{provider,kind,updated_at,backends,events}`。
- `publish_status()`：原子写（同目录临时文件 + fsync + `os.replace`）、`updated_at` 心跳、
  事件随文档滚动保留（上限 100 条）；前后快照差分自动生成生命周期事件
  onboard（新后端）/register（进入 active 类状态）/drain（进入 draining）/
  offboard（终态或消失）/health（health_ok 翻转），发布方可用 `events` 参数追加
  migrate/error 等显式事件；事件同时经契约日志行发出（`on_events` 回调或 logger）。
- `ProviderStatusPublisher`：供 resident provisioner 使用的门面（显式 `record_event`
  排队，随下一次 `publish` 落盘），与 leased 控制器共用 `publish_status`。
- 发现/聚合：`discover_status_docs(dirs)` 扫描 `*.json`（非法文件静默跳过、靠前目录优先），
  `mark_stale()` 对 `updated_at` 距今 **>120s** 标 `stale` 并置 provider 与各后端 `degraded`
  （不改写原始 state），`aggregate_status_docs()` 合并事件流。
  状态目录解析：显式参数 > `COLAB_LAB_PROVIDER_STATUS_DIR` > 偏好目录下 `provider-status/` > `config.state_dir()/provider-status`。
- 日志契约：`make_log_record()` 产出 `{ts,level,provider,backend,kind,event,session_id?,msg}`，
  event 词表外直接抛错防漂移；`emit_log_record()` 经 `logging_setup` 发出。
  `logging_setup` 对 `session_id` 键名做窄豁免（标识非凭据，值仍过文本脱敏；裸 `session` 键仍脱敏）。
- legacy 兼容映射：`backend_from_card()` / `doc_from_legacy_snapshot()` 把旧卡转冻结契约
  （starts 日预算 → `balance{amount=剩余,currency=starts}`；survival_log 尾部 → events，词表外归 info）。

`GET /api/pools` 聚合响应（admin pools API）：

```json
{"generated_at": int,
 "providers": [{"provider","kind","updated_at","stale","degraded","age_s",
                "backends":[冻结契约后端], "events":[...],
                "leases":[UI 卡片], "legacy_key": ""}],
 "events": [合并事件流(最近50)],
 "legacy": {"kaggle": 旧快照, "modelscope": 旧快照, "survival": 旧快照},
 "importable_providers": ["kaggle","modelscope"]}
```

- `providers` 按 canonical 名去重（`survival`→`colab` 别名）：discovered 状态文档优先，
  无文档时 legacy 快照转换补位（仅有在场后端时入列，空池不制造列——「在场才生成」）。
- 旧三池字段保留兼容一版：`legacy` 原样三快照、精确三条池路由、卡片 legacy 字段
  （`budget/register/sentinel/…`）全保留。**退役计划**：全部 leased 控制器与 resident
  provisioner 持续发布 provider-status 文档满一个版本周期后，下一版删除 `legacy` 映射、
  三条精确池路由及 `admin_pools` legacy 转换器，仅保留聚合 + 通用路由。
- 单池端点泛化：`GET /api/pools/<任意provider>` 对 discovered 文档返回
  `{provider,kind,leases(卡),backends,events,stale,degraded,...}`；未知 provider 返回 404 `unknown_pool`。
- 卡片泛化字段：`kind/balance/health_ok/load/mem_pct/sessions/region/size/instance_id/
  migration_gate/degraded/controls/readiness` 与 legacy 字段并存；
  discovered provider 控制面默认只读（`controls` 全 false，UI 不渲染假按钮），
  legacy 文件池/survival 保持可停/可接班/可开关哨兵。

状态发布接线（best-effort，失败只记账不影响租约本身，沿用各控制器既有发布失败语义）：

- kaggle 控制器 `reconcile()` 在既有 `store.publish` 后调 `_publish_provider_status()`：
  后端行含 starts balance（`budget.remaining`）、会话数回调、health 由 probe 失败/degraded 派生；
  差分事件经契约日志行落 stderr。落点 `<state_dir>/provider-status/kaggle.json`。
- modelscope 控制器同构（deploy 剩余量以 `currency=starts` 口径呈现，站点进 `region`）。
- colab（executor_lease `LeaseManager._publish`）：在公开视图同锁内顺带发布
  `provider-status/colab.json`（provider 名 `colab`，在场后端取当拍公开行）；
  admin discovery 目录包含 survival 状态文件同级 `provider-status/`，两处约定均可发现。
- resident provisioner：本 lane 提供 `publish_status` / `ProviderStatusPublisher` 与目录约定；
  Lane2 的 Prized provisioner 接入时直接以 `kind="resident"` 发布即可随接随显示，
  admin/UI 侧零改动。本 lane 未调用任何真实 Prized API（仅 fixture 发布本地状态文档）。

## Discovery 渲染（admin_ui.html）

- 租约池区（leased）与常驻区（resident）分别按聚合接口在场 provider 生成列；
  空态通用文案：leased 区「暂无已接入的租约池 provider」、resident 区「暂无已接入的常驻 provider」，
  列内无后端为「暂无在场后端」。provider 被摘除（状态文档删除）后下一拍轮询即消失（fixture 已验）。
- 卡片：状态/哨兵/降级徽标、地区·规格·实例、会话占用、load/内存、租约角色与剩余、
  健康、失败原因；事件表逐 provider 渲染在列内（替代仅 survival 的事件表特判）。
- 预算条：`budget.limit>0`（starts 日预算）时按 used/limit 渲染条（warn≥70/bad≥90）；
  余额行泛化呈现 `balance.amount/currency/runway_h`（如「余额 42.5 USD · 可运行 36h」；
  Kaggle starts 剩余量作为 balance 的一种呈现保留）。冻结契约的纯金额 balance 无分母，
  故不虚构百分比，条仅在有分母时出现。
- REGISTER 三件套：leased 显示「推 X 前 · 截止 Y · 限 Z」；resident 显示等价三件套
  「健康200 ✓/✗/— · 真会话 ✓/— · 迁移门 ✓/—」（`readiness`：health_ok / sessions.active>0 / migration_gate），
  非 nonce 领取语义。
- UI 代码无 provider 名字面量：`grep -iwE 'kaggle|modelscope|survival|prized|acme' harness/admin_ui.html`
  零命中（单测 `UiGrepGateTest` 断言；fixture 名 acme 同样不在 UI 代码中）；
  导入下拉选项改为聚合接口 `importable_providers` 填充。
- 390px：卡片/标题/键值区加 `overflow-wrap:anywhere`，网格 `minmax(300px,1fr)` 不溢出（实测见下）。

## Fixture 验收（agent-browser，本地 fixture admin，未调用真实 Prized API）

在租约机上以临时目录起 admin（fixture 桩 LeaseManager，口令仅存于 `/tmp` 临时脚本，未入仓），
经 `provider_status.publish_status` 发布三份状态文档：prized（resident，先 starting 后 active 两拍，
含 register/health 事件）、kaggle（leased，starts balance=7）、acme（leased，新 provider 任意名）。
浏览器登录 → 「租约池」页：

- leased 区生成 acme、kaggle 两列；resident 区生成 prized 列；三列事件表均在列内渲染
  （prized 可见 onboard/register/health）。导入下拉被接口填充两项。
- 截图（`reports/plug-admin-ui-assets-20261206/`）：
  - `pools-desktop.png`：三 provider 在场全景（leased 双列 + resident 列 + 事件流）。
  - `pools-mobile-390.png`：390×844 视口截图；实测 `innerWidth=390, docScrollWidth=390, bodyScrollWidth=390`，无横向溢出。
  - `pools-after-acme-removal.png`：删除 `acme.json` 后一拍轮询（3s）即消失
    （页面文本实测 `hasAcme=false, hasPrized=true, hasKaggle=true`，无需刷新页面）。
  - `pools-empty.png`：三份文档全删后的通用空态（leased/resident 双空态文案同时实测在场）。
- console：`agent-browser console` 与 `errors` 均无输出（零报错）。
- network：全部应用 API（`/api/session`、`/api/login`、`/api/overview`、`/api/uploads`、`/api/pools` 轮询）均为 200；
  唯一非 200 为登录前浏览器自动请求的 `GET /favicon.ico` 401（既有行为，非应用 fetch，不产生 console 错误）。

## 测试

- 基线（改代码前，骨架提交上全量跑）：**25 failed / 1292 passed**（446s）。
  失败集为环境性既有失败（缺 `mcp_server_colab_exec` 模块等，如 `test_colab_auth` 7 例、
  `test_login_*`、`test_run_remote` 等），名单存于验收记录（`FAILED tests/...` 共 25 条）。
- 改后全量重跑：**25 failed / 1304 passed**（437s）；失败集与基线逐条 `diff` 一致，
  `comm -3 基线 失败集 改后失败集` 为空 → **对称差为零**。
- 新增 `tests/test_plug_admin_ui.py` 12 例全过：发布原子写与差分事件
  （onboard/register/drain/offboard/health）、显式事件排队落盘、discovery 与 stale>120s 边界、
  日志契约（词表抛错、`session_id` 出口不脱敏）、kaggle 控制器发布钩子落盘、
  聚合 HTTP（discovery 在场/摘除消失/通用端点 404/stale 降级/legacy 兼容映射/未鉴权 401）、
  UI grep 门禁、node 抽取 `poolCardHtml` 行为（resident 三件套 + leased REGISTER/哨兵按钮）。
- 既有 `test_admin_app.RoutesTableTest` 两例因路由表变化同步期望（56→58 条，
  新增聚合与通用池路由；POST 池名正则示例更新为 `([a-z0-9_-]+)`）——此为路由变更的
  必要测试同步，改后全量失败集与基线对称差仍为零。
- 定向复跑：`test_admin_leased_pools` 22 例、`test_executor_lease` 84 例、
  `test_kaggle_lease`+`test_modelscope_lease`+`test_logging_setup` 等均全过；
  内联 JS 经 `node --check` 语法校验通过。

## 约束遵守

只推分支 `feat/plug-admin-ui-20261206`，未合 main（无 PR 操作）；未调用真实 Prized API
（prized 仅为本地 fixture 状态文档）；未写任何密钥（fixture 口令与临时目录均在 `/tmp`，未入仓；
状态文档不含 token/nonce）。

CHECKSUM（远端头，逐批 ls-remote 核对）：main 基线 `e9ddb03` → 骨架 `fac4ebe42121e615ab45f9f898b8729a08230998`
→ 代码批 `35e95d574ff82e3e643f99d499ac7ede9b481269` → 本报告批推送后分支头以
`git ls-remote https://github.com/stickland1101/colab-lab.git refs/heads/feat/plug-admin-ui-20261206` 为准。

PLUG-ADMIN-UI-DONE
