# ROOTFIX-ACCTPREP：新账号暂存 + 休整/入轮转 apply（提前量，未执行）

日期：2026-12-02 · 分支 `rootfix-acctprep-20261202` · 基线 main `7d53831` ·
里程碑提交 `a6dc668`

## TL;DR

- **本刀没有真实执行任何休整/入轮转**：脚本默认 `--dry-run`，真执行必须
  `--apply --yes`；所有 apply/rollback 验证都在 `/tmp` 的合成 vault 上完成。
- **暂存链路**：`--stage-start/--stage-finish` 只写 vault 的
  `colab/account/<slug>`，不写 `state.json`/`rotation.json`/映射 —— 轮转
  看不到新号，L5R4 验收基线不受影响。
- **预留 slug**：`cozzy1181` / `cozzy1182` / `cozzy1183`（现有编号到 1180）。
- **apply 口径**：休整 = `enabled=false`（停用同义，存量租约自然排空，不删
  凭据）；新号 `enabled=true` 后由 `resolve_account_configs` 自动拿
  `colab-<字母>` + 端口，**ROOTFIX-PORTFIX 的宿主试绑避让对新号同样生效**。
- 合成验证：12 个账号（9 存量 + 3 新）全表端口/backend 唯一；19012 被占时
  新号拿 19013/19014/19015。
- 测试：全套 **892 passed / 25 failed**，失败集与基线（875 passed / 25
  failed）**逐条一致**；新增 17 项 ACCTPREP 用例全过。

## 1. 环境

| 项 | 状态 |
| --- | --- |
| 仓库 `/work/colab-lab` | 初始只有 `.pi/`，**不是 git 仓库**；重新 clone 后搬入，main=`7d53831` |
| 凭据 | `credential.helper=store --file /work/gitcred-stage/.git-credentials`；**未打印任何凭据值** |
| 分支 | `rootfix-acctprep-20261202`（从 `7d53831` 切出） |
| Python | 3.13.18（仓库要求 ≥3.11）；pytest 8.4.2（dev pin 9.2.0） |
| 缺失依赖 | `mcp_server_colab_exec`、`google_auth_oauthlib` 未装 → 基线 25 项失败全是此因（见 §6） |
| 生产 vault | 本工作区**不存在** `~/.config/colab-lab/vault.json`（HOME=/tmp，全盘也未找到）→ 条目名核验只能靠脚本在生产控制面执行 `--list-stage` |

## 2. Task 1：接入流程核实

### 2.1 代码结论（逐条）

| 问题 | 结论 | 依据 |
| --- | --- | --- |
| vault 条目命名 | `colab/account/<slug>`，AAD 绑定条目名，逐条 AES-256-GCM | `harness/colab_auth.py`（`ACCOUNT_PREFIX`/`account_entry`/`store_account_token`）、`harness/cred.py` |
| 导入方式 | `python3 harness/cred.py put colab/account/<slug> --from-file authorized_user.json`；条目名可用 `cred.py list` 核对（不打印值） | `harness/cred.py` CLI |
| admin UI OAuth | `POST /api/oauth/start` 生成 PKCE，`redirect_uri` 固定 `http://localhost:8765/`；`POST /api/oauth/finish` 用回跳 URL 换 token，**同时**写 vault 和 `state.json`（`Account.enabled` 默认 True） | `harness/admin_app.py::oauth_start/oauth_finish` |
| 回跳页 | 浏览器显示“无法访问”是预期（页面不必加载），只需复制地址栏整条 URL 粘回 | `harness/admin_ui.html`「添加账号」说明 |
| 自动映射发现新号 | 控制器每个 tick 把 `state.json` 里 **enabled** 的账号交给 `resolve_account_configs`：手写映射优先，其余自动分配 `colab-<字母>`+端口，落盘 `~/.local/state/colab-lab/account-backends.json`（不改 `rotation.json`） | `harness/rotation_controller.py::_resolve_accounts`、`resolve_account_configs` |
| 后端/端口分配 | 字母表 a…z/aa…；端口从 19002 起，跳过已用/预留/宿主试绑失败（`probe_port_bindable`，无 SO_REUSEADDR）；映射永不回收 | `_next_free_backend`/`_next_free_port`/`reconcile_mapping_ports` |
| PORTFIX 是否覆盖新号 | **是**。新号与既有号走同一个 `resolve_account_configs(..., port_probe=probe_port_bindable)`；手动映射只告警不改派，自动映射会被对账改派 | 同上 + `reports/rootfix-portfix-20261202.md` |
| 休整语义 | `enabled=false` 即 `scheduler.eligibility`/`rotation._eligibility` 的「已停用」：不再被选中、不参与自动映射；**存量租约继续排空**；vault 凭据保留 | `harness/scheduler.py`、`harness/rotation.py`、`resolve_account_configs` 只接收 enabled |
| relay 策略 | `<policy-dir>/<backend>.json` 的 `listen.backend` 由 `relay_policy.reconcile` 对齐映射并补齐缺失后端，热加载 2s，不重启 | `harness/relay_policy.py` |
| 代理入口 | `colab-proxy-keepalive.sh` 的 `--upstream` **不会自动增加**：新 backend 不补 upstream，流量永远到不了 | `harness/colab-proxy-keepalive.sh` |

