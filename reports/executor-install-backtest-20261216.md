# 执行端安装控制回测重派（2026-12-16）

- Lane: `lane-execinst0604`
- Branch: `fix/executor-install-backtest-20261216`
- Base: `beta` @ `8a2006bdecbe4ab71a77e5963df431bb153fd638`
- Marker: `EXECUTOR-INSTALL-BACKTEST-0604-DONE`
- 结论：**beta 代码与单测通过；本租约的原始 `__EXECUTOR_UNITS__=` 行未实证（部署缺口），不假报成功。**

## Gate0 / 隔离

- 本 shell：`hostname=a2c4a65829bb`，`/work` 存在，`/` 可用约 108G（>=20G）。
- 正向落点核验：`ps` 可见 Colab runtime（`docker-init -- /datalab/run.sh`、jupyter-server、kernel_manager_proxy
  `172.28.0.12`），不是仅凭 12-hex hostname 判断。
- MCP 的 `workspace_info.control_host=hcss-ecs-47d5` 是控制面字段，不代表本 shell 的 hostname；
  本 shell hostname 不同于该值且 `/work` 存在，Gate0 通过。未对控制面做写入。
- 隔离目录：`/work/execinst0604-20261215T221744Z-18644`；临时/日志在 `/tmp/lane-execinst0604/`。
- 克隆走 capability broker data-plane（`cred-git-helper` 提供凭据），未匿名克隆、未打印 token；
  `git ls-remote` 复核 beta head = `8a2006b...`，与基线一致。

## beta 中的 units 证据行路径

- `harness/executor_loader.py`
  - `EVIDENCE_MARKER = "__EXECUTOR_UNITS__"`、`EVIDENCE_LINE_FILE_NAME = "evidence.line"`。
  - `units_evidence_payload()` 生成含 `profile`、`source`、`source_kind`、`config_source`、
    `config_path`、`units`、`unit_count`、`unit_names` 的 payload；fallback 时带 `fallback` 且
    `source_kind=fallback`。
  - `install()` 在装载后构造 `__EXECUTOR_UNITS__=<json>`，调用 `_persist_evidence_line()` 原子写入
    `evidence.line`，并把同一行写入 `evidence.json["evidence_line"]`；`state.json` 记录
    `evidence_line_path` / `evidence_line_ok`（失败时附 `evidence_line_error`，不阻断 bootstrap）。
  - `evidence.json` 还包含 `evidence_line_path` / `legacy_config_copy_removed` 等现场字段。
- `harness/executor_lease.py` 的 `build_bootstrap()` 通过 `Path(executor_loader.__file__)` 把 loader
  源码嵌入 bootstrap（beta 约 2264 行），所以**控制面实际 import 的 loader 必须是含 703a323 的版本**，
  否则新租约会静默回到旧 schema。

## 单测覆盖 / 结果

原有覆盖：

- `tests/test_executor_units_line_20261215.py`：image/default、运行时勾选 claude、非法运行时配置
  image-fallback 三个场景。
- `tests/test_executor_evidence_line_warn_20261215.py`：`evidence.line` 写失败告警、原始行仍输出、
  bootstrap 内嵌 loader 同路径告警。

本 lane 补了一个成功路径回归测试：

- `tests/test_executor_units_line_20261215.py::test_bootstrap_success_persists_raw_units_line_sibling`
  - 从真实 `build_bootstrap()` 生成脚本并执行成功路径（不是只直调 loader）。
  - 断言：恰一行 `__EXECUTOR_UNITS__=`；`evidence.line` 内容等于该行 + 换行；
    `evidence.json["evidence_line"]` 同源；`state.json["evidence_line_ok"] is True`；
    `fatal=[]`。
  - 目的：防止“loader 单测过、bootstrap 仍嵌旧 loader”的部署回归。

命令与结果：

```text
pytest -q \
  tests/test_executor_units_line_20261215.py \
  tests/test_executor_evidence_line_warn_20261215.py \
  tests/test_executor_evidence_persist_20261214.py \
  tests/test_executor_runtime_config_20261214.py \
  tests/test_executor_yaml_packaging_20261212.py \
  tests/test_executor_loader_phase1_20261212.py \
  tests/test_executor_units_phase5_20261212.py \
  tests/test_foresight_mcp_executor_20261214.py
```

**90 passed**（新增测试前同组 89 passed）。

## 本租约实证（只列字段名/有无，不列密钥）

现场：`/work/.executor/`，证据时间 `2026-12-15T21:33:25Z`。

- `evidence.line`：**不存在**。
- `evidence.json`：存在；字段 `marker` 的值是 `__EXECUTOR_UNITS__`，`unit_count=2`、
  `profile=default`、`config_source=image`、`config_path=/app/executor.yaml`；units 为
  `pi`（agent）与 `pi-acp-pkg`（artifact），`status=ok`、`required=true`、`fatal=[]`。
- `evidence.json` **没有** `evidence_line`、`evidence_line_path`、`unit_names` 字段。
- `state.json`：`evidence_ok=true`、`evidence_path=/work/.executor/evidence.json`、`fatal=[]`；
  **没有** `evidence_line_ok`、`evidence_line_path`、`evidence_line_error` 字段。
- `evidence.json["marker"]` 只是 JSON 字段，不等于原始 stdout 行；`evidence_ok=true` 只证明
  `evidence.json` 落盘成功，不能证明 `evidence.line` 存在。
