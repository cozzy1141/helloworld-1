# evidence.line 写失败 stdout 告警（2026-12-15，EVIDENCE-LINE-WARN-1948）

Branch: `fix/evidence-line-warn-20261215` (base colab-lab `beta@21f5519d9b7a1f794b799894e0009cf115808e73`)
Completion marker: `EVIDENCE-LINE-WARN-1948-DONE`

## 问题（5249 实证）

`harness/executor_loader.py::_persist_evidence_line` 写 `evidence.line` 失败时
只返回 `False`，`state.json` 里只有 `evidence_line_ok=false`，bootstrap stdout
无告警；与 `evidence.json` 写失败有 `__EXECUTOR_EVIDENCE__` 告警行不一致。

## 修复

- `_persist_evidence_line(path, line, *, emit=print) -> tuple[bool, str]`，
  与 `_persist_evidence` 同形：成功 `(True, "")` 不发告警不冲淡既有成功行；
  失败发一条 `__EXECUTOR_EVIDENCE__ {"ok": false, "path": ..., "file":
  "evidence.line", "error": ...}` 后返回 `(False, error)`，emit 自身坏掉
  （断管）也不冒泡、不阻断 bootstrap。
- payload 边界：只带 `ok/path/file/error` 四键，`error` 与 evidence.json
  一样截断 180 字，绝不回显原始证据行内容（单元名/sha/哨兵串）。
- `install()` 把 `evidence_line_error` 落 `state.json`（仅失败时，与
  `evidence_error` 同模式），并回在 install 结果里；原始
  `__EXECUTOR_UNITS__=...` 行照常恰一行输出。
- `docs/EXECUTOR.md` §9 补该告警语义。

## 测试（新增 `tests/test_executor_evidence_line_warn_20261215.py`，8 例）

- 直调成功无告警、文件内容为行+换行；直调失败告警四键边界 + 180 字截断 +
  原始行哨兵/sha 不泄漏；emit 断管不冒泡。
- install 级 line 写失败：不阻断、原始行恰一行、`evidence.json` 仍成功可复验、
  state 留痕、旧 `evidence.line` 原样保留；成功时无 line 告警且 state 无
  error 键；双写失败时两条告警可由 path/file 区分。
- bootstrap 级：`executor_lease.build_bootstrap` 内嵌 loader 执行时，line
  写失败同出原始行与告警行，state/result 同步留痕。

结果：新增 8 passed；相关集
`test_executor_evidence_line_warn/persist/units_line/runtime_config/yaml_packaging/loader_phase1/units_phase5`
79 passed；额外 `test_codex_bootstrap_install` + `test_foresight_mcp_executor`
17 passed。

## 新问题

- tree:0 / blob:none 单分支 clone 的 checkout promisor 拉取经 cred broker
  报 HTTP 400 `expected 'packfile'`（首个 blob `52c5729...`），`git restore`
  亦超时；已 lane_notify seq2/seq3。绕行：`git clone --single-branch --branch
  beta`（无 `--no-filter`/`--unshallow`）在隔离目录成功 checkout
  `beta@21f5519`（约 15M）。代码修复与测试不受影响；建议 executor 背景侧
  后续核 broker 对 partial-clone promisor fetch 的支持。
