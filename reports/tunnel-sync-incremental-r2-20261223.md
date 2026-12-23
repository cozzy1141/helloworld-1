# tunnel-sync 增量续传 + zstd 传输 + per-lane 字节计量

- Repo / workdir：`bridge` / `/work/bridge`
- 分支：`fix/tunnel-sync-incremental-r2-20261223`
- Marker：`TUNNEL-SYNC-R2-DONE`
- 隔离 worktree：`/tmp/wt-tunnel-sync-20261223`；会话临时文件均在 `/tmp` 子目录。
- Gate0：hostname=`35c90e0118ef`（不是控制面 `hcss-ecs-47d5`），`/work` 存在；`df` 可用 107G（>20G）。非 BLOCKED。
- 前路：`8359` 的同主题支 `fix/tunnel-sync-incremental-20261223` 在 broker 与 github 两端 `git ls-remote` 均为空，没有可续的 head；本路从 `main`（`880dd982`）起跑。
- 相关但不同面：`feat/transcript-zstd-truncate-20261223`（`8fb8562f`）改的是 codeg transcript / `internal/transcriptz`，不是本文件 `deploy/claude-transcript-sync.py`，没有可复用代码。
- 远端：`origin` fetch=`https://github.com/stickland1101/bridge.git`，pushurl=cred broker；本机全局 `url.*.insteadOf` 只是环境绕行，仓库配置没有把 broker 写成 origin。

## 1. 改动前的形态（先证问题）

| 项 | 旧行为 |
|---|---|
| 频率 | offload-keepalive 常驻，每 3s 一轮；serve PID/child-home 每 60s 重新发现 |
| tar 路径（私有挂载 /tmp 等） | 只要远端 size 或 mtime 与本地不同，就把**整个文件**重新 tar 过来/推过去；没有 offset，没有断点概念 |
| rsync 路径（共享挂载） | rsync 本身有滚动校验，但没有 `--partial --append-verify`，没有 zstd，也没有 `--stats` |
| 传输压缩 | 无，明文 ssh/tar |
| 字节计量 | 无；只有失败/成功日志 |

fail-first 用本地 fake ssh 跑**旧脚本**（`/work/bridge/deploy/claude-transcript-sync.py`）与**新脚本**，同一份 1,392,000B transcript、同样追加 69,600B、同样两个本地目标：

| 场景 | 旧代码 | 新代码 |
|---|---|---|
| 首轮同步（data 命令 stdout） | 2,805,760 B | 994 B（zstd） |
| 追加 69,600B 后再同步 | **2,928,640 B（整文件重传 ×2）** | **108 B 线上（raw 69,600B/lane）** |
| 断线注入 | 无 `tail`/offset，注入点不存在；下一轮仍 **3,870,720 B** | 在 1,723,744 / 1,925,600B 处截断；恢复只传剩余 **201,856B raw / 342B 线上**，最终逐字节一致 |

旧代码的 2,928,640B 正好是两个本地目标各 1,464,320B 的全量 tar；新代码只传追加段。压缩比主要因为测试语料是重复 JSONL 行，**关键指标是 raw delta 从整文件降到 69,600B**。

## 2. 实现

### 2.1 offset 续传（tar 路径）

- 状态文件 `$STATE/transcript-sync-offsets.json`，key=`pull|host|root|本地目标|rel` 或 `push|host|remote_base|remote_dir|rel|local_base`，记录 `offset/size/mtime/ino/updated`。
- pull：远端列表带 `dev:ino`；本地前缀是 offset 的唯一依据。断线后本地只保留**完整 zstd frame**，下一轮从本地已有 size 继续。
- push：只在远端 inode 未变、远端 size ≤ 本地 size 时，从远端实际 size 追加；远端更大/ inode 变化则回到全量覆盖。
- 失效条件：inode 变化、远端变短、本地变短、mtime 倒退、offset 超过 EOF。
- 原子写 + `flock` + 磁盘旧状态合并；daemon 与 `push-session` 多进程不会互相覆盖。条目 14 天过期，最多 5,000 条。

### 2.2 zstd 传输

- 能力协商：远端优先 `zstd` CLI，其次 `python3 -c "import zstandard"`；本地必须能 `import zstandard`。任何一端不支持 -> `raw`，增量仍然生效，不因缺压缩而失败。
- 只用标准 zstd frame：pull 端按 frame 解压，半帧丢弃；push 端每 512KiB chunk 一个独立 frame，远端连续解压后追加。多 frame 拼接可被普通 `zstd -d` 解压。
- **不改落盘格式**：transport 压缩在 ssh 管道内完成，本地/远端 transcript 仍是明文 `.jsonl`；8279 的 `.jsonl.gz` 归档契约完全不受影响。

### 2.3 per-lane 计量（8001 口径）

- 每条记录：`bytes_in`/`bytes_out`（线上字节）、`raw_in`/`raw_out`（明文字节）、`zstd_bytes`、`ratio=raw/wire`。
- 写 `$STATE/transcript-sync-bytes.jsonl` 和日志；按 lane/方向 60s 或 16MiB 限流；JSONL 超过 8MiB 轮转一次。
- rsync 的 `raw` 用 `Literal data`（真正上线的明文），不是 `Total transferred file size`（后者是整文件大小）；`matched data` 是接收端已有块，不计入。

### 2.4 rsync 路径

