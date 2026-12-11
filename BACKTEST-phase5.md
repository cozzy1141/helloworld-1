# BACKTEST — 执行端单元（Phase 5）：agent/MCP/skills 可选单元 + 分层缓存

分支 `fix/executor-units-cache-phase5-20261212`，基线 `8f4a38f`（beta）。
模型 DeepSeek `deepseek-v4.1-flash`。标记 `EXECUTOR-UNITS-CACHE-PHASE5-DONE`。

本文件是**回测/复验清单**：本分支在离线环境（leaseless，无真实 Colab runtime）
能证到的、以及必须在真租约上再确认一次的项。

---

## 1. 本阶段改了什么

| 面 | 改动 | 文件 |
|---|---|---|
| 配置 | `default` 只含 pi + pi-acp-pkg；新增 `agents` / `mcp` / `skills` / `pi-plus` profile；`warmup.profiles: [default]` | `executor.yaml` |
| agent 单元 | claude（artifact）、qoder（artifact + 自带 node_modules）、codex（`npm-prefix`）；全部 `enabled: false` + `enabled_when: explicit` + `bootstrap_fatal: false` | `harness/executor/manifests/agents/*.json` |
| MCP 单元 | 官方 Registry `server.json` 形态（反向域名 + version + packages/remotes）；`server-filesystem` 用真包 `@modelcontextprotocol/server-filesystem@2.4.3` | `harness/executor/manifests/mcp/**` |
| skill 单元 | `SKILL.md` 原样 + `index.json` 三级渐进披露 | `harness/executor/manifests/skills/executor-probe/` |
| loader | MCP manifest 校验（禁凭据）、skill 索引/全文按需读、缓存键与命中统计、`warmup()`、`resolve(skip_sections=…)`、`_node_version_of()` | `harness/executor_loader.py` |
| bootstrap 模板 | `npm-prefix` / `mcp` / `skill` installer、`executor_installers()` 注册表、`npm_env()`（共享 cache + `env -i`）、`npm_store_has()` 命中预测、warm-up 入口、artifact 关闭时下发前剪枝 | `harness/colab_templates.py`、`harness/executor_lease.py` |
| 文档 | `docs/EXECUTOR.md` §9 更新 + §10 新增 | `docs/EXECUTOR.md` |

**不在本阶段**：bridge、调度器、控制面 relay/apply、真实跨 runtime 持久化存储。

---

## 2. 离线测试

```bash
python3 -m pytest tests/test_executor_loader_phase1_20261212.py \
                 tests/test_executor_units_phase5_20261212.py -q   # 26 passed
python3 -m pytest tests/test_executor_lease.py -q                  # 174 passed, 23 subtests
python3 -m pytest tests -q                                         # 1685 passed, 8 skipped
                                                                   # 27 failed = 基线同款环境失败
```

全量那 27 个失败在基线 worktree（`8f4a38f`）上逐条一致（`test_colab_auth`、
`test_login_*`、`test_run_remote` 等本机缺 `mcp_server_colab_exec` /
OAuth 依赖），已用两份 FAILED 列表 `diff` 证过完全相同，与本分支无关。

Phase 5 新增 18 个用例（`tests/test_executor_units_phase5_20261212.py`）覆盖：

- 默认 profile 回归：只 `pi` + `pi-acp-pkg`，且 claude/qoder/codex/mcp/skill
  installer 一次都没被调用；
- agent 单元：只在 `agents` profile 下装、`explicit_optin`、`bootstrap_fatal`
  为 false、单个 codex 失败只降级；
- MCP：`server.json` 形态校验、坏名字/缺版本/无 packages 无 remotes/带
  `environmentVariables[].value`/明文 http 远端全部拒绝，`isSecret` 布尔放行；
  installer 写出的注册文件里不含任何取值；
- skills：落盘内容与清单 `SKILL.md` 逐字节相同、索引 ≤100 token、全文 token
  明显更多、`load_skill_body()` 取回全文；
- 缓存：键随单元版本变、store 路径不随键变、`hit_rate`/`counts`/`runs` 写进
  `state.json` 与 `cache-stats.json`（跨轮累加）、`__EXECUTOR_CACHE__` 证据行；
