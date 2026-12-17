# existing-lease cred refresh：URL 透传 + 双 HOME install/doctor + 脱敏诊断（2026-12-17）

标记：`CRED-REFRESH-URL-DONE`
lane / 分支：`fix/cred-refresh-url-20261217`
基线：`origin/main` = `6b1c968`
代码 HEAD：`c6e7f26`（`fix(colab): pass cred URL to per-HOME refresh/bootstrap shims`）

## 1. 事故与根因

2026-12-17 20:52，bridge 5811 修复（main = `869c5f0`）在 `cred install` 时只有在
收到 `BRIDGE_CRED_URL` 才写 helper + `insteadOf` rewrite；colab 侧 existing-lease
cred refresh 四条租约报 `lease_bridge_refresh_failed action=drain
reason=cred_doctor_failed`。根因：

1. `gitcred_capability.refresh_code()` 生成的远端脚本没有给
   `ensure_bridge_cred_shims()` 传公开 `BRIDGE_CRED_URL`；fresh bootstrap 模板也没有
   把 URL 注入 install/doctor 子进程（只继承进程 env）。
2. `ensure_bridge_cred_shims()` 只在单一环境里跑一次 `cred install`，且
   `GIT_CRED_SESSION_HOMES = ("/root", "/tmp")` 的另一个 HOME 始终没有 rewrite；
   生产现场 `/root/.gitconfig` 只有 helper、`/tmp/.gitconfig` 才有
   helper + insteadOf，正是双 HOME 缺口。
3. `cred doctor -capability-only -no-broker` 的输出被丢弃（`_dout`），失败只剩
   rc/reason，无法从审计/日志判断缺哪个 HOME 的 rewrite 或 doctor 原因。

修复仅改 colab-lab 仓；不改 bridge 参数/契约，兼容 `869c5f0`（读取
`BRIDGE_CRED_URL` env）。

## 2. 改动

### 2.1 公开 URL 解析与显式透传

- `harness/gitcred_capability.py`：新增 `resolve_cred_url()`：显式已校验值 →
  进程/admin env `BRIDGE_CRED_URL` → `lane.env`（沿用既有 `_read_lease_env`
  路径/覆盖顺序）→ 既有 canonical `https://code.stickland.top/v1/cred`
  （回退时只记 warning，不打印非法原值）。公开 URL 允许进入 `refresh_code()`
  生成脚本/日志；其余六值 token/expires/id/lane/lease 绝不进入脚本或日志。
- `refresh_code()` 新增可选 `cred_url`，生成脚本内显式写
  `BRIDGE_CRED_URL = ...` 并传 `ensure_bridge_cred_shims(cred_url=...)`。
- `executor_lease.build_bootstrap()`、`provider_bootstrap.render_kernel_blocking()`
  / `render_vm_systemd_install()` 均把解析后的公开 URL 渲染到 bootstrap；所有
  路径在 `cred install` 与 `cred doctor` 子进程 env 中显式设置
  `BRIDGE_CRED_URL`。当前仓内没有独立的 admin/config broker-URL 字段，因此复用
  现有 env/lane.env/canonical，不新造配置源。

### 2.2 双 HOME install/doctor

- `harness/colab_templates.py::ensure_bridge_cred_shims()` 按
  `GIT_CRED_SESSION_HOMES`（默认 `/root`、`/tmp`）逐个 HOME：
  1. 以 `HOME=<home>`、`BRIDGE_CRED_URL=<url>` 跑 `cred install -dir ...`；
     记录每 HOME 的 rc/state；任何 HOME 失败即汇总 degraded 并标出
     `failed_home`/`failed_homes`，同时保留既有 install 失败原因语义
     （`cred-subcommand-unavailable` / `shim-conflict` / 异常名 / `nonzero-exit`）。
  2. capability 模式下对每 HOME 跑 `cred doctor -capability-only -no-broker`。
     任 HOME 失败即 `ok=false` 并报告失败 HOME；不再只跑一次/吞输出。
  3. install 前后若 `$HOME/.gitconfig` 已存在，保持其 mode/owner 不被改写漂移。