### 2.2 浏览器侧操作清单 A：暂存口径（L5R4 结论前**唯一**允许）

> 只在控制面执行；Google 注册由主代理在浏览器完成，本刀未注册任何账号。

1. **浏览器隔离**：新开独立 profile / 无痕窗口，确认**没有**登录任何现有
   `cozzy*` 账号（避免 OAuth 静默选错号）。
2. **注册 Google 账号**：`https://accounts.google.com/signup`，记下邮箱
   （只写进本次执行记录，不回填仓库/报告）。按提示完成手机号验证。
3. **无需先开通 Colab**；授权 scope 来自 `mcp_server_colab_exec` 的
   `SCOPES`（cloud-platform / drive 等），首次授权页会列出。
4. **控制面生成链接**（每个号一次，串行）：
   ```bash
   python3 harness/account_prep.py --stage-start --slug cozzy1181
   ```
   输出一条 `accounts.google.com` 授权 URL 和 slug；PKCE 状态落
   `~/.local/state/colab-lab/acctprep-oauth-stage.json`（0600）。
5. **在浏览器（新账号）打开该 URL**：确认右上角是**新邮箱**；若提示
   「Google 尚未验证此应用」→「高级」→「继续前往（不安全）」；勾选全部
   权限 → 继续。
6. **回跳**：浏览器跳到 `http://localhost:8765/?state=...&code=...` 并显示
   无法连接 —— **预期**（admin UI 同端口，回调页不需要加载）。复制地址栏
   **整条 URL**。
7. **控制面完成**（code 有效期约 10 分钟，超时重新第 4 步）：
   ```bash
   python3 harness/account_prep.py --stage-finish --slug cozzy1181 \
       --redirect-url 'http://localhost:8765/?state=...&code=...'
   ```
   期望输出：`vault 已写入 colab/account/cozzy1181`、`拿到 refresh_token: 是`、
   `state.json / rotation.json / account-backends.json 均未改动`。
8. **三个号重复 4–7**（`cozzy1181/1182/1183`）。
9. **核对**：
   ```bash
   python3 harness/account_prep.py --list-stage
   ```
   三行都应为 `vault 凭据=是 / enabled=否 / backend=-`。

### 2.3 浏览器侧操作清单 B：admin UI 口径（**仅** L5R4 FAIL 后/决定立即入轮转）

1. 控制面启 admin UI：`python3 harness/admin_app.py --port 8765` → 打开
   `http://127.0.0.1:8765`（注意 8765 同时是 OAuth 回调端口）。