- warm-up：只装 default、`__EXECUTOR_WARMUP__` 证据行、profile 可覆盖、
  `warmup.profiles` 引用不存在的 profile 会报错；
- bootstrap 渲染：三个新 installer + `npm_config_cache` + `EXECUTOR_WARMUP` 都在
  cell 里，且 cell 里没有 codex/claude 专用安装函数、没有网关 key。

---

## 3. 实测量（本机，2 vCPU 等价容器）

脚本：`tests/manual/executor_phase5_bench.py`（同一份在基线与本分支各跑一次）。

### 3.1 控制面渲染（`build_bootstrap`，7 轮取中位）

| 场景 | 基线 `8f4a38f` | 本分支 | 差 |
|---|---|---|---|
| artifacts 开 | 3.42 ms / 66,015 B | **4.32 ms / 97,901 B** | +0.90 ms，+31.9 KB |
| artifacts 关 | 3.12 ms / 64,071 B | **5.17 ms / 92,541 B** | +2.05 ms，+28.5 KB |

多出来的体积全是随 cell 下发的清单（3 个 agent + 2 个 MCP `server.json` +
SKILL.md + 新 installer 源码）。渲染仍是**毫秒级**，对租约创建无感；如果后续
单元继续增长，下一步应把清单改成按 profile 剪枝下发（本阶段没做，避免和
“默认只装 pi”一起改两处基因）。

### 3.2 设备侧：default profile 装载（artifacts 关，模板自己的 `run_executor_units`）

| 轮次 | 基线 `8f4a38f` | 本分支 |
|---|---|---|
| 第 1 轮 | **硬失败**：`pi:failed:AttributeError: 'dict' object has no attribute 'split'` → `__BRIDGE_ERROR__ executor 单元硬失败` | 409.7 ms，`pi` cached `cached:1.8.0` |
| 第 2 轮 | —（第 1 轮就中止） | 565.8 ms，`pi` cached |

**这是本阶段抓到的真 bug（已在分支修掉）**：loader 把整个 `facts` 映射传给
installer，而 pi 的 `npm_installer(unit, node_version)` 把映射当字符串
`.split(".")`。pi 是 `bootstrap_fatal`，所以基线在“loader 路径”上必然把租约打死。
修法：installer 统一走 `_node_version_of(facts)`（接受映射或字符串），
`install_pi()` 兼容入口继续传字符串，探活/自愈路径不变。

### 3.3 分层缓存（`mcp` profile，真装 `@modelcontextprotocol/server-filesystem@2.4.3`）

| 场景 | 耗时 | 单元状态 | `cache` |
|---|---|---|---|
| 租约 A 冷装（空 npm cache） | **4,488 ms** | `installed:2.4.3` | `miss`（pi 为 `local_hit`） |
| 租约 A 再装 | **408 ms** | `cached:2.4.3` | `local_hit` ×2，hit_rate 1.0 |
| 租约 B（全新 state 目录、共用 npm cache） | **2,754 ms** | `cache-hit:2.4.3` | `store_hit`，hit_rate 1.0 |
| 同 cache + `npm_config_offline=true` 装到全新 prefix | **2,235 ms，rc=0** | — | 证明缓存**真能离线复用**（不是“看起来命中”） |

跨租约命中观测：租约 B 的 `state.json` 里
`cache: {store_hit: 1, miss: 0, local_hit: 1, hit_rate: 1.0, runs: 1, npm_cache: /tmp/…/shared-npm}`，
`units["io.github.modelcontextprotocol/server-filesystem"].cache == "store_hit"`。

配置哈希键：把 MCP 单元版本 2.4.3 → 2.4.4，
`unit_cache_key` 由 `8631c53c…` 变为 `393d9d70…`（**换键**），而
`cache_paths()["npm"]` 不变（**store 跨键共享**，换键后旧包仍可能命中）。

### 3.4 skills 三级渐进披露

`executor-probe`：启动索引 `estimated_tokens = 35`（≤ `SKILL_TOKEN_BUDGET=100`），
全文 `body_tokens = 220`；索引里只有 name/描述/路径，正文要显式
`load_skill_body()` 才读。落盘 `SKILL.md` 与清单文件逐字节相同（用例断言）。

