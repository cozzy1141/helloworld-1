# 凭证统一 DB 双读与迁移（colab-lab）

目标：colab-lab 的 `harness/cred.py` 凭证库读取改为**统一 DB 优先、
`vault.json` 兜底**；导入工具把 vault 加密条目迁移到共享
`bridge.db` 的 `cred_secrets`；读写/迁移事件写入 `cred_events` 与本地
`audit.jsonl`；出现问题时可用环境变量一步切回旧 vault。

## 环境变量（注册在 `harness/config.py`）

| 变量 | 默认 | 说明 |
|---|---|---|
| `COLAB_LAB_CRED_SOURCE` | `db` | `db`=DB 优先、vault 兜底；`vault`/`vault.json`/`legacy`/`old`/`file`/`keys_json`=强制只读旧 vault（escape hatch） |
| `COLAB_LAB_CRED_DB` | `BRIDGE_DB` → `BRIDGE_STATE_DIR/bridge.db` → `~/.local/state/bridge/bridge.db` | 统一 DB 路径 |
| `COLAB_LAB_CRED_KEY_FILE` | `~/.local/state/bridge/cred-broker/master.key` | `cred_secrets` 主密钥文件（0600） |

非法 `COLAB_LAB_CRED_SOURCE` 在读取配置时抛 `ValueError`，不会静默降级。

## 读取路径

`Vault.get(name)` / `meta(name)` / `names()`：

1. escape 模式（`COLAB_LAB_CRED_SOURCE=vault`）：只读 `vault.json`，不触碰 DB。
2. `db` 模式：只读打开 DB（`mode=ro`，读路径**不会创建** `bridge.db`）。
   - DB 行存在且解密/指纹校验通过 → 使用 DB 值，`source=db`。
   - DB 文件不存在 → 回退 vault，`reason=db_missing`。
   - DB 行损坏/密钥错误/其他 DB 错误 → 回退 vault，`reason=db_error_fallback`。
   - DB 无该条目但 vault 有 → 回退 vault，`reason=db_missing_entry`。
   - 两边都没有 → `not_found` 拒绝。
3. `put()`：`db` 模式下先按 bridge 兼容格式镜像写入 `cred_secrets`
   （`cred.write`），再写 vault；escape 模式只写 vault。
   `delete()` 同步删 DB 行（`cred.delete`）与 vault 条目。

## 与 bridge 的格式兼容

`harness/cred_db.py` 直接对齐 `/work/bridge/internal/credbroker` 与
`internal/credevents`：

- schema 版本 `4`；`cred_schema_migrations` 中 1..4 迁移 SQL 与 bridge
  逐字节一致（长度 3042/252/1197/323，sha256 前缀
  `5cc39d9643154a17` / `9541f69c410020e1` / `9d7d46a0bb03fea1` /
  `6e24ae61dd286774`）；不修改 bridge 其它表。
- `cred_secrets` 行：`aes-256-gcm`、随机 96-bit nonce、AAD
  `credbridge-key-v1|<name>|<kind>|<version>`、RawStd base64 无填充。
- 指纹：`HMAC-SHA256(HMAC-SHA256(master, "credbridge-fingerprint-v1"), secret)` 前 16 位 hex。
- payload JSON：`{"secret": <vault payload+meta 封装>, "username": ...}`；
  vault 的 payload 与 meta 用 `{"colab_lab_vault":1,"payload":...,"meta":...}`
  封装后作为 `secret` 字符串存放，bridge 将其视作不透明值。
- 主密钥文件权限必须 `0600`、普通文件、非 symlink；支持 32 字节 raw、
  64 位 hex、base64（Std/RawStd/URL/RawURL），与 bridge `decodeKeyMaster`
  一致。

## 迁移与对账

```bash
# 只读预览
python3 harness/cred_import.py --dry-run --json

# 正式导入（默认跳过已存在条目，不覆盖）
python3 harness/cred_import.py --json

# 冲突时覆盖并递增 version
python3 harness/cred_import.py --overwrite --json

# 只做对账
python3 harness/cred_import.py --reconcile-only --json
```

`harness/cred.py import-db [--db ...] [--cred-key-file ...] [--overwrite]
[--dry-run] [--json]` 等价可用。

导入在一个 `BEGIN IMMEDIATE` 事务内完成：加密 upsert + `cred.import`
事件 + 指纹/解密回环对账，任一步失败整体回滚。报告字段：
`vault_total/db_total/imported/skipped_existing/updated/missing_in_db/
db_only/fingerprint_matched/fingerprint_mismatched/roundtrip_matched/
roundtrip_mismatched/mismatched_names/manifest_sha256_source/
manifest_sha256_db/reconciled/failed`。只有 `reconciled=true` 且
`failed=0` 时退出码为 0。

安全约束：导入报告、事件、audit 与日志均不含明文值、主密钥或指纹原值；
明文只在内存中参与加密/回环校验。

## 日志与审计

- `cred_events`（共享 DB）：`cred.import`、`cred.read`（`code` 为
  `source_db` / `source_vault_fallback` / `source_vault_escape` /
  `db_error_fallback` / `not_found`）、`cred.write`（镜像写）、
  `cred.delete`。`metadata_json` 仅含来源/原因/计数等非敏感字段。
- `audit.jsonl`（`config_dir()/audit.jsonl`，0600）：每次事件追加一行，
  metadata 同时提升到顶层字段，便于既有审计查询。
- `cred_capabilities` 由 schema 迁移创建，但 colab-lab 不签发/修改
  capability（该表归 bridge 能力体系）；迁移与读取记录落在
  `cred_events` + `audit.jsonl`。

## 测试

```bash
python3 -m unittest discover -s tests -p 'test_cred_db.py' -v
```

覆盖：DB 优先/vault 兜底、escape 一步切换、损坏行回退、缺失 DB 不创建、
写入镜像、导入计数/指纹对账/幂等/冲突覆盖、主密钥格式与权限 fail-closed、
无明文泄漏、schema 校验和与 bridge v4 对齐、配置校验、CLI `import-db`。
