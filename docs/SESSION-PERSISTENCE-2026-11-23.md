# 会话持久化分析（2026-11-23）

> 问题：「现在的会话能不能持久化，会不会丢失？」
> 结论按四层会话分别回答；最后给出已做的止损、代码修复与待办。

## 0. 结论

| 会话 | 持久化位置 | 重启后 | 会不会丢 |
|---|---|---|---|
| codeg 对话（`claude_code`，本对话） | `~/.claude/projects/<project>/<session-id>.jsonl`（正文）+ `~/.local/share/codeg/codeg.db`（元数据） | codeg/机器重启后可 `session/load` 回放 | 历史不丢；正在生成、尚未落盘的回合会丢 |
| Colab 上的 pi 会话 | 只在 Colab VM 的 `$PI_CODING_AGENT_SESSION_DIR/<file>.jsonl` | 进程重启/重开会新建空会话（路径映射 bug）；runtime 回收则文件消失 | **会丢**（见 §2） |
| admin 登录会话 | HMAC Cookie；密钥 `admin/secret` 在凭证库 | 不丢 | 4h 绝对 + 45min 空闲；登出/改口令全部失效 |
| Colab 租约 / runtime | `~/.config/colab-lab/state.json` | admin 重启会恢复租约 | 租约记录可恢复；runtime 本身随时可被回收 |

**一句话**：本对话是安全的；真正有风险的是跑在 Colab 上的 pi 会话，而且 2026-11-23 00:5x
实测到一个活会话在 10 分钟内被回收、控制面没有副本。

## 1. codeg 对话（`claude_code`）

- 进程链：`codeg-server → claude-agent-acp → bridge claude → claude`
- 正文：`~/.claude/projects/-home-collin-colab-lab/<session-id>.jsonl`，逐条追加
- 元数据：`codeg.db` 的 `conversation` 表（标题、`external_id`、`status`、`message_count`）；
  **没有消息正文表**，正文完全依赖上面那份 transcript
- 恢复路径：adapter 已按 `bridge/docs/codeg-old-session-restore.md` 去掉 v1 `resume`
  能力，强制 codeg 走 `session/load`（会回放历史）；补丁在
  `~/.codeg/npm-global/.../claude-agent-acp/dist/v1/acp-agent.js`
- 风险：删/坏 `~/.claude/projects` 或 `codeg.db` 即丢历史；两者目前都只有本地一份
  （`docs/BACKUP.md` 只备份凭证库）

## 2. Colab 上的 pi 会话（会丢）

### 2.1 现象

执行端（Colab）用 `PI_CODING_AGENT_SESSION_DIR=/tmp/.pi/agent/sessions` 启动 pi
（`bridge/internal/server/exec.go` 注入）。pi 的 `--session-dir` 语义是**精确目录**，
设置后直接写 `dir/<file>.jsonl`，不再按 cwd 分组
（`pi dist/core/session-manager.js`：`dir = sessionDir ? sessionDir : getDefaultSessionDir(cwd)`）。

但 shim 的 `sessionfile.RemotePathFrom` 仍会再拼一层 `EncodeCwd(cwd)`，于是：

```
pi 实际写入：/tmp/.pi/agent/sessions/2026-…_01a203bf….jsonl
shim 去查找：/tmp/.pi/agent/sessions/--work-bridge--/2026-…_01a203bf….jsonl
```

`prepareSession` / `finishSession` 的 pull 都落空，日志：

```
SESSION-PLAN kind=1 local=".../--home-collin-bridge--/2026-…01a203bf….jsonl" has_local=false
SESSION-PULL-SKIP remote file not found: /tmp/.pi/agent/sessions/--work-bridge--/2026-…01a203bf….jsonl
```

### 2.2 后果

- 进程活着：历史可用（在 Colab 的扁平文件里）
- 进程退出/被杀后重开：`RemoteArgv` 把 `--session` 改写成 `--work-bridge--/<file>`，
  pi 在该路径新建**只有 header 的空会话** → UI 显示「当前会话暂无消息」
- 正常结束：`finishSession` 仍按错误路径拉取，本地没有副本
- runtime 回收/重置：`/tmp`、`/work` 随 VM 消失；`docs/RUNTIME-LIFECYCLE-2026-11-22.md`
  已写明「`/work` 在同一个 runtime 内持久；runtime 换代仍会丢」
