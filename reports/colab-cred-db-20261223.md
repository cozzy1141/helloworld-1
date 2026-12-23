# COLAB-CRED-DB：colab-lab 凭证统一 DB 双读 + vault 迁移对账

- 分支：`feat/colab-cred-db-20261223`（基线 `origin/beta` = `0d2411550e838d966d232def6fac7e5651026601`）
- Marker：`COLAB-CRED-DB-20261223-DONE`
- 仓库：`stickland1101/colab-lab`（仅本仓修改；`/work/bridge` 只读侦察，未改动）
- 执行环境：hostname `eaf25efaf4aa`；`/work/colab-lab` 为 git checkout
- 时间：2026-12-23（容器时钟）
- 合并目标：仅 `beta`；不碰 `main`

## Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| hostname != `hcss-ecs-47d5` | `eaf25efaf4aa`（不是 `hcss-ecs-47d5`） | PASS |
| `/work/colab-lab` 为 git checkout | `git rev-parse --is-inside-work-tree` = true；分支 `feat/colab-cred-db-20261223` | PASS |
| `workspace_info` | `control_host=hcss-ecs-47d5`，path map `/home/collin -> /work`；executor cwd `/tmp` | INFO |
| 隔离约束 | 未修改 `/work/bridge`；保留既有未跟踪 `.bridge-preserve/` 与 `reports/colab-promote-next-1118-20261223.md` | PASS |

Gate0 失败时要求 `BLOCKED` 且零写入；本次两项正向条件均满足，继续实施。

## 1. 背景与现状

- colab-lab 原凭证源：`~/.config/colab-lab/vault.json`（26 条 kdf-encrypted 条目：`colab/oauth`、`colab/account/*`、`drive/oauth/*`、`admin/*`、`cloudflare/api-token` 等）+ `master.key`。
- 统一库 `bridge.db` 已有 `cred_secrets`（`aes-256-gcm`，已有 git/ai 条目）与 `cred_events` / `cred_capabilities`；bridge credbroker 已实现 DB-first + `keys.json` 兜底/镜像。
- 发现/确认的缺口：
  1. colab-lab 仍只读 `vault.json`，未接入统一 DB；
  2. 缺 vault → `cred_secrets` 的可对账导入工具；
  3. colab-lab 读/迁移没有写入 `cred_events`/审计；
  4. dash `/api/creds` 的 DB 双写缺口在 **bridge** 仓（`internal/dash/creds.go` 路径），不在 colab-lab（本仓无 `/api/creds` 路由）。按跨仓边界要求，仅在下方“新问题”登记并给出最小 bridge 侧改动清单，未改 bridge。

本 executor 上真实 `~/.config/colab-lab/vault.json`、`master.key`、统一 `bridge.db` 均不存在（`HOME=/tmp`，`/work/.local` 不存在）。因此**未触碰、未打印任何生产凭据明文**，真实 26 条生产迁移需在持有真实文件的控制面执行；本次用一次性临时 vault（26 条占位条目）+ 临时 DB + 临时 bridge 主密钥完成真实冒烟。

## 2. 实现

### 2.1 `harness/config.py`

在唯一注册点 `SETTINGS` 注册 3 个新变量（非法值在访问时抛 `ValueError`）：

- `COLAB_LAB_CRED_SOURCE`：默认 `db`；`vault|vault.json|vault_json|legacy|old|file|keys_json` → `vault`（一步逃生开关）。
- `COLAB_LAB_CRED_DB`：路径优先级 `COLAB_LAB_CRED_DB > BRIDGE_DB > BRIDGE_STATE_DIR/bridge.db > ~/.local/state/bridge/bridge.db`。
- `COLAB_LAB_CRED_KEY_FILE`：默认 `~/.local/state/bridge/cred-broker/master.key`。

未在 config 中注册/修改外部 `BRIDGE_DB`/`BRIDGE_STATE_DIR`，仅作路径发现兜底。

### 2.2 `harness/cred_db.py`（新增）

与 bridge `internal/credbroker` / `internal/credevents` 对齐：

- schema v4；内嵌迁移 1..4 SQL 逐字节对齐 bridge，校验和一致：
  - v1 `cred_events_and_capabilities` len=3042 sha256 前缀 `5cc39d9643154a17`
  - v2 `cred_events_ref_indexes` len=252 sha256 前缀 `9541f69c410020e1`
  - v3 `cred_secrets_table` len=1197 sha256 前缀 `9d7d46a0bb03fea1`
  - v4 `cred_events_traffic_bytes` len=323 sha256 前缀 `6e24ae61dd286774`
