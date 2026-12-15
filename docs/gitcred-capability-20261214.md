# git 凭据 capability-only 切换（2026-12-14）

标记：`COLAB-GITCRED-CAPABILITY-DONE`
lane：`fix/colab-gitcred-capability-20261214`
基线：`beta/main` = `2864fa7c14e2cabf4f88ea6cc6db634fe474d773`

## 1. 结论

1. `harness/executor_lease.py` 里所有把 PAT 写进租约（`/work/gitcred-stage/`、
   `/root`、`/tmp`）的路径都已收口到一个开关：`COLAB_LEASE_GITCRED_CAPABILITY`
   （或 `LeaseConfig.gitcred_capability=True`），**默认关**。
2. 开启后不再产生任何 `.git-credentials` 副本，也不设 `store` helper；只做三件事：
   校验/透传 bridge 契约的七值 `BRIDGE_CRED_*`、scrub 既有副本、把
   `credential.helper` 指向 `!cred-git-helper`。缺值或形态非法一律 fail-closed，
   **不回退 PAT**。
3. bridge 侧契约未改一行：七值键名、`cbt_` 前缀、`cred-git-helper` 路径均与
   `internal/credbroker` + `cmd/cred-git-helper` 对齐；本仓只做“存在性/形态”校验。
4. 回测：全仓 pytest 与基线逐条比对，**新增失败 = 0**（见 §5）。

## 2. 审计：凭据落盘点 / 触发 / 切换后行为

| 位置 | 触发 | 现状 | capability 模式 |
|---|---|---|---|
| `executor_lease._sync_git_credentials()` | 租约创建预同步、active 周期同步、`ensure_lease_staging` 补投 | base64 解源头 `newapi/.secrets/git-credentials`，写 `GIT_CREDENTIALS_DST`，chmod 600，并把 `store --file=...` 写进 `/root`、`/tmp` 的 `.gitconfig` | 整个函数在入口分流到 `_inject_gitcred_capability()`：不读源头、不写文件；七值缺失/非法直接抛 `GitCredCapabilityMissing`（`git_credentials_capability_missing` / `_invalid` / `_unavailable`） |
| `executor_lease.create()` 预检 | 创建租约、allocate 之前 | `ensure_git_credentials_source()` 检查源 PAT 文件 | 改为 `gitcred_capability.collect()`，缺值在 allocate 前失败 |
| `executor_lease._bootstrap()` 预检 | bootstrap cell 第一件事 | 再查一次源 PAT 文件 | 再校验一次七值；缺失不 allocate 后续 |
| `executor_lease.ensure_lease_staging()` | 向 lane 放行前的 Gate0 | 审计远端 staging，缺失则 `_sync_git_credentials` 补投，再审计 | 不做 PAT 审计；改为 `_inject_gitcred_capability()`，返回 `mode=capability, cred_files=0, pat_staging=False`；注入失败即拒绝放行 |
| `executor_lease._stop_worker()` | 租约停止/回收 | 杀 serve、unassign | 额外调用 `scrub_gitcred_staging()`：删 `/work/gitcred-stage`、`/work/credstage`、`/root|/tmp/.git-credentials`、`/root|/tmp/.config/git/credentials`，清 `store` helper 指针；只 stat/unlink/rmtree，不读内容 |
| `colab_templates._GIT_CRED_STAGE_TEMPLATE` | 所有 bootstrap/VM 脚本 | `ensure_git_credentials()` / `ensure_git_default_credential()` 写副本 + store helper | 新增 `_GIT_CRED_CAPABILITY_TEMPLATE`：`git_cred_capability_pairs()` → `scrub_git_cred_staging()` → `ensure_git_cred_capability()`；只写 `!cred-git-helper`，**不创建任何凭据文件**；helper 二进制缺失也 fail-closed |
| `provider_bootstrap` | 渲染 VM/kernel bootstrap | 拼接 staging 模板 | 同一份 capability 模板；`BootstrapSpec.git_cred_capability` 与 `git_cred_stage_roots` 互斥（同时给直接 `ValueError`），默认 `False` |
| `okx_hygiene.lane_instructions()` | 生成 lane 任务书文字 | 建议 `-c credential.helper='store --file=/work/gitcred-stage/.git-credentials'` | 环境里出现 `BRIDGE_CRED_TOKEN` 时改为 `-c credential.helper='!cred-git-helper'`；默认文字逐字不变 |
| `okx_hygiene` / `rotation_controller` / `modelscope_lease` | 只读提示或独立 provider 链路 | 无新的写入点 | 本 lane 不改其凭据逻辑；ModelScope lease 的 ASKPASS 链路不属于 Colab executor 租约 |

**凭据铁律**：全链路只出现键名、路径、`stat` 元数据、helper 命令与 token 指纹
（sha256 前 12 位）；不打印/不落盘任何 `BRIDGE_CRED_*` 值，scrub 不打开凭据文件。

## 3. 开关

```bash
# 环境变量（优先）
COLAB_LEASE_GITCRED_CAPABILITY=1
```

```python
# 等价配置（admin/程序化构造）
LeaseConfig(gitcred_capability=True)
```

- 环境变量显式 `0/false/no/off` 时**压过**配置字段（便于线上回滚）。
- 未设置时读 `cfg.gitcred_capability`，默认 `False` → 旧 staged PAT 路径。
- 七值键名（bridge `internal/credbroker.LaneEnvironment` 同源）：
  `BRIDGE_CRED_URL`、`BRIDGE_CRED_TOKEN`、`BRIDGE_CRED_EXPIRES`、
  `BRIDGE_CRED_MAX_EXPIRES`、`BRIDGE_CRED_ID`、`BRIDGE_CRED_LANE`、`BRIDGE_CRED_LEASE`。

