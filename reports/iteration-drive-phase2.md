# Iteration：Drive Phase 2 —— 业务数据快照同步

分支：`drive-phase2-20261126`（从 `main` 切出，未合并）。设计依据：`docs/drive-credentials-and-scheduler-design-20261126.md` §4 修订版（调度层**不接轮转**，重心是存储）；building on Phase 1（`5245971`，`harness/drive_scheduler.py` 的 T1/T2/T5 + 快照/manifest/latest.json/GC/配额骨架、`--data-dir` 预留）。

## 数据盘点（控制面实测，2026-11-26）

| 目录 | 文件数 | 总量 | 去重后（sha256） | 说明 |
|---|---|---|---|---|
| `/home/collin/okx-crawl/data` | 18318 | 1.562 GiB | 1.553 GiB（17683） | 业务数据主源 |
| `/home/collin/okx/data` | 556 | 0.020 GiB | — | 前者的小子集（market/paper/pine_libs/scripts 等） |

`okx-crawl/data` 构成（**采用默认排除规则后**）：

| 子目录 | 文件数 | 大小 | 进 Drive |
|---|---|---|---|
| market/ | 325 | 1350 MiB | ✅（parquet 行情 + 索引 json） |
| strategies/ | 379 | 122 MiB | ✅（jsonl/csv 策略库） |
| strat_src/ | 6421 | 66 MiB | ✅ |
| scripts/ | 11014 | 44 MiB | ✅（strategy 源码） |
| tv.db / stratsrc.db | 2 | 13.7 MiB | ✅ |
| validation/ pine_libs/ git/ paper/ stratsrc* | ~180 | 3.5 MiB | ✅ |
| **logs/** | 22 | **10 MiB** | ❌ 排除（日志） |
| `__pycache__` / `.git` 内部 / `*.tmp` / `*.log` | — | — | ❌ 默认排除 |

**结论**：`okx-crawl/data` 是真正的业务数据源；`okx/data` 是其真子集（market 只有 14 个文件、scripts 296 个），不建议单独同步，否则与主源重复。默认排除 `logs/**`、`**/*.log`、`.git/**`、`__pycache__/**`、`*.tmp`、`.DS_Store` 等；需要时可 `--include` / `--exclude` 收窄。

排除规则命中的是 `okx-crawl/data/logs`（10 MiB 运行日志）与两个子仓库的 `.git` 内部；这段时间戳日志没有长期价值。

## 改了什么

### 1. `harness/drive_scheduler.py`（核心）

- **内容寻址去重**：新增 `data/blobs/<sha[:2]>/<sha256>` 布局。同一 sha256 只存一份 blob。`remote_blob_hashes()` 用一次 `rclone lsf -R --files-only blobs/` 拿到远端已有 blob 集合，上传前只传缺的。
- **快照只存 manifest**：`data/snapshots/<stamp>/manifest.json` 每个快照一条，记录每个文件的 `path / bytes / sha256 / lines / blob`；`source`（源目录、include/exclude 范围）、`unique_bytes`、`sync`（新传/复用文件数）也写进 manifest 作为自描述。
- **未变即跳过**：整棵树与上一个 latest 快照的 `(path, sha256)` 集合一致时不发布新快照（`status="unchanged"`，零上传），避免每 30 分钟堆一份重复快照。
- **批量上传**（关键性能修复）：逐文件 `rclone copyto` 每次起一个 rclone 进程（实测 ~1.7 s/次），1.8 万文件要几小时；改为把待传 blob 硬链接到临时 stage（`blobs/<sha[:2]>/<sha>` 布局），一次 `rclone copy --transfers 16 --checkers 16 --ignore-existing` 并行上传。
- **恢复校验**：`restore_snapshot()` / `verify_snapshot()`。先读 `latest.json` 校验 `manifest_sha256`（不一致即抛错，防篡改/损坏），再用一次 `rclone copy --files-from` 把整批 blob 拉到 stage，逐文件算 sha256 比对；缺失/哈希不符进 `errors`、`ok=False`。`--to` 落盘，省略则只校验不落盘。`_safe_rel()` 挡 `..`/绝对路径。
- **配额告警（同步前评估）**：`evaluate_quota()` = `rclone about` + 本次增量，产出 `{used,total,projected,increment,threshold,alert}`。投影 `used+increment > 5 GiB` 时**告警并拒绝写入**（抛 `QuotaAlert`，`sync_once` 记 `result="quota_alert"`、`alert=true`、`quota` 快照；不计入连续失败、不触发退避）。逃生口 `--allow-over-quota`：仍写入但在结果与状态里标 `alert=true`。**选择：默认拒绝写入**（比只告警更安全，避免把 15 GiB 盘撑爆）。
- **blob GC**：`prune_blobs()` mark-and-sweep——先收集所有存活快照 manifest 引用的 blob，再删无引用的；配合 `gc --keep N --prune-blobs`。`gc_snapshots()` 仍永不删 latest 指向的快照。
- **本地 sha 缓存** `~/.local/state/colab-lab/drive-sync-index.json`：按 `(size, mtime_ns)` 命中，未改文件不重算 sha（1.5 GiB 冷扫描 ~22 s，热扫描接近 0）。
- **状态文件** `drive-sync.json`（version=2）：新增 `quota`、`alert`、`data_sync{dir,snapshot,status,files,uploaded_files,reused_files,uploaded_bytes,total_bytes,unique_bytes,snapshot_count,at}`。T1 退避、T5 手动可强制重试的行为不变。
- **CLI**：新增 `--cache-file`、`--include`、`--exclude`、`--allow-over-quota`、`--quota-remote`；`once --dry-run`（只评估流量/配额）；`snapshots`、`restore [--snapshot --to --no-verify]`、`verify [--snapshot]`，`gc --prune-blobs`。退出码：`quota_alert→4`、`fail→3`、`restore/verify 有错→2`。
- 未改 `scheduler.py` / `rotation_controller.py`；无 T3/T4；调度层与租约轮转完全解耦。

### 2. `harness/config.py`

新增 `COLAB_LAB_DATA_DIR`（业务数据源目录，空=只跑 vault 备份）、`COLAB_LAB_DATA_REMOTE`（默认 `colab-lab-backup:data`）注册项与 `data_dir()` / `data_remote()` 访问器。

### 3. 管理页面（`harness/admin_app.py` + `admin_ui.html`）

- `App` 新参数：`drive_data_dir` / `drive_data_remote` / `drive_sync_state_path`（可注入，测试隔离）。
- `GET /api/drive/status` 扩展：返回 `data_sync`（上次同步详情）、`data_dir`、`data_remote`、`snapshot_count`、`sync.quota`、`sync.alert`；仍**不回显任何 secret**。
- `POST /api/drive/sync`（新路由，复用会话鉴权 + `X-Colab-Lab` CSRF + `audit("drive_sync", …)`）：T5 手动 / dry-run 触发；未配置数据目录时返回 `configured=false`。
- Drive tab 新“业务数据同步（Phase 2）”卡片：源目录/远端、上次同步、快照大小（去重后/本次上传）、快照数、配额投影与阈值、告警行；“立即同步”“预估流量（dry-run）”按钮。配额告警时卡片显示“超阈值/已拒绝写入”。
- `main()` 新增 `--drive-data-dir` / `--drive-data-remote` / `--drive-sync-state`。
- 路由表 36 → 37。

### 4. `harness/drive_scheduler_cron.sh`

`COLAB_LAB_DATA_DIR` 有值时自动带 `--data-dir`；未设置时保持只跑 vault 备份。参数顺序调整为全局参数在子命令前。

### 5. 测试

- 新增 `tests/test_drive_phase2.py`（16 例）：**去重**（第二次快照只传改动文件、同 blob 只存一份）、**未变不发布**、**恢复校验**（往返落盘、只校验、缺 blob、哈希不符、manifest 篡改、无 latest 抛错）、**配额告警**（投影超阈值拒绝写入、allow 后写入并记 alert、dry-run 只报流量、`sync_once` 记 `quota_alert` 且不计失败）、**blob GC**（只删无引用、保留存活引用）、**扫描范围**（排除 logs/tmp/__pycache__/符号链接、include 过滤、manifest 记录 source 范围）。
- `tests/test_drive_scheduler.py` 更新为内容寻址布局 + FakeRclone 支持 `copy`（含 `--files-from` 反向下载）。
- `tests/test_admin_drive.py` 新增 4 例：status 含 data_sync 段、未配置返回 not_configured、真实同步写状态并回读、CSRF 必填。
- `tests/test_config.py` 覆盖新访问器默认值。
- 路由条数测试 36 → 37。

## 本机实测（真 Drive，cozzy1147，crypt 远端 `colab-lab-backup:`）

先在**小数据子集**上跑通（`okx/data` 的 `pine_libs/paper/validation` + `market/*.json`，47 文件 / 3.0 MiB）：

| 验证 | 结果 |
|---|---|
| `snapshot_from_dir` 子集 | `ok`：新传 2、复用 45（45 个来自早期逐文件探针跑的残留 blob） |
| `snapshots` / `latest.json` | 1 个快照，latest 指向正确、`manifest_sha256` 一致 |
| `verify`（批量 `copy --files-from`） | `ok=true, files=47, verified=47, errors=[]` |
| `restore --to /tmp/p2-restore` | `ok=true, verified=47`；独立脚本逐文件复算 sha256 → **47/47 全对** |
| 未变重跑 | `status=unchanged`，零上传、不发布新快照 |
| 改一个文件后重跑 | `status=ok`，`uploaded_files=1, reused_files=47`（只传新 blob） |
| `prune_blobs` | 删掉探针留下的 1 个孤儿 blob；`verify` 仍 `ok` |

**性能实测**（决定批量上传方案）：

- 逐文件 `copyto`：~1.7 s/次 → 1.8 万文件要数小时（首次全量跑 5 分钟超时未完成，因此改为批量）。
- 批量 `rclone copy`：大文件 144.9 MiB / 44 s ≈ 3.3 MiB/s（仅 3 文件、并行未饱和）；小文件 200 个 / 37 s @ 16 路 ≈ **5.4 files/s**（8 路只有 3.3 files/s，16 路约翻倍，32 路无进一步收益）。

## 全量同步预估（**未直接全量上传**）

`okx-crawl/data` 全量 dry-run（只算哈希 + 探测远端，不写数据）：

```
files       18318
total       1677471883 B   (1.562 GiB)
unique_files 17683
unique_bytes 1668000083 B   (1.553 GiB)   ← 内容去重后
quota: used≈3 MB, projected≈1.56 GiB, threshold 5.00 GiB, alert=false
```

- **预估流量**：~1.55 GiB 上行（去重后；文件间重复仅 ~9.5 MiB）。首次全量后，日常增量只传改动文件，通常为 0～几十 MB。
- **预估耗时**：文件数主导（17637 个小文件 @ ~5.4 files/s ≈ 55 min，叠加 1.35 GiB parquet 的上行），**约 45–90 分钟**。随后 T1 每 30 分钟一次基本是 `unchanged`（热扫描 + 一次远端 blob 探测，秒级）。
- **配额余量**：全量后 Drive 占用约 1.56 GiB，为 5 GiB 阈值的 ~31%，15 GiB 盘余量充足；保留 7 个快照时因内容寻址，重复文件不额外占空间（只增 manifest 与真正变化的 blob）。
- 因为「耗时约一小时、且会写入真实远端」，按任务要求**没有在这里直接跑全量**；由操作者在合适窗口执行下方命令。

## 测试结果

- 相关套件：`test_drive_scheduler.py test_drive_phase2.py test_drive_creds.py test_vault_backup.py test_admin_drive.py test_config.py test_admin_app.py` → 全部通过（含 1 个既有 skip：OAuth 授权 URL 用例，本机缺 `requests`）。
- 全量 `pytest`（排除 6 个**既有** `requests` 导入失败模块后）：**479 passed, 1 skipped, 19 subtests passed**。
  排除的 6 个模块在 `pytest` **收集阶段**就因 `ModuleNotFoundError: No module named 'requests'` 中断（与本改动无关）：`test_bridge_executor.py`、`test_colab_auth.py`、`test_login_start.py`、`test_login_finish.py`、`test_remote_runner.py`、`test_run_remote.py`。本机确实未安装 `requests`（`python3 -c "import requests"` 失败）。
- 唯一失败项：`test_config.py::test_defaults_with_clean_env`——本机 `HOME=/home/collin` 但 passwd 家目录是 `/home/node`，清空 env 后 `Path.home()` 行为差异；Phase 1 报告已记录，**与本次改动无关**（未改该逻辑，且新增的两个访问器断言已通过）。
- `ruff check harness/ tests/` 通过；改动文件 `black` 已格式化。

## 如何验证（复现）

```bash
export PATH="$HOME/.local/bin:$PATH"
cd /home/collin/colab-lab

# 单元测试
python3 -m pytest tests/test_drive_phase2.py tests/test_drive_scheduler.py \
  tests/test_admin_drive.py tests/test_drive_creds.py tests/test_vault_backup.py -q

# 只看流量/配额（不写数据）
python3 harness/drive_scheduler.py --data-dir /home/collin/okx-crawl/data once --trigger t5 --dry-run

# 子集先跑通
python3 harness/drive_scheduler.py --data-dir /home/collin/okx/data \
  --include 'pine_libs/**' --include 'paper/**' --include 'validation/**' --include 'market/*.json' \
  once --trigger t5
python3 harness/drive_scheduler.py verify
python3 harness/drive_scheduler.py restore --to /tmp/p2-restore

# 全量（约 45–90 分钟；在合适窗口执行）
COLAB_LAB_DATA_DIR=/home/collin/okx-crawl/data \
  python3 harness/drive_scheduler.py --data-dir /home/collin/okx-crawl/data once --trigger t5

# 清理
python3 harness/drive_scheduler.py gc --keep 7 --prune-blobs
```

管理页：`python3 harness/admin_app.py --port 8765 --drive-data-dir /home/collin/okx-crawl/data` → “Drive” tab → “业务数据同步（Phase 2）”。

T1 cron（可选安装，设 `COLAB_LAB_DATA_DIR` 即带数据同步）：
```
PATH=/usr/local/bin:/usr/bin:/bin:/home/collin/.local/bin
COLAB_LAB_DATA_DIR=/home/collin/okx-crawl/data
*/30 * * * * /home/collin/colab-lab/harness/drive_scheduler_cron.sh \
  >> "$HOME/.local/state/colab-lab/drive-sync.log" 2>&1