2. 「账号」tab →「添加账号」：填 `slug`（如 `cozzy1181`）、`email` →
   点「发起授权」→ 点「打开授权页」。
3. 浏览器按 A5–A6 操作（同样必须确认是新账号）。
4. 把整条回跳 URL 粘到「回调 URL」→ 点「完成」（`POST /api/oauth/finish`）。
5. **注意**：此路线会立刻写 `state.json` 且 `enabled=true`，新号下一个 tick
   就可能被轮转选中 → **验收基线期间不要用**。
6. 若已经误用并在 `state.json` 里启用了预留号，`--apply` 会按「冲突」拒绝；
   确认是自己加的之后显式接管（rollback 会停用它）：
   ```bash
   python3 harness/account_prep.py --apply --yes --adopt cozzy1181
   ```

## 3. Task 2：预留 slug 与占用核验

| slug | 编号依据 | 仓库内出现 | vault 条目名 |
| --- | --- | --- | --- |
| `cozzy1181` | 现有最大 `cozzy1180` +1 | 无 | 生产 vault 不在本工作区，未能核对；`--list-stage` 一键核验 |
| `cozzy1182` | +2 | 无 | 同上 |
| `cozzy1183` | +3 | 无 | 同上 |

核验手段：

- `grep -r "cozzy1181\|cozzy1182\|cozzy1183"` 全仓库（docs/reports/results/
  harness/tests）→ 0 命中；
- 本机全盘无 `vault.json`，无法离线列举生产条目名；
- 脚本层面兜底：`--stage-start`/`--stage-finish` 遇到已存在的
  `colab/account/<slug>` **拒绝覆盖**；`--apply` 遇到 `state.json` 里已启用
  且非本工具写入的同名账号会按冲突阻断（除非显式 `--adopt`）。

## 4. Task 3：apply 脚本

路径：`harness/account_prep.py`（入口与 `harness/*.py` 一致，裸 import）。

```bash
python3 harness/account_prep.py --dry-run              # 默认：只读对照
python3 harness/account_prep.py --dry-run --json       # 机读（含采样契约）
python3 harness/account_prep.py --list-stage
python3 harness/account_prep.py --apply --yes          # L5R4 FAIL 后才跑
python3 harness/account_prep.py --rollback --yes
python3 harness/account_prep.py --sample-serviceable --duration 600 --interval 15
# 测试/演练可整体换路径：
--config-dir --state-dir --vault --key-file --rotation-config --account-map \
--rotation-state --policy-dir --keepalive --journal
```

执行内容：

1. **休整** `cozzy1141/1147/1148`：只把 `state.json` 的 `enabled` 置 false
   （冷却/失败计数原样保留），不删 vault 凭据、不改映射、不动存量租约。
2. **入轮转**：对 vault 里已有 `colab/account/<slug>` 的预留号
   `enabled=true`（不存在则新建），随后 `resolve_account_configs` 分配
   backend/端口（复用 PORTFIX 试绑避让），写 `account-backends.json`，
   再 `relay_policy.reconcile` 落 `<backend>.json`。
3. **对照输出**：账号→backend/端口/来源/enabled 前后/starts 预算前后；
   L2FIX4 动态预算投影（N、floor、寿命来源、每号 starts、合计/24h）；
   映射与 relay 变更数；端口避让说明；代理 upstream 缺口；
   serviceable 采样口径与命令。

安全性质：

- **默认只读**：无 `--apply/--rollback` 时不会创建/修改任何文件（测试逐字节
  比对 state/mapping/vault/policy 目录）；
- **幂等**：已是目标状态输出「无需变更」，不改 mtime；rollback 二次执行也
  是「无需变更」；回滚后再 apply 复用原 backend/端口；
- **可回滚**：apply 前把每个受影响账号的 `enabled/cooldown_until/
  consecutive_failures/last_error` 快照写 `acctprep-journal.json`；
  `--rollback` 精确恢复（新号停用、凭据与映射保留）；
