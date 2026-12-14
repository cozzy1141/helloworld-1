# 执行端安装控制 · 生产实测复验（2026-12-15）

- lane：`executor-prod-verify-20261215`
- marker：`EXECUTOR-PROD-VERIFY-20261215-DONE`
- 分支：`fix/executor-prod-verify-20261215`（仅放本报告，不改任何代码/配置）
- 仓库：`colab-lab` @ `008a052458c166eb5f88e95bcf591dd14ae55fe5`（main）、`bridge` @ `6f9dc9a59abd2f020beef46e90dc216162fbd`（main），均在隔离目录 `/tmp/lane-executor-prod-verify-20261215/` clone（staged 凭据，经全局 `credential.helper=store --file=/work/gitcred-stage/.git-credentials` 引用，未读取内容）
- 边界：只读为主；未改生产配置、未重启容器、未碰凭据值。本租约容器内没有 docker / 控制面宿主机访问权限，因此需要控制面/UI 操作的项一律标 `BLOCKED-需主会话`，并给精确步骤。

## 0. Gate0（先过门）

| 检查 | 结果 |
| --- | --- |
| `hostname` | `b51f99380cf3`（12 位 hex，不单独判沙箱；非 `hcss-ecs-47d5`）✅ |
| `ls -ld /work` | `drwxr-xr-x 17 root root 4096 Dec 14 16:00 /work` 存在 ✅ |
| `pwd` | `/work/colab-lab` |
| `df -h /`（/work 同 overlay） | 108G，可用 **98G**（≥20G）✅ |
| 结论 | **PASS**（落租约宿主、有 /work、磁盘充足；非控制面） |

## 1. 逐项结论总览

| # | 未验项 | 结论 |
| --- | --- | --- |
| 1 | 本租约 bootstrap 证据与当前运行时配置一致 | **PASS**（生产租约实测，见 §2） |
| 2 | UI 勾选 agent + 导入 skill/mcp 地址保存 → 新租约 evidence 显示对应单元 | **BLOCKED-需主会话**（无控制面/UI 访问；代码与测试 PASS，见 §3/§5） |
| 3 | 取消勾选 → 回 default | **BLOCKED-需主会话**（需 UI 写生产运行时配置；代码/单测覆盖，见 §3） |
| 4 | 删运行时 executor.yaml → 回镜像默认 | **BLOCKED-需主会话**（生产删除动作不可执行）；**本租约实测已证镜像默认终态 + 代码路径/单测 PASS**（见 §2/§4） |
| 5 | 非法配置回退 + 日志 | **BLOCKED-需主会话**（生产控制面日志不可见）；**隔离实测已复现 ERROR 日志与回退 + 单测 PASS**（见 §5） |
| 6 | loader 回退路径代码与测试（非法配置 / 无运行时文件零回归） | **PASS**（`245 passed, 23 subtests passed`，见 §5） |

## 2. 本租约 bootstrap 证据 vs 当前运行时配置（PASS）

本租约 `/work/.executor/evidence.json`（2026-12-14T14:42:30Z，bootstrap 现场）：

```json
{
  "marker": "__EXECUTOR_UNITS__",
  "profile": "default",
  "config_source": "image",
  "config_path": "/app/executor.yaml",
  "config_origin": {"path": "/app/executor.yaml", "source": "image"},
  "config_sha256": "ba535f2da24659e99277cc1a456e2555f1218b6890f2a31ed79c154e0a2aa7c0",
  "default_profile": "default",
  "default_model": "pi/1.8.0",
  "manifest path / via": [
    {"key": "agents/pi.json", "via": "embedded"},
    {"key": "artifacts/pi-acp-pkg.json", "via": "embedded"}
  ],
  "units": [
    {"kind": "agent", "name": "pi", "status": "ok", "version": "1.8.0", "required": true},
    {"kind": "artifact", "name": "pi-acp-pkg", "status": "ok", "version": "1", "required": true}
  ],
  "unit_count": 2
}
```

交叉核对：

- `evidence.json` 的 `config_sha256` = `ba535f2d…a7c0`，与仓库 `colab-lab/executor.yaml` 实测 `sha256sum` **逐字节一致**，即镜像内默认配置 ≡ 本仓库 main 的 `executor.yaml`；
- `/work/.executor/state.json`：`config_source=image`、`config_path=/app/executor.yaml`、`fatal: []`、`evidence_ok: true`、`evidence_path=/work/.executor/evidence.json`、`profile=default`、`default_model=pi/1.8.0`，与 evidence 同源一致；
- 实际装载落地：`/usr/local/bin/pi --version` → `1.8.0`；`/work/.executor/units/pi.sha256` = `acc6226a…`、`pi-acp-pkg.sha256` = `a353fd72…`，与 evidence 中两单元 `sha256` 一致；
- 当前运行时配置源判定（只读观测）：`COLAB_LEASE_EXECUTOR_CONFIG` 未设；`COLAB_LAB_CONFIG` 未设（`HOME=/tmp`，`/tmp/.config/colab-lab/executor/` 不存在；`/root/.config/colab-lab/` 不存在；本租约容器内无 `/home/bridge/.config/colab-lab-executor` 挂载——那是 bridge-dash 侧路径）。按 `resolve_executor_config_path()` 规则（`COLAB_LEASE_EXECUTOR_CONFIG` > `~/.config/colab-lab/executor/executor.yaml` > 镜像 `/app/executor.yaml`）解析结果 = `image`，与 evidence 的 `config_origin.source=image` **一致**。