- `ensure_schema()` 使用 `cred_schema_migrations` 校验和跟踪，拒绝 `schema_too_new`/校验和不符；只建凭证域表，不改 bridge 其它表。
- `cred_secrets` 加密：AES-256-GCM、96-bit 随机 nonce、AAD `credbridge-key-v1|<name>|<kind>|<version>`、RawStd base64 无填充；指纹 `HMAC-SHA256(HMAC-SHA256(master, "credbridge-fingerprint-v1"), secret)[:16]` hex；payload JSON `{"secret": <envelope>, "username": ...}`，vault payload+meta 封装为 `{"colab_lab_vault":1,"payload":...,"meta":...}` 字符串。
- 主密钥加载：普通文件、非 symlink、权限必须 0600；支持 32 字节 raw / 64 hex / base64（Std/RawStd/URL/RawURL）；错误码 `key_missing|key_unreadable|key_symlink|key_not_regular|key_permissions|key_format`，fail-closed。
- 读路径只读打开（SQLite `mode=ro`），不会创建 `bridge.db`。
- 导入 `import_vault()`：单 `BEGIN IMMEDIATE` 事务完成加密 upsert + `cred.import` 事件 + 指纹/回环对账；默认跳过已存在条目，`--overwrite` 才覆盖并递增 version；`--dry-run` / `--reconcile-only` 只读。
- 对账报告字段：`vault_total/db_total/imported/skipped_existing/updated/missing_in_db/db_only/fingerprint_matched/fingerprint_mismatched/roundtrip_matched/roundtrip_mismatched/mismatched_names/manifest_sha256_source/manifest_sha256_db/reconciled/failed`；只有 `reconciled=true` 且 `failed=0` 退出码为 0。
- 事件/审计：写 `cred_events`（事件 `cred.import` / `cred.read` / `cred.write` / `cred.delete`；读 `code` 覆盖 `source_db`、`source_vault_fallback`、`source_vault_escape`、`db_error_fallback`、`not_found`；`metadata_json` 仅计数/来源/原因等非敏感字段）+ 本地 `config_dir()/audit.jsonl`（0600，metadata 顶层展开）。事件/审计/报告均不含明文值或主密钥。
- 写路径 `upsert_vault_entry()` / `delete_entry()` 在 `db` 模式下镜像到 `cred_secrets` 并记录 `cred.write`/`cred.delete`。

### 2.3 `harness/cred.py`

- `Vault` 新增可选 `db_path` / `cred_key_file` 参数；旧 vault 方法保留为 `_vault_*` 内部实现。
- `get()`：`vault` 逃生模式只读 vault（日志 code `source_vault_escape`）；`db` 模式 DB 优先，DB 文件缺失/行不存在/损坏或解密失败时回退 vault（`source_vault_fallback` / `db_error_fallback`），两边都无则 `not_found`。
- `meta()`：DB 优先、vault 兜底；`names()`：DB 与 vault 并集（escape 模式仅 vault）；`delete()`：DB + vault 同步；`put()`：db 模式镜像写 DB（失败 fail-closed 抛 `VaultError`）再写 vault，escape 模式只写 vault。
- CLI：新增 `import-db`（透传 `--db/--cred-key-file/--overwrite/--dry-run/--json`）；`list` 按 DB-aware names/meta 输出；`get --mask` 仍只输出掩码。

### 2.4 `harness/cred_import.py`（新增 CLI）

`python3 harness/cred_import.py [--vault ...] [--key-file ...] [--db ...] [--cred-key-file ...] [--overwrite] [--dry-run] [--reconcile-only] [--json]`；报告不含值，成功条件为 `reconciled && failed==0`，`CredDBError`/`VaultError` 退出码 3。

### 2.5 文档与测试

- `docs/CONFIG.md` 补 3 个变量与路径发现说明。
- `docs/cred-db-dual-read.md` 记录双读、逃生开关、迁移/对账、格式兼容、事件审计与测试命令。
- `tests/test_cred_db.py` 新增 17 条测试（双读/逃生/回退/不建 DB/镜像写/导入计数+指纹+事件+无泄漏/幂等/冲突覆盖/密钥 fail-closed/raw key/权限/schema 校验和/配置/CLI）。

## 3. Fail-first 与测试证据

### 3.1 红先失败（实现前）

```text
$ python3 -m unittest discover -s tests -p 'test_cred_db.py' -v
ModuleNotFoundError: No module named 'cred_db'
```

（先写测试后实现，新增模块缺失导致红；实现后转绿。）

### 3.2 实现后目标测试（绿）

```text
$ python3 -m unittest discover -s tests -p 'test_cred_db.py' -v
Ran 17 tests in 1.631s
OK
```

回归（改动相关）：

```text
$ python3 -m unittest discover -s tests -p 'test_cred.py'
Ran 15 tests in 0.750s
OK

$ python3 -m unittest discover -s tests -p 'test_drive_creds.py'
Ran 13 tests in 0.551s
OK

$ python3 -m unittest discover -s tests -p 'test_vault_backup.py'
Ran 30 tests in 0.866s
OK

$ python3 -m unittest discover -s tests -p 'test_admin_app.py'
Ran 50 tests in 49.444s
OK (skipped=1)
```

环境相关既有失败（非本改动；已核对错误栈不涉及凭证 DB 改动）：

