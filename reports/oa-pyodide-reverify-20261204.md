# one-agent Pyodide 复验报告

- 分支：`verify/oa-pyodide-reverify-20261204`
- 基线：`main` / `b81e67fb54bf586ce4f008dacc956d2bc45075b6`
- 复验时间：2026-12-04
- 浏览器：真实 Chromium（`HeadlessChrome/158.0.0.0`），通过 `agent-browser`
- 站点：本地 Wrangler Worker，真实同源 `/proxy/pyodide/v314.0.7/full/` 供给链
- 结论：`PARTIAL`（3 项 PASS，1 项 FAIL）

## Gate0

Gate0 已通过。优先凭据源 `/work/credstage/.config/git/credentials` 存在并成功复制到 `~/.config/git/credentials`，目标权限为 `0600`。随后对任务指定的显式远端执行：

```text
git ls-remote https://github.com/stickland1101/one-agent.git
rc=0
refs read=294
```

远端地址直接使用任务指定 URL，没有从租约文件推断。

## 复验结果

| 项目 | 结果 | 实测证据 |
|---|---|---|
| 首轮执行：`print` 与 `import` | **PASS** | 终端执行 `import math; print('OA_FIRST', math.isqrt(1764))`，显示 `OA_FIRST 42`，随后 `exit 0`。截图：[01-first-execution.png](oa-pyodide-reverify-20261204-evidence/01-first-execution.png) |
| 刷新后文件 IO：写入 → 刷新 → 读取 | **FAIL** | 刷新前执行 `open('/tmp/oa-refresh.txt','w').write('OA_REFRESH_42')` 显示 `WRITE_OK`、`exit 0`；刷新页面后读取同一路径返回真实 `FileNotFoundError: [Errno 44] No such file or directory`、`exit 1`。截图：[02-fileio-write.png](oa-pyodide-reverify-20261204-evidence/02-fileio-write.png)、[02-fileio-after-refresh-read-fail.png](oa-pyodide-reverify-20261204-evidence/02-fileio-after-refresh-read-fail.png) |
| 异常面：抛错后界面恢复 | **PASS** | 执行 `raise ValueError('OA_UI_BOOM')` 显示完整 traceback 与 `ValueError: OA_UI_BOOM`、`exit 1`；同一界面随后执行 `print('OA_RECOVERED')` 显示 `OA_RECOVERED`、`exit 0`。截图：[03-error-recovery.png](oa-pyodide-reverify-20261204-evidence/03-error-recovery.png) |
| 硬超时：死循环终止且可继续会话 | **PASS** | 真实浏览器 harness 在同源 Worker 后端运行 `while True: pass`，`timeoutMs=1500` 返回 `timedOut=true`、`exitCode=null`、`ETIMEOUT`，实测 `elapsedMs=1502`，且 `readyAfterKill=false`；随后重新启动运行时并执行 `print('recovered')` 返回 `exitCode=0`。截图：[04-timeout-harness.png](oa-pyodide-reverify-20261204-evidence/04-timeout-harness.png)，结构化结果：[harness-run.json](oa-pyodide-reverify-20261204-evidence/harness-run.json) |

## Console 与页面错误

本轮 `agent-browser console` 和页面错误采集没有报告 console 消息或 page error。原始记录见：[console.txt](oa-pyodide-reverify-20261204-evidence/console.txt)。

硬超时 harness 还验证了同源响应 CSP 含 `worker-src blob:` 和 `'wasm-unsafe-eval'`，并验证异常、未知模块错误可见：未知模块返回 `ModuleNotFoundError`，不是静默成功。

## 结论与缺口

Pyodide 首轮执行、异常后恢复、Worker 硬超时终止及终止后继续会话均复验通过。刷新后的文件 IO 未通过：当前文件写入发生在 Pyodide Worker 内存文件系统中，页面刷新会重建 Worker，原文件不会被保留；该项应继续作为 FAIL 处理。

本轮只更新验证分支上的报告和证据，不修改 `main`，不部署。

OA-PYODIDE-REVERIFY-PARTIAL（刷新后文件 IO FAIL；其余三项 PASS。）