- **显式确认**：缺 `--yes` 直接拒绝（rc=2）；
- **冲突保护**：预留号被别人启用、暂存数 <2、端口/backend 重复都会阻断；
- **不打印凭据**：vault 只读条目名，stage 输出只报 `refresh_token: 是/否`。

### 4.1 dry-run 输出（合成数据，非生产）

```text
$ python3 harness/account_prep.py --dry-run --config-dir /tmp/verify4/config --state-dir /tmp/verify4/state --policy-dir /tmp/verify4/policy
== ROOTFIX-ACCTPREP 计划（dry-run）==
配置目录   : /tmp/verify4/config
状态目录   : /tmp/verify4/state
state.json : /tmp/verify4/config/state.json
vault      : /tmp/verify4/config/vault.json（只读条目名）
映射文件   : /tmp/verify4/state/account-backends.json
relay 策略 : /tmp/verify4/policy

-- 账号 → backend/端口/预算（执行前 → 执行后）--
slug       动作          backend  端口   来源    启用前  启用后  24h  7d    starts前  starts后
---------  ------------  -------  -----  ------  ------  ------  ---  ----  --------  --------
cozzy1141  休整（停用）  colab-b  19003  manual  是      否      24h  168h  14        14
cozzy1146  不变          colab-e  19007  auto    是      是      24h  168h  14        14
cozzy1147  休整（停用）  colab-c  19004  manual  是      否      24h  168h  14        14
cozzy1148  休整（停用）  colab-f  19008  auto    是      否      24h  168h  14        14
cozzy1149  不变          colab-d  19005  manual  是      是      24h  168h  14        14
cozzy1163  不变          colab-g  19009  auto    是      是      24h  168h  14        14
cozzy1178  不变          colab-h  19010  auto    是      是      24h  168h  14        14
cozzy1180  不变          colab-i  19011  auto    是      是      24h  168h  14        14
cozzy1181  入轮转        colab-j  19012  auto    否      是      24h  168h  14        14
cozzy1182  入轮转        colab-k  19013  auto    否      是      24h  168h  14        14
cozzy1183  入轮转        colab-l  19014  auto    否      是      24h  168h  14        14
primary    不变          colab-a  19006  manual  是      是      24h  168h  14        14
（* = rotation.json 手写的 max_starts_24h，手动优先）

-- starts 预算投影（L2FIX4 动态口径）--
执行前: N=9 floor=5 mean_lifetime=5215.6s(source=events) 每账号 starts=14 合计/24h=126
执行后: N=9 floor=5 mean_lifetime=5215.6s(source=events) 每账号 starts=14 合计/24h=126

-- 计划动作 --
休整（enabled=false，存量租约自然排空，不删凭据）: cozzy1141, cozzy1147, cozzy1148
入轮转（凭据已暂存）: cozzy1181, cozzy1182, cozzy1183

-- 映射/relay 策略 --
account-backends.json 变化: 是
relay 策略预演: 将写 9 个 / 新建 6 个 / 顺移 0 个 / 不变 3 个

-- PORTFIX 端口避让 --
新候选端口在宿主 127.0.0.1 上只 bind 不 listen 试绑；被占/预留/已用即跳下一个。既有映射端口视为本服务所有（真实冲突交给控制器的 relay-status 对账）。
预留端口: 19020

-- 代理 --upstream 覆盖 --
缺口: 读不到代理 keepalive（/tmp/verify4/keepalive.sh），无法核对 --upstream 覆盖
处理：给 colab-proxy-keepalive.sh 补 --upstream，然后重启代理进程（只影响新连接）。

-- serviceable 采样方法 --
1) 主口径：每 15s 读 ~/.local/state/colab-lab/rotation.json 的
   capacity.serviceable / capacity.min_serving / capacity.unreachable；
   占比 = serviceable>=3 的 tick 数 ÷ 总 tick 数（L5R4 项 1 要求 >=99%）。
2) 交叉验证：curl -fsS http://127.0.0.1:<端口>/v1/health；拨不通的 backend
   已被控制器从 serviceable 排除（unreachable），不要按 status 硬数。
3) 本工具可直接采样：
   python3 harness/account_prep.py --sample-serviceable --duration 600 --interval 15

结论: 可执行（需 --apply --yes）；当前仅解析，未写任何文件
```