## 4. 行为细节

- **注入**：`_inject_gitcred_capability()` 把七值写进租约 kernel 的 `os.environ`
  （子进程自然继承），同一 cell 内先 scrub 再写 helper。值来自 bridge
  `acp-remote` dispatch 的控制面环境，本仓不生成/不派生。
- **校验**：URL 必须 `http(s)` 且不带 userinfo；token 必须 `cbt_`/`cbk_`/`cba_`
  前缀 + ≥8 位 body；`EXPIRES`/`MAX_EXPIRES` 必须带时区的 RFC3339，且
  `MAX_EXPIRES >= EXPIRES`。任一不满足 → `git_credentials_capability_invalid`。
- **缺值**：`git_credentials_capability_missing`，错误文本只列缺失键名。
- **无 kernel**：非 bridge 维护策略下无 live kernel 视为 `_unavailable`；
  bridge 策略下 env 由 relay 注入，本仓只校验 + 审计（`delegated`）。
- **审计**：`gitcred_capability_injected` 只含 `keys=7`、`url_host`、
  `expires`、`token_fp`、`helper`、`configs`、`scrub` 元数据，无明文。
- **默认关**：所有新逻辑都在 `if gitcred_capability_enabled(...)` 之后；旧调用序列
  （`ensure_git_credentials_source` → `_sync_git_credentials` → staging 审计）不变，
  仅 bootstrap 脚本多一段不执行的死分支。

## 4.1 失败告警（2026-12-15 增补）

- **计数口径**：仅统计 capability-only 模式下 **lease bootstrap 被 capability
  检查/注入阻断** 的失败尝试（create 预检、`_bootstrap` 复核/预同步/注入）。
  每次失败尝试只计一次；周期 refresh / workspace sync 的 capability 失败
  仍只走日志限频与 `degraded/draining`，不进入该计数器。窗口 3600s，
  恰好 1h 前的失败已过期；`alert = failures_1h >= 1`。
- **公开 state**：`--lease-state-file` 顶层新增
  `gitcred_capability: {window_s, failures_1h, last_failure_at,
  last_failure_reason, alert}`；即使当前没有租约（create 预检即失败）
  也会发布，时间戳为 int 秒，reason 只含错误码/键名/路径/通用消息。
- **health**：`harness/lease_health.py` 原样带出 `gitcred_capability` 块
  （无该块的旧 state 输出不变）；外部监控直接检查
  `.gitcred_capability.alert` / `.gitcred_capability.failures_1h`。
- **持久化**：内部窗口事件写 `state.json` 的
  `gitcred_capability_failures`，admin 重启后近 1h 计数仍可恢复；
  fail-closed 异常类型、无 PAT 回退、凭据值零读写语义全部不变。

## 5. 回测证据

隔离克隆 `/work/colab-gitcred-capability-20261214`，基线 worktree
`/work/colab-gitcred-baseline-20261214`（`2864fa7`）。

| 套件 | 结果 |
|---|---|
| 新增 `tests/test_gitcred_capability.py` | 22 passed |
| 相关套件（executor_lease / bootstrap_credstage / sha_hardfail / codex+pi bootstrap / okx disk+sweep / provider_bootstrap / rotation_controller / gitcred） | 492 passed, 23 subtests passed |
| 全仓（修改后） | **25 failed, 2001 passed, 8 skipped** |
| 全仓（基线 2864fa7） | **26 failed, 1978 passed, 8 skipped** |
| 修改后 25 个失败在基线逐条复跑 | **25/25 同样失败**（缺 `google.colab` 等环境依赖 / 主机断言） |
| **新增失败** | **0** |

新增用例覆盖：
- 默认关：仍写 `/work/gitcred-stage/.git-credentials` + `store --file=...`，
  bootstrap `GIT_CRED_CAPABILITY = False`；
- 开：删除源 PAT 后仍能创建租约（不再读它），执行 cell 中无 `__GITCRED__ ok`
  补投、无 `b64decode`/`copyfile`/`GIT_CRED_DEFAULT_HELPER`，含七值与
  `!cred-git-helper`；bootstrap `GIT_CRED_CAPABILITY = True`；
- `ensure_lease_staging` 返回 `mode=capability, cred_files=0`，不做 PAT 审计；
- `stop` 触发一次 scrub（默认关不触发）；scrub 在临时目录上实证删除副本并
  保留非 store helper；
- 缺键 / 静态 PAT / URL 带 userinfo → `GitCredCapabilityMissing`，且
  `allocate` 未被调用（无 PAT 回退）；
- 审计日志与 `audit_fields` 不含 token/URL 明文，只有指纹；
- `provider_bootstrap` 渲染 capability 分支，且与 `git_cred_stage_roots` 互斥。

## 6. 上线/回滚

1. 先在控制面把 `COLAB_LEASE_GITCRED_CAPABILITY=1` 打开，确认 bridge
   `acp-remote` 确实下发七值、lane 镜像含 `/usr/local/bin/cred-git-helper`。
2. 新建租约走 capability；`ensure_lease_staging` 通过后 lane 才放行。
3. 观察 `gitcred_capability_injected` 审计与 `git_credentials_capability_*`
   错误码；确认无 staging 副本产生后，再删除 `/work/gitcred-stage` 的 staged PAT。
4. 回滚：`COLAB_LEASE_GITCRED_CAPABILITY=0`（或删除该 env），旧 staged 路径立即恢复；
   无需改代码。
