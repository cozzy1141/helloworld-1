# one-agent Pyodide 复验报告

- 分支：`verify/oa-pyodide-reverify-20261204`
- 目标提交：`b81e67fb54bf586ce4f008dacc956d2bc45075b6`（当前 `main`）
- 复验时间：2026-12-04
- 结论：`PARTIAL`

## Gate0

Gate0 未通过，因此按要求停止复验，未启动真浏览器、未运行 `agent-browser`、未修改 `main`、未部署。

| 检查 | 结果 | 证据 |
|---|---|---|
| 创建 `~/.config/git` | PASS | 目录创建命令执行成功 |
| 从 `/work/credstage/.config/git/credentials` 复制凭据 | FAIL | 源文件不存在：`cp: cannot stat '/work/credstage/.config/git/credentials': No such file or directory` |
| 凭据权限 0600 | NOT ACCEPTED | 目标路径当时权限显示为 `600`，但由于源文件不存在，不能视为完成了要求的复制 |
| 显式远端 `https://github.com/stickland1101/one-agent.git` 执行 `git ls-remote` | PASS | 返回码 `0`，读取到 `292` 行 refs |

远端检查使用了任务指定的显式 URL，没有从租约文件推断远端。由于凭据复制失败，Gate0 按整体失败处理。

## Pyodide 重测项

| 项目 | 结果 | 证据 |
|---|---|---|
| 首轮执行：`print` 与 `import` | BLOCKED | Gate0 失败后按要求停止，未启动浏览器 |
| 刷新后文件 IO：写文件 → 刷新 → 读回 | BLOCKED | Gate0 失败后按要求停止，未启动浏览器 |
| 异常面：抛错后界面可恢复 | BLOCKED | Gate0 失败后按要求停止，未启动浏览器 |
| 硬超时：死循环终止且可继续会话 | BLOCKED | Gate0 失败后按要求停止，未启动浏览器 |

无浏览器截图或 console 证据，因为 Gate0 失败时不应继续执行浏览器复验。

## 克隆记录

已在独占目录执行：

```text
git clone --filter=tree:0 --sparse https://github.com/stickland1101/one-agent.git <独占目录>
git sparse-checkout set reports
```

克隆初始 `main` HEAD 为 `b81e67fb54bf586ce4f008dacc956d2bc45075b6`，报告写入本分支。后续推送与远端回读自证取决于远端接受推送；本报告的 Gate0 缺口仍然成立。

OA-PYODIDE-REVERIFY-PARTIAL（缺口：`/work/credstage/.config/git/credentials` 不存在，凭据复制未完成；因此未执行浏览器复验，四项均 BLOCKED。）