---

## 4. 合并后需要在真租约上再验的项

按顺序做，每步都有可观测证据点；**任何一步不符就先回滚**（去掉
`executor.yaml` 引用即回到旧 bootstrap，见 `docs/EXECUTOR.md` §8）。

1. **默认只装 pi**
   - 建一个新租约（`POST /api/leases`），等 `active`。
   - `bridge exec -backend colab -cwd /work -- 'cat /work/.executor/state.json'`
   - 期望：`units` 里**只有** `pi`、`pi-acp-pkg`；无 `claude`/`qoder`/`codex`/
     `io.github.*`/`executor-probe`；`warmup: false`。
   - 期望 `__EXECUTOR_UNITS__` 证据行里 `fatal: []`，且 **pi 不再是 failed**
     （对比基线：`AttributeError: 'dict' object has no attribute 'split'`）。
2. **可选单元按需**
   - 用 `COLAB_LEASE_EXECUTOR_PROFILE=agents` 重建租约：期望出现 `claude`/
     `qoder`/`codex`，且 `pi` 仍然 ok；其中任一失败只说明该单元 failed，
     租约仍 `active`。
   - 用 `=mcp` 重建：期望 `<state>/mcp/io.github.modelcontextprotocol_server-filesystem.json`
     存在、内容只有命令 + 环境变量**名** + `credentials: staged+piauth`；
     `grep -R 'value'` 在该文件里不命中取值。
   - 用 `=skills` 重建：期望 `<state>/skills/executor-probe/SKILL.md` 与仓库
     manifest 完全相同，`index.json` 里 `estimated_tokens ≤ 100`。
3. **缓存命中可观测**
   - 第一次 `=mcp` 租约：`__EXECUTOR_CACHE__` 里 `miss ≥ 1`。
   - 同账号再建一个租约（runtime 已被回收/重建，`/work` 若被清空则看 store）：
     同一 `cache.key`；`store_hit ≥ 1` 或 `local_hit ≥ 1`，`hit_rate` 上升。
   - `cat <state>/cache/cache-stats.json`：`keys.<key>.runs` 随装载次数增长。
   - **待确认的关键项**：Colab runtime 回收后 `/work/.executor/cache/npm`
     是否存活。若被清空，则“跨租约命中”只在本 runtime 内成立 —— 此时按
     §5 开持久化任务，不要在本分支临时造存储。
4. **bootstrap 时间**
   - 真租约上量 `bootstrap` 的 stdout 时间戳（`__BRIDGE_BOOT__` 等）或
     控制面 `lease created → active` 的耗时，与基线租约对比。
   - 离线预期：默认 profile 装载 ≈ 0.4–0.6 s（pi 已装时只跑一次
     `pi --version`），warm-up 后应更快；若明显变慢先查是否退化成每次都跑 npm。
5. **warm-up（可选，不启 bridge）**
   - `EXECUTOR_WARMUP=1` 跑到一个一次性 kernel：期望 stdout 有
     `__EXECUTOR_WARMUP__ {"profile": "default", "units": 2}`，
     `state.json` 里 `warmup: true`，且**没有** `bridge serve` 起来。

---

## 5. 跟进项（本分支刻意不做）

1. **跨 runtime 的持久化缓存**：现在只落租约自己的 `/work/.executor/cache`。
   若实测 runtime 回收会清 `/work`，需要真正的外部持久化（对象存储/控制面
   回传），属于新任务；本分支只保证“命中可观测 + 路径可配
   （`EXECUTOR_NPM_CACHE`）”。
2. **按 profile 剪枝清单下发**：当前 cell 里带全部清单（+32 KB / +0.9 ms）。
   单元再多时应只发选中 profile 用到的清单。
3. **MCP 单元真正注册进 pi**：本阶段只写 `mcp/<slug>.json` 注册文件（不启进程、
   不带凭据）；把注册接进 pi 的 `settings.mcp`/bridge 侧注入是独立改动。
4. **agent 单元端到端**：`claude`/`qoder`/`codex` 只保证“按需可安装 + 失败降级”，
   没验 ACP 会话真的跑起来；需要时单独开一条 lane 在真租约上验。