`--partial --append-verify`；远端 `rsync --version` 含 zstd 时加 `--compress --compress-choice=zstd`；始终 `--stats` 并解析计量。反向补缺（`--ignore-existing`）不启用 append/partial，保持“只创建缺失文件、绝不覆盖”。

## 3. 验证

### 3.1 自动测试

```text
$ cd /tmp/wt-tunnel-sync-20261223
$ python3 deploy/test_claude_transcript_sync.py
...
Ran 8 tests
OK
```

覆盖：多 frame 拼接/半帧丢弃、stream 往返、pull/push offset 规划、状态持久化、rsync stats 单位后缀、tar pull 全量→增量→断线续传、tar push 增量。

### 3.2 真实 ssh + rsync 冒烟

本机临时 sshd（127.0.0.1:2223）+ 真 rsync 3.2.8；因该开发容器没有 `CAP_SYS_ADMIN`，nsenter 用同 namespace 的本地 shim（仅此一处模拟，数据面 ssh/rsync 是真的）。1,160,000B transcript，追加 69,600B：

```text
首轮：literal=1,160,000  wire=275B   （zstd）
追加：literal=69,600     wire=179B   （--append-verify + zstd）
两轮后本地与远端逐字节一致
```

### 3.3 其他检查

```text
$ python3 -m py_compile deploy/claude-transcript-sync.py   # OK
$ git diff --check                                        # 无输出
```

## 4. 登记面清单

**none + reason**：本改动没有新增/修改 registry 项、环境变量、配置 schema 或 Go 类型；只改 `deploy/claude-transcript-sync.py` 的运行时行为和 `$STATE` 下的运行时文件，不需要登记。

## 5. 全流程说明（资源与不存在时行为）

| 资源 | 使用时机 | 不存在/异常时 |
|---|---|---|
| `$STATE/transcript-sync-offsets.json` | 每次 offset 读写 | 缺失/损坏 -> 视为空状态，走全量；写入用 temp + `os.replace`，崩溃保留旧文件 |
| `$STATE/transcript-sync-offsets.json.lock` | 保存状态时 | 自动创建；`flock` 失败只记日志 |
| `$STATE/transcript-sync-bytes.jsonl` | 计量写 | 自动创建；>8MiB 轮转为 `.1`（只保留一代） |
| 本地 `~/.claude/projects/<lane>` | pull 落盘 | `os.makedirs` 自动创建 |
| 远端项目目录 | pull 列表 / push 落盘 | pull 的 `find` 报 No such file -> 空列表；push `mkdir -p` 创建 |
| 远端 transcript 文件 | pull 列表 / push 追加 | pull 只列已存在文件；push 由 `cat >>` 创建 |
| 远端 `zstd` CLI / python zstandard | 传输前探测 | 探测失败 -> `raw`，不阻断同步 |
| 本地 python zstandard | 传输前判断 | 不可用 -> `raw`，增量仍生效 |
| 远端 rsync | rsync 路径 | 不可用 -> rsync 自身失败并记日志（原有依赖） |
| 半个 zstd frame | pull 解压 | 丢弃，不写半帧；offset 停在最后一个完整 frame |
| offset 对应 inode 变化/文件变短 | 每轮规划 | 作废 offset，回到全量 |
| offset 条目过期/超上限 | 保存状态 | 按 14 天/5,000 条裁剪 |
| tar 远端列表失败（push） | push 前 | 拒绝覆盖，返回失败，下一轮重试 |
| ssh/nsenter 失败 | 任一步 | 返回失败；已落盘的完整 frame 进度保留 |

## 6. lane_notify

- 任务前提与仓库现状不一致：8279 的落盘结算是 **gzip `.jsonl.gz`**（`deploy/transcript-retention.py`），不是 zstd；同日另一支 `feat/transcript-zstd-truncate-20261223` 才在 codeg transcript 上做 append-only zstd（自定义 `BRTZ1`）。本 lane 没有改落盘格式，只做传输压缩，因此不存在“重建 8279 格式”的问题。
- 已修：`_rsync_stat` 未去掉 `bytes` 单位后缀，导致 `raw/literal/matched` 全为 0。
- 已修：rsync 的 raw 口径曾误用整文件 size；改为 `Literal data`。
- 已修：push 路径对“远端缺失文件”曾因 mtime 判断被跳过；由新增 push 测试抓出。
- 已修：mtime 只有秒级精度，同秒追加且 size 变大时旧判断会永久跳过；现在 size 变大优先继续。
- 残留：offset 假设 transcript 是 append-only。同 inode 的原地重写不会被发现；inode 变化/变短会回退全量。
- 残留：多进程状态已加锁合并；若还有旧版本进程（无锁）同时运行，仍可能丢一次 offset（只导致下轮全量，不会写坏文件）。
- 残留：远端只有 `zstd` CLI 时，pull 侧是单个连续 frame，断点粒度是“上次已保存的 offset”；远端有 python zstandard 时才是 chunk 级多 frame。
- 残留：tar 批量传输中途失败可能留下半文件；下一轮 mtime 判断可能跳过它（改动前已存在的行为）。
- 环境说明：控制面若没有 `collin` 用户，rsync 的 `--chown=collin:collin` 会失败；本次真实 ssh 冒烟为此把 chown 改为 `0:0`。生产控制面有该用户。

TUNNEL-SYNC-R2-DONE
