# 执行端装载证据落盘（EXECUTOR-EVIDENCE-PERSIST-20261214）

分支 `fix/executor-evidence-persist-20261214`（base `main` = `beta` = `2864fa7`）。
范围：只改装载器/模板的证据旁路，不改装载语义、不碰凭据、不部署。

## 1. 事故与根因

4883 只读核查发现，部署后回测**无法复验**“新租约用了哪些执行端单元”：

| 落盘物 | 现状（本 lane 前） | 问题 |
| --- | --- | --- |
| bootstrap stdout | `__EXECUTOR_UNITS__ {...}` | 只在 cell 输出里，租约侧无落盘 → 事后不可核 |
| `/work/.executor/executor.yaml` | 旧版 `install()` 写的配置副本 | **无任何读取方**，随控制面演进变 stale（无 `foresight` profile），却被当成“配置在读” |
| `/work/.executor/state.json` | 只有 profile/pi 版本、单元状态 | 没有配置读取路径，说不清 profile 从哪来 |

根因：证据只走 stdout；配置副本落在最容易被误读的文件名上，且没人读它。

## 2. 改动

`harness/executor_loader.py`

1. **证据落盘**：`install()` 把证据原子写到 `<state>/evidence.json`（与 `state.json`
   同目录，最小改动）。内容 = stdout `__EXECUTOR_UNITS__` 那行的 payload
   （`profile` + `units`）+ 装载现场：`config_path` / `config_source` /
   `config_sha256` / `config_origin` / `manifests[].via`（`embedded`|`file`）/
   `ts` + `ts_iso` / `cache_key` / `unit_count`。
2. **失败不阻断**：`_persist_evidence()` 兜住所有异常，只降级打印
   `__EXECUTOR_EVIDENCE__ {"ok": false, "error": ...}`；`state.json` 记
   `evidence_ok` / `evidence_error`。`_atomic_write_text()` 在 `os.replace`
   失败时清掉 `*.tmp`（原子语义不变）。
3. **stale 副本不再误导**：配置副本改名 `executor.snapshot.json` 并在证据里显式标注
   `config_snapshot_is_read_source: false`；旧 `<state>/executor.yaml` 副本被
   `drop_legacy_config_copy()` 删除，并记 `legacy_config_copy_removed`。
   三道防误删：读源同路径不动 / 目录须像装载器 state 目录（有 `state.json`、
   `units/` 或就是 `/work/.executor`）/ 内容须是配置 dump 形态。
4. `state.json` 新增 `config_path` / `config_source` / `evidence_path` / `evidence_ok`。

`harness/executor_lease.py` + `harness/colab_templates.py`

* 控制面把 `resolve_executor_config_path()` 的结果（`path` / `source`
  (`env`|`config-dir`|`image`|`image-fallback`) / 回退原因 / overlay 根）渲染成
  `EXECUTOR_CONFIG_ORIGIN` 随 bootstrap 下发，租约侧只把它写进证据，不参与解析。

### 为什么选择“删除旧副本”而不是“标注非读取源”

旧副本没有任何读取方（`_read()` 只解析 manifest 键；运行时配置在
`~/.config/colab-lab/executor/executor.yaml`，是另一个路径）。留在原文件名上
只能继续误导审计，标注也拦不住下一次 `cat`。所以：新名字（`*.snapshot.json`）
+ 证据里显式 `config_snapshot_is_read_source: false` 防将来，旧副本一次性清掉。

## 3. 回测（本机，离线）

```
新单测        17 passed   (tests/test_executor_evidence_persist_20261214.py)
executor 子集 639 passed / 31 subtests passed   (22 个 executor|bootstrap|lease 测试文件；改前基线 622/31)
全量          26 failed, 1995 passed, 8 skipped, 68 subtests passed
              → 25 项为容器既存环境缺失（google_auth_oauthlib / mcp_server_colab_exec /
                rclone 等），1 项 tests/test_cpu_runner.py 计时抖动，单跑 3/3 通过（19 passed）
              → 通过数 = 基线 1979 + 新增 17 − 抖动 1；executor 相关全绿
```

本地模拟一次 bootstrap 装载（`build_bootstrap` → exec 内嵌段 → `run_executor_units`，
installer 全部离线桩）：

```
EXECUTOR_CONFIG_ORIGIN = {'path': '.../executor.yaml', 'source': 'image'}
__EXECUTOR_EVIDENCE__ {"ok": true, "path": ".../simstate/evidence.json"}
__EXECUTOR_UNITS__ {"profile": "default", "units": [pi, pi-acp-pkg]}
落盘: evidence.json (1943B) / executor.snapshot.json / state.json / units/*.sha256
evidence.json: profile=default, config_path=.../executor.yaml, config_source=image,
               config_sha256=ba535f2d…, ts=1797245584, ts_iso=2026-12-14T10:53:04Z,
               manifests=[{agents/pi.json, embedded}, {artifacts/pi-acp-pkg.json, embedded}]
```

旧副本清理演示（复刻 4883 现场：stale `executor.yaml` + 旧 `state.json`）：

```
before: ['executor.yaml', 'state.json']
after : ['cache', 'evidence.json', 'executor.snapshot.json', 'state.json', 'units']
legacy_config_copy_removed = True
```

## 4. 部署后怎么核

新租约落地后：

```bash
cat /work/.executor/evidence.json     # profile / units / config_path / ts
cat /work/.executor/state.json        # config_path / config_source / evidence_path / evidence_ok
```

* `evidence.json` 的 `profile` + `units` 必须与 cell 日志里 `__EXECUTOR_UNITS__` 那行**同源一致**；
* `config_path` / `config_source` 说明这条租约到底读的是镜像配置、运行时配置目录还是
  `COLAB_LEASE_EXECUTOR_CONFIG`（回退时是 `image-fallback` + 原因）；
* state 目录里**不再有** `executor.yaml`，只有明确标注非读取源的
  `executor.snapshot.json`。