- 没有自动迁移：`docs/LEASE-ROTATION.md` 的 Phase 2（pi checkpoint + 冷恢复）未实现

### 2.3 已做的止损（2026-11-23）

- 把 Colab 上 4 个 pi 会话文件备份到
  `~/.local/state/colab-lab/backups/pi-colab-20261123-005832/`（740 KB，只读复制）
- 把出问题的会话文件放回控制面本地扁平路径
  `~/.pi/agent/sessions/<file>.jsonl`（sha256 与备份一致），下一次 attach 时
  `prepareSession` 会把本地副本推到远端，历史可续
- 备份命令（会话还活着时）：

  ```bash
  b=~/.local/state/colab-lab/backups/pi-colab-$(date +%Y%m%d-%H%M%S); mkdir -p "$b"
  bridge exec -backend colab -cwd /work -- tar -C /tmp/.pi/agent/sessions -cf - . \
    > "$b/sessions.tar" && tar -C "$b" -xf "$b/sessions.tar" && rm -f "$b/sessions.tar"
  ```

### 2.4 代码修复（已部署）

`bridge/internal/sessionfile/sessionfile.go` 的 `RemotePathFrom`：当
`--session` 已经是远端 sessions 根下的绝对路径（pi-acp 的 session-map 就是这样存的），
且本地没有副本时，保留原相对路径，不再拼 `EncodeCwd`。本地已有副本时保持原行为。

- 测试：`TestRemotePathKeepsExplicitRemotePath`、`TestRemotePathLocalFileUsesCwdEncoding`、
  `TestPrepareSessionPullsFlatRemoteLayout`（prepare/finish 端到端）
- bridge 全量 `go test ./...` 通过；提交 `8250621`
  （分支 `fix/sessionfile-explicit-remote-session-dir`）
- 已安装到 `~/.local/bin/bridge`：sha256
  `d386ae93007c91920c1ae0b60383facebcb410aeb49c5713e6f647a8d2a45d3e`；
  旧二进制备份在 `~/.local/bin/bridge.bak-sessionfix-20261123-0224`
- admin 已重启以刷新 `--bridge-bin` 的 sha：`/dl/bridge/d386…` 返回 200，
  旧 sha 返回 404；重启后 active 租约恢复成功（复用 runtime
  `m-s-usc1c1-6i7k6v5tt08a`，kernel 重建，状态仍 active）
- 回滚：`install -m 0755 ~/.local/bin/bridge.bak-sessionfix-20261123-0224 ~/.local/bin/bridge`
  并重启 admin

### 2.5 会话快照备份（已落地）

`harness/session_backup_cron.sh`，cron 每 30 分钟跑一次：

- **先拉 Colab**：lease 为 `active` 时，`bridge exec -backend colab` 把
  `/tmp/.pi/agent/sessions` 打包拉回，`rsync --update` 合并进本地
  `~/.pi/agent/sessions`（本地更新时不覆盖），并单独留
  `pi-colab-sessions.tar.gz`。这是 Colab 会话在 runtime 被回收前最后的兜底
- `~/.claude/projects`、`~/.pi/agent/sessions` 用
  `rsync -a --delete --link-dest=<上一份>` 做硬链接快照：未变化的文件不占额外
  空间；实测首份约 531 MB（apparent），第二份实际增量约 **5.5 MB**
- `codeg.db` 用 Python `sqlite3.Connection.backup()`（WAL 下也保证事务一致；
  本机没有 `sqlite3` CLI）
- 保留 24 份（`COLAB_LAB_SESSION_BACKUP_KEEP`），`latest` 符号链接指向最近一份
- 单份目录 0700、文件保留原 0600；`MANIFEST.txt` 含 codeg.db
  与 Colab tar 的 sha256/大小
- 回测：第二份硬链接 inode 相同（link count=2）、`pragma integrity_check=ok`、
  `conversation` 349 行、保留策略只删旧份且不删 `latest`；Colab 拉取实测
  4 个文件、合并后 `pi-sessions` 241 个文件；5 份快照实际磁盘 555 MB
- 边界：本机快照防误删/坏库/Colab 回收，不防磁盘故障；异地备份仍待做

## 3. admin 登录会话

- `Auth._secret()` 从凭证库 `admin/secret` 取密钥；`issue` 生成
  `<iat>.<exp>.<HMAC>`；`check` 校验签名、绝对过期、空闲时间