- `test_config.py`：10 条中 1 条失败 `config_dir()` 得到 `/tmp/.config/colab-lab` 而测试期望 `Path.home()/.config/colab-lab`（`HOME=/tmp` 与导入时默认值缓存的环境差异，既有 import-time `DEFAULT_CONFIG_DIR` 行为）。
- `test_colab_auth.py`：13 条中 7 条 ERROR，`harness/colab_auth.py:48/125` 导入 `mcp_server_colab_exec` 缺失（executor 环境缺包）。
- 全量 `unittest discover` 曾在 300s 超时；`test_run_remote` 同类 `mcp_server_colab_exec` 缺失为既有环境缺口。

## 4. 冒烟（一次性 26 条凭据完整链路）

脚本：`/tmp/run_colab_cred_db_smoke.sh`（临时目录 + 一次性占位值，结束后自动清理；未使用/打印任何生产凭据或主密钥）。链路：一次性 vault（26 条）→ `cred_import.py` 导入 `cred_secrets` + 指纹/回环对账 → `reconcile-only` → `Vault.get/meta/names` 双读（DB 优先；仅改临时 vault 证明 DB 胜出）→ `COLAB_LAB_CRED_SOURCE=vault` 逃生回旧 vault 全链路 → CLI `get --mask` → 事件/审计/泄漏检查。

实际输出（脱敏，无凭据值）：

```text
vault_ready entries=26
import_ok vault_total=26 imported=26 fingerprint_matched=26 fingerprint_mismatched=0 reconciled=True
reconcile_ok fingerprint_matched=26 roundtrip_matched=26 reconciled=True
dual_read_db_ok payload_match=true meta_match=true db_priority=true names=26
escape_vault_ok payload_match=true source=vault names=26
escape_cli_mask_ok=true
events_ok cred_import=1 read_codes=source_db,source_vault_escape audit_rows=5 leak_check=pass
```

补充检查：
- 临时 DB `cred_events` 含 `cred.import` 与读事件；`audit.jsonl` 0600 且含导入计数 26 与逃生读事件；
- 对 DB、audit、事件 JSON、导入报告做泄漏扫描：26 条占位明文值、bridge 主密钥（hex/raw）、vault 主密钥（raw/hex）均未出现；
- schema 校验和/长度与 bridge v4 逐项一致（见 §2.2）。

## 5. 新问题 / 后续动作

1. **生产迁移待执行（环境阻塞）**：本 executor 无真实 `vault.json`/`master.key`/统一 `bridge.db`，无法在此完成生产 26 条导入；需在控制面用真实路径执行：
   `python3 harness/cred_import.py --json`（先 `--dry-run` 预览，再正式；必要时 `--overwrite`），核对 `vault_total=26/imported/fingerprint_matched/reconciled=true`。全程不打印明文/主密钥。
2. **bridge 仓 dash `/api/creds` DB 双写缺口（跨仓，未改 bridge）**：实测 dash 输入仅写 `keys.json`（例如 `ai/cpa` 只在 `keys.json`，不在 `cred_secrets`）；`/api/creds` 路由位于 bridge `internal/dash/creds.go`，本仓无此路由。最小 bridge 侧改动清单：
   - 让 `/api/creds` 的 import/upsert/rotate/delete 写路径走 DB-backed `KeyStore`（或 broker admin socket）而不是直接改 `keys.json`；按现有 `KeyStoreOptions.Source`/`-keystore-source` 配置在 DB 模式启用，观察期保留 `dualWriteKeys` 镜像；
   - 用 `credevents` 的原子事务接口（upsert/delete + `cred_events` 审计）落库，保留 JSONL 过渡审计；
   - 一次性用 `ImportLegacy`/对账把 `keys.json` 中已有条目（如 `ai/cpa`）补进 `cred_secrets`；
   - 增加回归测试：`/api/creds` 写入后 `cred_secrets` 出现对应行、指纹/解密回环一致、产生 `cred_events`；并验证 `-keystore-source keys_json` 逃生开关仍可只读旧源。
3. **口径更新**：本仓现在在 DB 存在时直接写 `cred_events`（`cred.import/read/write/delete`）并同步写本地 `audit.jsonl`；此前报告“本仓不写 bridge `cred_events`”的表述已被本次实现取代。`cred_capabilities` 表由 schema v4 创建，但 colab-lab 不签发/修改 capability（该表归 bridge 能力体系），事件中 `capability_id` 留空。
4. **既有环境测试缺口（非本改动）**：`test_colab_auth`/`test_run_remote` 缺 `mcp_server_colab_exec`；`test_config` 在 `HOME=/tmp` 下 import-time 默认路径与 clean-env 期望不一致；全量测试超时。已在 §3 记录，未在本次顺手修改无关模块。

## 6. 合并与状态

- 仅推送 `feat/colab-cred-db-20261223`，并按任务要求仅合并到 `beta`（不合并 `main`）。
- 工作树保留既有未跟踪 `.bridge-preserve/` 与 `reports/colab-promote-next-1118-20261223.md`，未纳入提交。

COLAB-CRED-DB-20261223-DONE
