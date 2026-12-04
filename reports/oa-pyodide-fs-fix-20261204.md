# one-agent Pyodide 文件系统持久化修复报告

- 分支：`fix/oa-pyodide-fs-persist-20261204`
- 修复提交：`e26c412264000c5758b9998b386f03b36b4430a0`
- 基线复验：`verify/oa-pyodide-reverify-20261204` @ `f1a3652`
- 浏览器：真实 Chromium `HeadlessChrome/158.0.0.0`，通过 `agent-browser`
- 站点：本地 Wrangler Worker，真实同源 `/proxy/pyodide/v314.0.7/full/` 供给链
- 结论：刷新后文件 IO 已修复，四项均 PASS

## Gate0

按任务指定口径完成：创建 `~/.config/git`，复制 `/work/credstage/.git-credentials` 到 `~/.config/git/credentials` 并设置 `0600`；使用显式远端 `https://github.com/stickland1101/one-agent.git` 执行 `timeout 60 git ls-remote ... HEAD`，返回 `rc=0`。凭据值未写入报告或证据。

## 修复内容

Worker 启动加载 Pyodide 后把 `/tmp` 挂载到 `IDBFS`，先执行 `syncfs(true)` 恢复浏览器持久层内容，再发送 `ready`。每次 Python 执行结束，包括 Python 异常和包加载失败，都执行 `syncfs(false)` 后再回传最终结果。硬超时和取消路径保留原有 terminate、结果和恢复语义，并在终止前尽力发送一次 `flush` 消息触发 `syncfs(false)`；CPU 密集代码可能来不及处理该消息，随后仍按原语义硬终止并在下一次调用重建 Worker。

改动集中在 [pyodide-worker.ts](../src/execution/pyodide-worker.ts)。定向测试的假运行时补充了 IDBFS 接口覆盖启动恢复和执行同步路径，见 [oa_pyodide_toolface_20261203.test.ts](../tests/oa_pyodide_toolface_20261203.test.ts)。

## 真实浏览器四项复验

测试页面使用同源静态 `harness.html` 入口，避免将 harness 模块交给 Wrangler 资产回退；代码通过同源 Worker 工厂运行真实 Pyodide，并在写入后执行真实页面 reload，再由新 Worker 读取同一路径。

| 项目 | 结果 | 实测结果 |
|---|---|---|
| 首轮执行 | **PASS** | `print('OA_FIRST', 42)` 返回 `exitCode=0`，stdout 为 `OA_FIRST 42` |
| 刷新后文件 IO | **PASS** | reload 前写入 `/tmp/oa-refresh.txt` 得到 `WRITE_OK`；reload 后新 Worker 读取得到 `OA_REFRESH_42`，`exitCode=0` |
| 异常恢复 | **PASS** | `ValueError: OA_UI_BOOM` 返回 `exitCode=1` 和 traceback；随后同一会话输出 `OA_RECOVERED`，`exitCode=0` |
| 硬超时及恢复 | **PASS** | `timeoutMs=1500` 的死循环在 `1501ms` 返回 `timedOut=true`、`exitCode=null`、`ETIMEOUT`，Worker 被终止；重新 boot 后输出 `recovered`，`exitCode=0` |

结构化四项结果：[browser-result.json](oa-pyodide-fs-fix-20261204-evidence/browser-result.json)。浏览器截图：[01-four-item-harness.png](oa-pyodide-fs-fix-20261204-evidence/01-four-item-harness.png)。此前 FAIL 的写入和刷新后 `FileNotFoundError` 证据仍保留在 [oa-pyodide-reverify-20261204-evidence](oa-pyodide-reverify-20261204-evidence/) 中，可与本轮刷新后 `OA_REFRESH_42` 对照。

## Console、页面错误与测试对账

本轮 `agent-browser console` 消息为空，页面错误为空，原始记录见 [console.json](oa-pyodide-fs-fix-20261204-evidence/console.json) 和 [errors.json](oa-pyodide-fs-fix-20261204-evidence/errors.json)。

项目类型检查均通过：`tsc -p tsconfig.app.json` 和 `tsc -p tsconfig.json` 均为 `rc=0`。全量套件结果为 `573 tests / 572 pass / 0 fail / 1 skipped`，与此前基线失败集 `{}` 对账后新增 FAIL 为 `0`；原始输出见 [full-suite.log](oa-pyodide-fs-fix-20261204-evidence/full-suite.log)。

## 推送自证

修复代码先提交并推送到指定分支；远端回读：

```text
refs/heads/fix/oa-pyodide-fs-persist-20261204
 e26c412264000c5758b9998b386f03b36b4430a0
```

本报告和证据随后追加提交并推送，最后再次以 `git ls-remote` 回读该分支，确认远端与本地提交一致。未写 `main`，未部署。

OA-PYODIDE-FIX-DONE