- 该租约没有保留 cell stdout，租约侧无法回看原始行；因此只能判定“未实证”，不能判 PASS。

结论：**本租约实际执行的 loader 是 703a323 之前的 schema**。证据时间晚于 703a323 合并 beta
（`dab7ddf`，2026-12-15T04:04Z），所以不是“租约早于补丁”能解释的；指向控制面实际执行的代码/嵌入
loader 与 beta 不一致。

## 根因 / 缺口

- beta `8a2006b` 的代码和新增/既有单测均通过；未发现 beta 侧代码缺陷，不需要额外改 loader。
- 控制面可见的 `/home/collin/colab-lab` 检出的 `.git/HEAD` 是
  `refs/heads/colab-lab-backup-20261207-local`；该树没有 `harness/executor_loader.py`，
  `harness/executor_lease.py` 也没有 `executor_loader` import（`build_bootstrap` 仍是旧内联架构，
  约 921 行），且没有 `EVIDENCE_LINE_FILE_NAME` / `__EXECUTOR_UNITS__`。
  这条路径可能是备份 checkout，不一定等于 live 进程代码；主会话必须按进程实际 `__file__` 确认。
  但无论 live 路径在哪，本租约的旧 schema 已证明生成它的 bootstrap 没有 703a323 的 line 代码。
- 本 lane 没有控制面写/重启权限，未改控制面，也未重启任何服务。

## 待主会话执行的精确步骤（UI 勾选 → 新租约端到端）

1. 在控制面 live 进程内确认实际代码路径，而不是只看 `/home/collin/colab-lab`：
   `readlink /proc/<pid>/cwd`，并在同一 venv/容器执行
   `python3 -c 'import executor_lease, executor_loader; print(executor_lease.__file__); print(executor_loader.__file__)'`。
2. 把 live 代码同步到 beta `8a2006b`（或至少 cherry-pick `703a323`），确保
   `harness/executor_loader.py` 与 `harness/executor_lease.py` 同目录可 import；重启 dash/admin
   及负责 bootstrap 的 worker，确保下一次租约重新生成 bootstrap。
3. 控制面预检（不创建租约、不输出 token）：
   `python3 -c 'import executor_loader as e; assert e.EVIDENCE_LINE_FILE_NAME=="evidence.line"; assert e.EVIDENCE_MARKER=="__EXECUTOR_UNITS__"; print("loader-ok")'`。
   另可调用 `build_bootstrap()` 后检查生成文本含 `EVIDENCE_LINE_FILE_NAME` / `__EXECUTOR_UNITS__`。
4. UI 勾选：在 dash agent 配置中勾选一个可验证单元（如 claude）并保存；确认运行时
   `executor.yaml` 原子写入且生成备份；再测试删除运行时文件后回到内置默认配置。
5. 新建一个**新租约**（不要复用旧租约）；等 bootstrap 完成后在租约侧执行：
   ```bash
   ls -l /work/.executor/evidence.line
   grep -c '^__EXECUTOR_UNITS__=' /work/.executor/evidence.line   # 期望 1
   python3 - <<'PY'
   import json, pathlib
   doc = json.loads(pathlib.Path('/work/.executor/evidence.json').read_text())
   st = json.loads(pathlib.Path('/work/.executor/state.json').read_text())
   print('marker=', doc.get('marker'))
   print('has_evidence_line=', 'evidence_line' in doc)
   print('unit_names=', doc.get('unit_names'))
   print('state_line_ok=', st.get('evidence_line_ok'))
   print('payload_keys=', sorted(json.loads(doc['evidence_line'].split('=',1)[1]).keys()))
   PY
   ```
6. 勾选场景期望：`source=config-dir`、`source_kind=runtime`、`unit_names` 含所选单元、`fatal=[]`；
   `evidence.line` 内容与 `evidence.json["evidence_line"]` 同源，`state.json["evidence_line_ok"]=true`。
7. 再新建租约测试“删除运行时文件 → 内置默认”：期望 `source=image`、`source_kind=image`、
   所选单元不再出现；如再做非法 YAML 场景，期望 `source=image-fallback`、`source_kind=fallback`、
   租约仍可装载且 `fatal=[]`。
8. 把新租约的原始行（或仅字段名+脱敏后的结构）附到结算报告；不要把 token/凭据写入报告。

## 新问题

1. **[BLOCKER] 补丁已合 beta，但新租约仍产出旧 schema**：`evidence.line` 缺失，
   `evidence.json`/`state.json` 没有 `evidence_line*` 字段。不是 beta 单测失败，而是 live
   bootstrap/loader 未同步到 703a323；需按上面的步骤部署并重启后重跑新租约。
2. **[PENDING] UI 勾选到新租约的端到端无法在租约侧完成**：租约侧没有 dash/控制面写权限，
   也没有 UI；上面已给出主会话可执行步骤，不能在本 lane 假报 UI 通过。
3. **[INFO] 控制面可见 checkout 是 backup 分支且缺 executor_loader.py**：主会话部署前必须先确认
   live 进程实际 import 路径，避免把备份树当成 live 代码。

## 验收对照

- 相关 pytest：**PASS（90 passed）**。
- 分支：`fix/executor-install-backtest-20261216`，仅推该分支；基线 beta 未直推。
- 证据行实证：**未通过/未实证**（原因见上），已在报告中明确标注。
- 待 UI 端到端步骤：已写明，等待主会话执行。

`EXECUTOR-INSTALL-BACKTEST-0604-DONE`
