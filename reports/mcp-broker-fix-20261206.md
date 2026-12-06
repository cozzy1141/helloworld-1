# codeg-mcp broker 失效修复（2026-12-06）

分支：`fix/mcp-broker-sock-20261206`（branch-only，禁写 main、禁部署、禁重启容器）
远端：https://github.com/stickland1101/bridge
实际落点：hostname=`47c331fcc1c7`，backend/provider=`gptload`（PI_PROVIDER），model env=`stealth/tinsel-alpha`（PI_MODEL）——终稿复核时补正。

## 根因（主代理 2026-12-06 已实证）

codeg 已容器化（容器私有 `/tmp/codeg-delegation-8.sock`），relay 在宿主 `/tmp` 找不到该 UDS 而恒 ENOENT，broker 类 MCP 工具 100% 失败。

## 计划改动清单（骨架检查点）

- [ ] `deploy/codeg-mcp-workspace.py`：仿 `_strip_parent_pid` 新增 socket-path 改写（`/proc/<codeg-server host pid>/root` + 原路径，`CODEG_PROC_ROOT` 可覆盖默认 `/proc`）；两种 argv 形式都处理。
- [ ] 同文件退役死执行端工具：从 `WORKSPACE_TOOLS` 移除 `workspace_bash`/`workspace_sync`，`handle_workspace_tool` 对其返回 retired 错误；`workspace_write` 只写控制面本地、删 `push_file` rsync 推送；grep 确认后删除无用 `_sync/_rsync/_rsync_one/push_file/bridge_exec` 及 `EXECUTOR/BRIDGE_BIN`（有引用则保留函数断开调用并注明）。
- [ ] `deploy/docker/compose.control.yml`：mcp-relay volumes 增加 `/home/collin/{bridge,okx,newapi,one-agent}` rw 与 `/home/collin/.local/go:ro`；更新文件头 mcp-relay 注释（codeg 已容器化、经 `/proc/<宿主pid>/root` 改写、长期共享卷方案）。

## 测试（待填真实输出）

- [ ] `python3 -m py_compile deploy/codeg-mcp-workspace.py`
- [ ] 新增单测（`deploy/` 下）：伪造 proc 树覆盖四例 + tools 列表不再含 `workspace_bash`/`workspace_sync` 断言，真实运行全绿。

## 合并后部署步骤（供监督执行，本任务不执行）

1. 合 main（FF/合并 `fix/mcp-broker-sock-20261206`）；
2. 控制面 checkout 同步；
3. `touch ~/.local/state/bridge/workspace-mcp.reload`；
4. compose 重建 `bridge-mcp-relay`；
5. 第 6 步复验：新开 pi 会话实测 `check_user_feedback`/`get_session_info`/`workspace_write`。

## 进展

- Gate0：`git ls-remote https://github.com/stickland1101/bridge refs/heads/main` rc=0（7b4adb2）。
- 2026-12-06 骨架检查点（本文件）。