- `provider_bootstrap.render_vm_systemd_install()` 的 shell 同样循环
  `/root` `/tmp` 传 `HOME` + `BRIDGE_CRED_URL` 调 install/doctor。

### 2.3 doctor 输出脱敏与报告

- 失败时 `__CRED_REFRESH__` 报告包含 `doctor.output`（聚合失败 HOME 输出，
  约 2KB，字节截断并附 `...[truncated]`）、`doctor.failed_home`/
  `failed_homes`、顶层 `failed_homes`，reason 优先映射为 `cred_doctor_failed`；
  成功时也允许包含简短脱敏输出（≤512B）。
- `_sanitize_bridge_cred_output()` 去除 env token 原值、`Authorization: Bearer/...`、
  `*token/secret/capability/password/credential/lease* = ...`、`cbt_/cbk_/cba_`
  及常见 token 形态；日志同样打印脱敏输出（每 bootstrap tick 一次）。
- `executor_lease.refresh_lease_credentials()` 在 refresh 失败时把脱敏后的
  doctor 输出并入 reason 并记 `lease_cred_refresh_doctor_output` warning；
  runtime/audit 仍只保留脱敏/截断文本，不回退 PAT。

## 3. 部署顺序（必须遵守）

1. **先上 colab 容器控制面代码**（本分支 commit `c6e7f26`，容器内 `harness/`
   生效）：从现在起 existing-lease refresh 与 fresh bootstrap 都会显式把
   `BRIDGE_CRED_URL` 传给 `/root`、`/tmp` 两个 HOME 的 install/doctor，并把
   doctor 失败脱敏输出报到报告/日志。即使租约卷仍是旧 bridge，也不会回归或泄漏
   凭据值；旧 bridge 缺 `cred` 子命令/不写 rewrite 时仍 fail-closed 并给出可诊断
   的 `cred_doctor_failed` + 失败 HOME。
2. **再滚动租约卷 / 目标 bridge 到 `869c5f0`**（按既有 `BRIDGE_URL`/sha 或
   `BRIDGE_CRED_REQUIRED_VERSION` 期望版本发布）。`869c5f0` 只有在收到
   `BRIDGE_CRED_URL` 时才会写 helper + `insteadOf`；先上容器可保证它一落地就拿到
   URL 并同时覆盖 `/root`、`/tmp`。若先上租约卷，旧 colab 代码不传 URL，rewrite
   仍不会写（无收益，只会延长故障窗口），因此**不要**以租约卷先行作为修复步骤。
3. **老租约热更新触发条件**（既有 ensure 循环自动执行，无需手工重建）：
   - capability 开关开启（`COLAB_LEASE_GITCRED_CAPABILITY=1` 或
     `LeaseConfig.gitcred_capability=True`），且租约状态为 `active`；
   - 每轮 ensure 调 `_refresh_active_leases_tick()` → `refresh_active_leases()`
     （默认每轮最多 4 条、带退避与单飞），`_refresh_bridge_sha()` 先对齐期望版本；
   - `/v1/health` 报 stale：`bridge_version != BRIDGE_CRED_REQUIRED_VERSION`（env
     优先）或 `cfg.bridge_version`；缺 `bridge_version`（无权威期望版本时为
     `bridge_version_missing`，有版本但无期望为 `expected_version_unknown`）；
     `cred_plane` 缺失或缺少 `dispatch-env`/`git-helper`/`lease`；
     `cred_helper=false` 或 `cred_lease=false`；
   - 满足后经既有 kernel/serve_exec 通道跑 `refresh_code()`：更新 bridge →
     双 HOME `cred install`/`doctor` → scrub → 再注入七值；需要重启 serve 且存在
     在飞 lane 时跳过并审计 `refresh_deferred`（不强杀健康租约）。