> 说明：控制面宿主机（`~/.config/colab-lab/executor/`）不在本租约容器可见范围内（无 docker、无宿主机 shell），本项按"本租约 bootstrap 证据 ↔ 本租约可见的运行时配置输入"核对；证据中 `config_origin.source=image` 表明该次 bootstrap 时控制面未解析到运行时文件（即当时无运行时 `executor.yaml` 或已删除）。控制面宿主机目录本体的列举需主会话执行，见 §6。

## 3. 需要 UI / 控制面操作的项（BLOCKED-需主会话）

以下三项**未在生产执行**，不假装通过：

1. **UI 勾选 agent + 导入 skill/mcp 地址保存 → 新租约 evidence 显示对应单元**：BLOCKED-需主会话。
2. **UI 取消勾选 → 回 default**：BLOCKED-需主会话。
3. **非法配置回退 + 控制面日志**：BLOCKED-需主会话（生产 `executor_config_invalid` 日志需在控制面容器/宿主机日志里 grep）。

已可引用的代码/测试证据（不替代生产实测）：

- `bridge` 仓库 UI 与服务端实现已合入 main：`internal/dash/executor_install.go`、`executor_install_save.go`、`executor_install_import.go`、`page.go`、`cmd/bridge/dash.go`（`BRIDGE_EXECUTOR_CONFIG_DIR`，默认 `/home/bridge/.config/colab-lab-executor`）；`reports/bridge-executor-ui-20261214.md`、`docs/executor-import-verify-20261214.md` 记录隔离环境真实导入（skill/mcp URL）与勾选落盘结果；
- 本租约无 Go 工具链（`which go` 退出 1），未在本机重跑 bridge 的 `go test`。

## 4. loader 回退路径代码核对（PASS）

对照 `docs/EXECUTOR.md §11` 契约，逐条在代码中定位：

| 契约 | 代码位置 | 核对 |
| --- | --- | --- |
| 优先级 env > config-dir > image；env 路径不存在记 warning 回退下一级 | `harness/executor_lease.py:153-170` `resolve_executor_config_path()` | ✅ `executor_config_missing ... source=env` warning；`config-dir` 指 `~/.config/colab-lab/executor/`（`runtime_executor_config()`，非配置根旧布局） |
| 专用子目录路径与 overlay 根 | `harness/executor_loader.py:30-37`（`DEFAULT_RUNTIME_SUBDIR="executor"`、`DEFAULT_OVERLAY_DIR_NAME="manifests"`）、`executor_lease.py:130-150` | ✅ |
| 每次 bootstrap 重新读盘、无进程级缓存 | `executor_lease.py:1394-1468` `_executor_bundle()`，被 `_executor_render_values()`/`build_bootstrap()` 调用 | ✅ 无 lru_cache / 无模块级缓存 |
| 非法运行时配置（解析失败 / profile 不存在 / 凭据字段 / overlay 坏）→ ERROR 日志 + 回退镜像配置 + 关闭 overlay | `executor_lease.py:1414-1443` `except (OSError, ValueError)` → `logger.error("executor_config_invalid path=… source=… reason=…; 回退镜像配置 …（overlay 关闭）")` → `_read_executor_bundle(image_config, default_executor_manifest_root(), None)`；`source == "image"` 时仍抛错 | ✅ |
| 成功解析打 `executor_config_resolved path=… source=env|config-dir|image manifests=… overlay=…` | `executor_lease.py:1444-1450` | ✅ |
| 配置实际读取源随 bootstrap 下发并落 evidence（回退时 `image-fallback`） | `executor_lease.py:1453-1468`（`origin`）、`_executor_render_values()` 的 `EXECUTOR_CONFIG_ORIGIN` | ✅ |
| 旧布局 `~/.config/colab-lab/executor.yaml` 不再读取（等同无运行时文件） | `resolve_executor_config_path()` 只查 `runtime_executor_config()`（专用子目录）；`tests/test_executor_runtime_config_20261214.py::test_legacy_root_layout_is_ignored` | ✅ |
| 禁凭据对运行时配置/overlay 同样生效 | `harness/executor_loader.py` `ConfigError` + 凭据字段/URL userinfo 校验（`_SECRET_KEY_RE`/`_URL_SECRET_RE`），`collect_manifest_files()` 读取 overlay 时校验 | ✅ |