说明：该 fixture 的 `cozzy1163` 在合成里是 19009（真实生产按 PORTFIX 报告已
人工改到 19012），所以这里新号从 19012 起；换成“19012 被占”的验证见 §5.2。

## 5. Task 4：暂存 + 自动映射合成验证

全部在 `/tmp/verify4` 的临时 vault/state/policy 上完成，**未触碰生产**。

### 5.1 `cred.py put` 链路（合成 authorized_user.json）

```text
$ python3 harness/cred.py ... put colab/account/cozzy1181 --from-file authorized_user.synthetic.json
已写入 colab/account/cozzy1181
colab/account/cozzy1180  2026-12-02T10:21:47Z  {}
colab/account/cozzy1181  2026-12-02T10:21:47Z  {"source": "acctprep-stage"}
colab/account/cozzy1182  2026-12-02T10:21:47Z  {"source": "acctprep-stage"}
colab/account/cozzy1183  2026-12-02T10:21:47Z  {"source": "acctprep-stage"}
```

（`list` 只显示条目名/时间/非敏感 meta；上面是合成占位 JSON，不是真凭据。）

### 5.2 自动映射发现 + 端口避让断言

| 场景 | cozzy1181 | cozzy1182 | cozzy1183 | 全表唯一性 |
| --- | --- | --- | --- | --- |
| 19012 空闲 | `colab-j` / 19012 | `colab-k` / 19013 | `colab-l` / 19014 | 12 账号端口/backend 均唯一 ✓ |
| 19012 被占（模拟 Xray 入站） | `colab-j` / **19013** | `colab-k` / **19014** | `colab-l` / **19015** | 同上 ✓ |

```text
[19012 被占（模拟 Xray 入站）] accounts=12 全表端口唯一=True backend唯一=True
PORTFIX 避让断言: 新号拿 19013/19014/19015，未触碰已占 19012 ✓
```

`--list-stage` 核验（合成 3 个已暂存）：`vault 凭据=是 / enabled=否 /
backend=- / 端口=-`，即“凭据就位但轮转看不到”。

## 6. Task 5：测试

```bash
python3 -m pytest -q -p no:cacheprovider
# 基线：同一棵树、排除本刀新增用例
python3 -m pytest -q -p no:cacheprovider --ignore=tests/test_account_prep.py
```

| 运行 | passed | failed | 用时 |
| --- | --- | --- | --- |
| 基线（`7d53831` + 本刀未跟踪文件不入 collection） | 875 | 25 | 307.5s |
| 本刀 | **892** | **25** | 198.4s |

- 失败集**逐条一致**（`diff` 为空），全部是环境既有问题：
  `ModuleNotFoundError`（`mcp_server_colab_exec` / `google_auth_oauthlib`）
  连带 `test_colab_auth/test_login_*/test_run_remote/test_remote_runner`，
  以及 `test_env_report` 宿主键、`test_config` 干净环境默认值等；
- 新增 `tests/test_account_prep.py` **17 项全过**（dry-run 只读性、JSON 契约、
  预留端口/试绑避让、预算投影、代理缺口、冲突阻断、暂存数不足阻断、
  apply、幂等、rollback 精确恢复、reapply 复用映射、adopt、list-stage、
  stage 只写 vault、state 一次性、serviceable 采样）；
- `ruff check` 与 `black --check` 对两个新文件均通过。

## 7. 主代理执行时序（**L5R4 结论落盘并确认 FAIL 后**）