4. 观察 `lease_cred_refresh` 审计和 `lease_cred_refresh_doctor_output` 日志：
   四条失败租约应在租约卷到 `869c5f0` 后的 ensure 轮次恢复（`doctor.ok=true`，
   两个 HOME 的 `.gitconfig` 均有 helper + insteadOf）；失败时日志直接给出
   失败 HOME 与脱敏 doctor 原因。

## 4. 回滚点

- 代码回滚点：控制面 colab 容器回退到基线 `6b1c968`（或撤销 `c6e7f26`）。
  本改动未改 bridge 契约/参数、未写任何新凭据文件；租约卷上的 `869c5f0`
  可保留，无需回滚 lease volume。
- 回滚后旧行为恢复为“不显式传 URL、单 HOME、doctor 输出丢弃”，existing-lease
  refresh 可能再次停在 `cred_doctor_failed`（仍 fail-closed、不会回退 PAT）。
  应急可在控制面沿用既有 `COLAB_LEASE_GITCRED_CAPABILITY=0` 切回 staged PAT
  路径（安全上不推荐，仅作最后手段）。
- 无 schema/持久化迁移需要回滚；生成的 `__BRIDGE_CRED_*` marker 仅新增字段，
  旧读取方忽略未知字段。

## 5. 回测

代码 HEAD `c6e7f26`，隔离克隆 `/tmp/lane-credrefresh-7250/colab-lab`。

| 套件 | 结果 |
|---|---|
| 新增 `tests/test_cred_refresh_broker_url_20261217.py`（fake 869c5f0 真跑 `refresh_code()`、双 HOME 成功/doctor 失败脱敏、fresh bootstrap 渲染传 URL/双 HOME、canonical fallback + warning） | 4 passed |
| 相关 10 个测试文件（cred existing-lease refresh、lease bridge refresh、colab cred helper install、gitcred capability、bootstrap credstage、lease staging bundle、acp_env、chromium deps、executor_lease、new 20261217） | **304 passed, 23 subtests passed** |
| 更广模板/capability 相关集合（含 bootstrap sha hardfail、executor go toolchain、kaggle gitcred staging、provider bootstrap、okx hygiene 等） | 修改后仅 1 个旧 render 基线断言需同步新占位符（已补 `BRIDGE_CRED_URL`）后通过；其余 445 passed |

新增验收覆盖：
- 用 `refresh_code()` 原样脚本、outer env 不含任何 `BRIDGE_CRED_*`，fake bridge
  忠实模拟 `869c5f0`（无 URL 不写 gitconfig；有 URL 写 helper + insteadOf；
  doctor 缺 rewrite rc=1 并打印 reason/敏感形态串）：断言 rc=0、两 HOME 均有完整
  rewrite、`/tmp` 既有 `.gitconfig` mode 保持 0640、install/doctor 四次调用 env
  均带公开 URL。
- doctor 失败形态：report `ok=false`、`reason=cred_doctor_failed`、
  `failed_homes=["/root","/tmp"]`，输出含脱敏原因与 `[REDACTED]`、长度 ≤2KB、
  原始 token 形态串不出现在 report/stdout/stderr。
- fresh bootstrap（`provider_bootstrap.render_kernel_blocking`、
  `render_vm_systemd_install`、`executor_lease.build_bootstrap`）均渲染并显式
  传 `BRIDGE_CRED_URL`，双 HOME 子进程 env 校验通过。

## 6. 新增问题 / 备注

- 无阻塞性新问题。
- 既有控制面没有独立的 cred-broker URL admin/config 字段；当前按既有来源
  （explicit → env → lane.env → canonical）解析，canonical 回退会打 warning。
  后续若增加正式配置字段，可把 `resolve_cred_url()` 的来源换成该字段，无需改
  install/doctor 接口。
- doctor 失败报告保留单 HOME 简版输出（≤1KB）和聚合输出（≤2KB）；超长输出会被
  截断，不保留完整 stderr/stdout。