## 5. 测试与隔离实测数字（PASS）

在本租约隔离 clone 中运行（`python3 -m pytest -q`，Python 3.13.18 / pytest 9.2.0）：

| 测试文件 | 结果 |
| --- | --- |
| `tests/test_executor_runtime_config_20261214.py` | **17 passed**（含 `test_priority_image_when_nothing_runtime`、`test_priority_config_dir_over_image`、`test_priority_env_over_config_dir`、`test_missing_env_path_falls_back_without_breaking_lease`、`test_legacy_root_layout_is_ignored`、`test_overlay_overrides_manifest_without_touching_image`、`test_overlay_adds_new_unit_referenced_by_runtime_profile`、`test_unparsable_runtime_config_falls_back`、`test_missing_profile_reference_falls_back`、`test_secret_field_in_runtime_config_rejected_and_falls_back`、`test_secret_field_in_overlay_manifest_rejected_and_overlay_disabled`、`test_no_runtime_file_matches_image_bundle`、`test_edit_takes_effect_on_next_bootstrap_without_restart` 等） |
| `tests/test_executor_evidence_persist_20261214.py` | **17 passed**（含 `test_evidence_includes_fallback_and_overlay_origin`、`test_bootstrap_carries_config_origin_and_renders_without_placeholders`、`test_bootstrap_simulated_load_persists_matching_evidence` 等） |
| `tests/test_executor_yaml_packaging_20261212.py` | **8 passed** |
| `tests/test_executor_loader_phase1_20261212.py` | **8 passed** |
| `tests/test_executor_units_phase5_20261212.py` + `tests/test_foresight_mcp_executor_20261214.py` | **28 passed** |
| `tests/test_executor_lease.py` | **167 passed, 23 subtests passed** |
| 合计 | **245 passed, 23 subtests passed** |

隔离实测（`/tmp/lane-executor-prod-verify-20261215/sim-9f3a`、`sim-b`，`COLAB_LAB_CONFIG` 指向隔离目录，不碰生产）：

| 场景 | 结果 |
| --- | --- |
| A 无运行时文件 | `resolve → image`；origin `{"path": ".../executor.yaml", "source": "image"}`；`executor_config_resolved ... source=image ... overlay=-`；manifests = 镜像 8 项 |
| B 运行时配置选 `agents` + overlay 新增 mcp/skill | `resolve → config-dir`；origin `source=config-dir`、`overlay_root=.../executor/manifests`；overlay `files: ['mcp/my-imported/server.json']`、`dirs: ['skills/my-imported']`；离线 loader CLI `--profile agents` 列出单元 `pi(agent), claude(agent), com.example/my-imported(mcp), my-imported(skill), pi-acp-pkg(artifact)` |
| C 运行时 YAML 不可解析 | `ERROR executor_config_invalid path=.../executor/executor.yaml source=config-dir reason=ConfigError: YAML/JSON 解析失败: ...; 回退镜像配置 ...（overlay 关闭）`；origin `source=image-fallback` 带 `fallback{path,source,reason}`；manifests 回镜像 8 项、overlay 关闭 |
| D overlay manifest 含凭据字段 | `ERROR executor_config_invalid ... reason=ConfigError: mcp/bad/server.json.token 不允许出现凭据字段; 回退镜像配置 ...（overlay 关闭）`；origin `image-fallback` |
| E `default_profile` 指向不存在 profile | `ERROR executor_config_invalid ... reason=ConfigError: default_profile 'nope' 不在 profiles 中; 回退镜像配置 ...（overlay 关闭）`；origin `image-fallback` |
| F `COLAB_LEASE_EXECUTOR_CONFIG` 优先级 | 指向存在的 env 文件 → `resolve → (env-executor.yaml, env)`；指向不存在路径 → `WARNING executor_config_missing path=... source=env; 回退下一优先级` 后 `resolve → (…/executor/executor.yaml, config-dir)` |

## 6. 缺口与主会话精确步骤（解锁 BLOCKED 项）

在控制面宿主机（`hcss-ecs-47d5`）执行；只读核对 + 必要的 UI 操作，**不要读/改凭据值**。

1. **确认契约目录与 bridge-dash 挂载（只读）**

```bash
C=${COLAB_LAB_CONFIG:-$HOME/.config/colab-lab}
ls -l "$C/executor/executor.yaml" "$C/executor/manifests" 2>&1
ls -l "$C/executor.yaml" "$C/executor-manifests" 2>&1 | tail -2   # 期望不存在（旧布局）
docker exec <bridge-dash-container> sh -lc 'echo "$BRIDGE_EXECUTOR_CONFIG_DIR"; ls -l "$BRIDGE_EXECUTOR_CONFIG_DIR/executor.yaml" 2>&1'
docker exec <colab-lab-container> ls -l /home/colab/.config/colab-lab/executor/executor.yaml 2>&1
```