1. 在控制面（有生产 `~/.config/colab-lab` 的 HOME）跑：
   `python3 harness/account_prep.py --dry-run`，核对 9 个存量账号的
   backend/端口/预算与 relay 计划；有冲突/阻断先停下。
2. 按 §2.2 暂存 2–3 个号（建议 3 个），`--list-stage` 全部 `vault=是/enabled=否`。
3. 再跑 `--dry-run`：确认新号分配（不同宿主可能因占用而顺延）、映射与
   relay 变更数、代理缺口；把该输出贴回执行记录。
4. `python3 harness/account_prep.py --apply --yes`。
5. 补代理 upstream：把新 backend（如 `colab-j/k/l=127.0.0.1:<端口>`）加进
   生产 `colab-proxy-keepalive.sh`，重启代理进程（只影响新连接）；
   再跑 `--dry-run` 确认缺口为空。
6. 等控制器 tick 写 relay 策略/端口后，核对 relay 监听
   （`bridge executor relay -all -print`）与各 backend `/v1/health`。
7. 用新号跑一次真实 lease 冒烟（`bridge exec -backend colab-<x> ...`），
   确认 REGISTER 成功、`/v1/health` 200；用 admin UI「测试」或等价探针。
8. 按 L5R4 口径采样（建议 ≥10 分钟）：
   `python3 harness/account_prep.py --sample-serviceable --duration 600 --interval 15`，
   记录 `serviceable≥3` 占比、`unreachable`、starts/账号。
9. 若新号接位失败/占比不升：`python3 harness/account_prep.py --rollback --yes`
   恢复三号启用、停用新号（凭据/映射保留），再决定是否重试。

## 8. 风险与边界

- **代理 keepalive 可能落后于映射**：仓库版 `colab-proxy-keepalive.sh` 仍是
  `colab-a=19002 … colab-f=19007`，而 primary 已迁移到 19006、自动映射已到
  `colab-i`。dry-run 会按实际映射列出缺口；生产真正运行的进程参数也可能与
  仓库版不同，`--upstream` 以运行中进程为准（脚本会读 `/proc` 交叉核对）。
- **19010 被宿主 Xray 占用**（PORTFIX 根因）：新号分配依赖试绑探测，不要手工
  指定 19010；若看到 `port_conflict_unverified` 告警按 PORTFIX 报告处理。
- **预算投影是“若现在重算”的值**：控制器在容量变化后的 tick 才更新
  `effective_starts_budget`；apply 本身不写预算，表中“执行后”用于判断
  N 变化方向，实际以 `rotation.json` 状态文件为准。
- **serviceable 口径**：分母是采样 tick 数，不是账号数；新号冷启动/首个
  REGISTER 前会被算作不可用，采样应从新号健康后再开始。
- **OAuth code 约 10 分钟有效**；`--stage-start` 生成的 PKCE 状态无 TTL，
  但 code 过期后 `--stage-finish` 会失败，重新 start 即可。
- **admin UI 与回调同占 8765**：回调页本来就不需要加载；若 8765 被别的东西
  占着，admin UI 起不来，但 CLI 暂存链路只要浏览器能回跳即可。
- **本工作区没有生产 vault**：`--list-stage` 的“vault 条目名核对”必须在
  控制面执行；脚本对已存在条目拒绝覆盖，不会误伤旧凭据。
- **未做真实网络校验**：脚本不验证 token 是否能开 runtime；apply 后仍需
  真实 lease 冒烟（步骤 7）。

## 9. 本刀未做（边界声明）

- 未注册任何 Google 账号、未打开授权页；
- 未在生产执行 `--apply/--rollback`（所有写操作只发生在 `/tmp` 合成 fixture）；
- 未修改生产 `vault.json`/`state.json`/`rotation.json`/`account-backends.json`/
  relay 策略/代理配置；
- 未拉镜像、未重启容器、未改依赖；
- 报告与本文件**不含任何凭据值**（vault 只列条目名，OAuth 输出只报布尔）。

ROOTFIX-ACCTPREP-DONE