```

## 设计取舍与遗留项

- **配额策略选了“默认拒绝写入”**：投影 > 5 GiB 抛 `QuotaAlert`、不写远端、状态记 `quota_alert`；`--allow-over-quota` 可越过但会持续标 `alert`。比“只告警”安全。
- **内容寻址使“快照=manifest”**：恢复必须先读 manifest 再按 blob 还原；旧式“快照目录里放原样文件”的 `_entry_remote` 回退仍保留，兼容 Phase 1 快照。
- **批量上传的并行度 16**：实测最佳；`UPLOAD_TIMEOUT_S=6h` 给首次全量留足时间。
- **Drive 回收站**：benchmark 产生的 ~147 MiB 被 `drive.file` scope 限制无法 `rclone cleanup`（`insufficientPermissions`），会在 Google 侧 30 天后自动清空；实盘 `used` 已回落到 ~3 MB。
- **`okx/data` 不单独同步**：是 `okx-crawl/data` 的子集，纳入主源范围即可，无需重复存。
- 未改 `scheduler.py` / `rotation_controller.py`；无 T3/T4；`rotation.json` 与租约调度行为不变。
- 本机缺 `requests`，Drive OAuth 的 `start/finish` 运行态仍需 `pip install requests`；既有 token 由 rclone 自刷新，同步链不依赖它。