2. **UI 勾选 agent + 导入 skill/mcp 并保存 → 起新租约验证 evidence**

- 打开 bridge-dash（4948）→「执行端安装」页（仅 admin 可见）：在目标 profile（如 `default`）勾选 `claude`（或 `qoder`/`codex`），用导入表单贴真实 skill/mcp 单文件 https 地址（如 `https://raw.githubusercontent.com/anthropics/skills/main/skills/pdf/SKILL.md`、`https://raw.githubusercontent.com/microsoft/playwright-mcp/main/server.json`），保存；
- 控制面日志应出现（每次 bootstrap 一行）：`executor_config_resolved path=$C/executor/executor.yaml source=config-dir manifests=... overlay=$C/executor/manifests`；
- 让控制面起一条**新租约**（新 Colab 会话认领）后，在新租约容器内只读核对：
  `cat /work/.executor/evidence.json`（或 `state.json`）
  - 期望 `config_source=config-dir`、`config_origin.source=config-dir`、`config_origin.overlay_root=<...>/executor/manifests`；`units` 含 `claude` 以及对应 `mcp` / `skill` 单元名且 `status=ok`；
  - stdout 证据行 `__EXECUTOR_UNITS__` 的 payload 应与 `evidence.json` 中 profile+units 同源一致（`evidence.json` 由同一 payload 落盘）。
- 若需 API 方式（替代页面点击）：`GET /api/executor/config` 读模型 → `POST /api/executor/config`（`{op:"save", expected:<version>, default_profile, profiles:{...}}`，带 `X-Bridge-Dash: 1`）→ `POST /api/executor/import`（`{kind,url,profile}`）；请求体结构见 `bridge/internal/dash/page.go` 与 `docs/executor-import-verify-20261214.md`。

3. **取消勾选 → 回 default**

- 在同一页面取消勾选 `claude`（及导入的 skill/mcp 单元）保存（或改 `default_profile: default`），起新租约；
- 新租约 `evidence.json` 期望 `profile=default`、`units=[pi, pi-acp-pkg]`，导入单元不再出现；stdout `__EXECUTOR_UNITS__` 同步一致。

4. **删运行时 `executor.yaml` → 回镜像默认**

```bash
C=${COLAB_LAB_CONFIG:-$HOME/.config/colab-lab}
mv "$C/executor/executor.yaml" "$C/executor/executor.yaml.verify-bak"   # 或按契约 rm；manifests 可一并移走
```

- 起新租约：`evidence.json` 期望 `config_source=image`、`config_origin.path=<镜像 /app/executor.yaml>`、`config_origin.source=image`、`overlay` 不出现在 origin、`units=[pi(1.8.0), pi-acp-pkg]`；控制面日志 `executor_config_resolved ... source=image ... overlay=-`；
- 复核顺序也可反向验证：先删后建。

5. **非法配置回退 + 日志**

- 在控制面宿主临时写入非法运行时配置（任选：坏 YAML、`default_profile` 指向不存在 profile、含 `token` 字段的 manifest），起新租约/触发 bootstrap：
  - 控制面日志期望 `ERROR executor_config_invalid path=$C/executor/executor.yaml source=config-dir reason=ConfigError: ...; 回退镜像配置 ...（overlay 关闭）`；
  - 新租约 `evidence.json` 期望 `config_origin.source=image-fallback`，并带 `fallback{path,source,reason}`，`units=[pi, pi-acp-pkg]`（镜像默认），overlay 未生效；
- 验证后恢复/删除临时非法文件，确认下一条新租约回到期望状态。

> 本轮未执行上述 2–5 的生产写入动作（原因：本租约容器无控制面/UI/docker 访问，且任务要求不改生产配置、不重启容器）。上述 1–5 完成后的证据（新租约 `evidence.json` 副本 + 控制面日志 grep 行）可回填本报告或新开复验。

## 7. 附：本次隔离环境与命令摘要

- 隔离目录：`/tmp/lane-executor-prod-verify-20261215/`（`colab-lab/`、`bridge/`、`sim.py`、`sim-9f3a/`、`sim-b/`，均带唯一后缀）
- clone：`git clone --depth 50 https://github.com/stickland1101/{colab-lab,bridge}.git`（凭据经全局 `credential.helper` 引用 staged 文件，未打印值）
- 报告分支：`fix/executor-prod-verify-20261215`（基于 main `008a052`，仅新增 `reports/executor-prod-verify-20261215.md`）
- 未执行：生产控制面/UI 操作、控制面日志读取、bridge `go test`（本机无 Go）