- 常量：`SESSION_TTL_S=4h`、`SESSION_IDLE_S=45min`（`harness/admin_app.py`）
- 重启：密钥在 `vault.json`，**admin 重启不掉登录**
- 吊销：登出/改口令会轮换 `admin/secret`，所有旧 Cookie（含续期副本）立即失效；
  `_revoked` 只是进程内加速缓存

## 4. Colab 租约 / runtime

- 租约记录原子写入 `~/.config/colab-lab/state.json`；admin 启动时 `restore()`：
  `starting` → `lost`，`stopping` → 继续收尾，`active` → `_recover()`（重新
  allocate + 复用 kernel + probe），endpoint 变了则 `lost`
- 周期 probe（默认 60s；失败 2 次标记 degraded，失败 4 次做完整恢复）把「runtime 已被回收」暴露成 `lost`
- TTL 到期由监控线程按 `reason=ttl` 停止；停止默认不 unassign
- runtime 本身不是持久资源：当前 production 租约约 11h，Google 可提前回收

## 5. 故障矩阵

| 场景 | 本对话 | Colab pi 会话 | admin 登录 | 租约 |
|---|---|---|---|---|
| codeg-server 重启 | 历史可恢复 | shim 死 → 远端 90s grace 后被杀；重开会空（路径 bug）；runtime 还在则文件还在 | 不丢 | 不涉及 |
| 控制面机器重启 | 不丢 | Colab VM 不受影响；租约恢复时 endpoint 变了则 lost | 不丢 | 可恢复 |
| Colab runtime 回收/重置 | 不涉及 | **进程 + 文件全丢** | 不涉及 | 变 lost |
| 网络抖动 | 不涉及 | 90s detach grace 内可 resume；超时进程被杀 | 不涉及 | 不涉及 |
| ACP 空闲 600s | 进程被杀，历史不丢 | 触发远端 90s 回收 | 不涉及 | 不涉及 |
| 登出 / 改口令 | 不涉及 | 不涉及 | **全部失效** | 不涉及 |
| 删 transcript / codeg.db | **历史丢失** | 不涉及 | 不涉及 | 不涉及 |

## 6. 待办

1. ~~部署 sessionfile 修复~~：已部署（见 §2.4）。
2. **周期性 checkpoint**：现在只有「结束时 pull」和「重连时 reconcile」
   （`BRIDGE_SESSION_INCREMENTAL=1`，默认 0）。给 `ACTIVE` 会话加 30–60s 的增量拉取，
   Colab 后端默认开启。
3. ~~本机快照备份~~：`harness/session_backup_cron.sh` 已落地并装入 cron
   （每 30 分钟，保留 24 份；rsync `--link-dest` 硬链接增量 + Python
   `sqlite3.backup()`）。**仍缺异地备份**与定期 restore 演练。
4. **策略**：长会话/重要会话 pin 到 `local` 或 `agent`；Colab 只做 exec 和短任务。
5. **轮转前置条件**：打开 `session:true` 的多账号轮转前，先完成
   `LEASE-ROTATION.md` 的 Phase 2（pi checkpoint + 冷恢复）。

## 7. 常用命令

```bash
bridge session ps                     # 各后端会话/容量
bridge sched colab                    # 租约剩余、准入原因
bridge exec -backend colab -cwd /work -- ls -la /tmp/.pi/agent/sessions
grep -E 'SESSION-PLAN|SESSION-PULL|SESSION-RECONCILE' ~/.local/state/bridge/shim.log

# codeg 会话列表（本机没有 sqlite3 CLI，用 Python）
python3 - <<'EOF'
import sqlite3
c = sqlite3.connect('file:' + __import__('os').path.expanduser('~/.local/share/codeg/codeg.db') + '?mode=ro', uri=True)
for r in c.execute("select id,external_id,status,updated_at,title from conversation order by id desc limit 10"):
    print(r)
EOF

# 会话快照：手动跑 / 查看 / 恢复
bash harness/session_backup_cron.sh
ls -1dt ~/.local/state/colab-lab/session-backups/*/ | head
# 恢复（停 codeg 后做；先备份现状）：
#   rsync -a --delete ~/.local/state/colab-lab/session-backups/latest/claude-projects/ ~/.claude/projects/
#   rsync -a --delete ~/.local/state/colab-lab/session-backups/latest/pi-sessions/     ~/.pi/agent/sessions/
#   cp ~/.local/state/colab-lab/session-backups/latest/codeg.db ~/.local/share/codeg/codeg.db
```
