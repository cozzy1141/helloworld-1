#!/usr/bin/python3
"""Claude transcript 双向同步：控制面 ~/.claude/projects ↔ 执行端会话 HOME.

执行端 CLI 的 HOME 由 `bridge serve -child-home` 决定（默认 /tmp，持久盘部署常
指向 /work/.home 之类），transcript 位于 `<child-home>/.claude/projects`。控制面
codeg adapter 的 --resume / load_session 需要同一份文件，所以：
  - 控制面 -home-collin-<x>  ↔  执行端 -work-<x>   （bridge path_map /home/collin -> /work）
  - 其它目录同名同步（-tmp-* 等）

两条访问路径，按 mount namespace 自动选择：
  - 共享挂载（如 /work 从 host bind 进容器）：host 路径与 `/proc/<serve-pid>/root`
    下的 inode 相同，直接用 **host 的 rsync**（增量），host 侧路径为
    `/proc/<pid>/root<容器内绝对路径>`。
  - 容器私有挂载（如 Docker 默认 tmpfs /tmp）：`/proc/<pid>/root` 只保证 host
    的 stat/ls 可读，rsync 会沿 magic link 解析到 host 同名路径而失败；此时用
    `nsenter -t <pid> -m` 进容器跑 BusyBox 的 find/stat/tar，只传输有变化的文件
    （批量 tar，不依赖容器安装 rsync）。push 时用 nsenter `-S/-G` 以会话 owner
    身份落盘，避免 root-owned transcript 让 CLI 无法追加。

serve PID / child-home 不缓存到进程退出：
  - 每 REDISCOVER_SECONDS 秒重新发现一次；
  - 任一轮同步失败立即作废缓存并重新发现。
发现时用锚定 regex + /proc/<pid>/cmdline 校验 argv（argv[0] 必须是 bridge、
argv[1] 必须是 serve），避免 pgrep 误匹配命令文本里含 "bridge serve" 的
ssh/bash；容器重建、serve 重启后都能自动跟到新 PID。

由 offload-keepalive.sh 常驻；每 3s 一轮增量同步。只复制更新的文件，不删除。

增量续传 / 压缩 / 计量（2026-12-23）：
  - tar 路径按 (root, 本地目标, 相对文件) 在
    `$STATE/transcript-sync-offsets.json` 记录 offset/size/mtime/inode；
    断开后只补远端 offset 之后的字节，已落盘的完整 zstd frame 保留，绝不
    因断线重传全量。inode 变化或远端变短则作废该 offset。
  - rsync 路径使用 `--partial --append-verify`；rsync 自身支持 zstd 时加
    `--compress-choice=zstd`。
  - 传输面 zstd 仅在两端都支持时启用（远端 `zstd` CLI 或 python3+zstandard，
    本地 python zstandard）；使用标准 zstd frame，多 frame 可拼接，与落盘
    `.jsonl.zst` 的 frame 格式兼容，不自定义容器。任一端不支持则 raw。
  - 每 lane 计量写入 `$STATE/transcript-sync-bytes.jsonl` 和日志：
    bytes_in/bytes_out 为线上字节，raw_in/raw_out 为明文字节（8001 口径），
    ratio=raw/wire。日志按 lane/方向限流，文件超 8MiB 轮转一次。
"""
import json
import os
import shlex
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import executor_target  # 配置驱动的执行端目标解析（复用 executor-link 配置面）

# 执行端 ssh 目标不再写死：由 executor_target 从 executor-link 配置解析
# （BRIDGE_EXECUTOR_LINK 或 ~/.config/bridge/executor-link.yaml），或用
# BRIDGE_EXECUTOR 显式覆盖。无目标时 _ACTIVE["host"] 为 None，主循环空转。
_ACTIVE = {"host": None, "port": executor_target.DEFAULT_SSH_PORT}
LOCAL_ROOT = os.path.expanduser("~/.claude/projects")
STATE = os.path.expanduser("~/.local/state/bridge")
LOG = os.path.join(STATE, "claude-transcript-sync.log")
SSH_BASE = [
    "ssh", "-o", "StrictHostKeyChecking=accept-new", "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15",
    "-o", "ControlMaster=auto",
    "-o", "ControlPath=/tmp/claude-transcript-sync-%r@%h:%p",
    "-o", "ControlPersist=60",
]


def ssh_base():
    """当前目标的 ssh 选项；非 22 端口追加 -p（目标来自配置，不写死）。"""
    base = list(SSH_BASE)
    port = _ACTIVE.get("port") or executor_target.DEFAULT_SSH_PORT
    if port != executor_target.DEFAULT_SSH_PORT:
        base += ["-p", str(port)]
    return base


def rsync_base(compress=False, stats=False, resume=False):
    """rsync 参数：--append-verify/--partial 断点续传，zstd 仅两端都支持时加。"""
    cmd = ["rsync", "-a", "--update", "--timeout=30"]
    if resume:
        cmd += ["--partial", "--append-verify"]
    if compress:
        cmd += ["--compress", "--compress-choice=zstd"]
    if stats:
        cmd += ["--stats"]
    return cmd + ["-e", " ".join(ssh_base())]

DEFAULT_CHILD_HOME = "/tmp"
REDISCOVER_SECONDS = 60
RETRY_SECONDS = 5
# 反向补缺每 N 轮跑一次（每轮约 3s，20 轮约 60s）。
BACKFILL_EVERY_CYCLES = 20
_cycle_count = 0
LOG_THROTTLE_SECONDS = 60
# 锚定 argv[0] 的完整路径，避免匹配 "ssh host pgrep -f bridge serve" 这类命令文本
PGREP_PATTERN = r"^[^ ]*/bridge[[:space:]]serve([[:space:]]|$)"
# BusyBox find/stat 不支持 -printf；用 | 分隔，transcript 路径不含该字符。
# 第 3 列 dev:ino 用于增量续传判定（文件被重建则 offset 作废）。
TAR_LIST_SCRIPT = ('exec /usr/bin/find "$1" -type f '
                   '-exec /bin/stat -c \'%s|%Y|%d:%i|%n\' {} +')
# 测试目录不同步，避免把日志/临时会话到处复制
SKIP_PREFIXES = ("-tmp-claude-offload-test", "-tmp-claude-offload-final")

_last_log = {}

# ---- 增量续传 / zstd / 计量 -------------------------------------------------
# 目标：transcript 是追加写 JSONL，断线后从已落盘 offset 继续，不重传全量；
# 传输面用标准 zstd frame（与落盘 .zst 的 frame 格式相同，多 frame 可直接
# 拼接并被 `zstd -d` 解压），不自定义容器格式。
ZSTD_LEVEL = 3
TRANSFER_CHUNK = 512 * 1024
OFFSET_STATE_VERSION = 1
OFFSET_STATE_TTL = 14 * 86400
OFFSET_STATE_MAX = 5000
_CAPS = {}
_RSYNC_ZSTD = {}
_OFFSETS = None
_OFFSETS_DIRTY = False
_METER = {}
_METER_LAST = {}
METER_LOG_INTERVAL = 60  # 每 lane/方向最多一分钟一条，避免 3s 刷爆日志
METER_LOG_BYTES = 16 * 1024 * 1024


def _zstd():
    try:
        import zstandard
        return zstandard
    except Exception:
        return None


def local_zstd_available():
    return _zstd() is not None


# 远端能力探测：优先 zstd CLI，其次 python3+zstandard；都没有则 raw。
# 探测失败按 none 处理（绝不因压缩能力缺失阻断同步）。
REMOTE_CAP_SCRIPT = (
    'if command -v zstd >/dev/null 2>&1; then echo zstd; '
    'elif command -v python3 >/dev/null 2>&1 && '
    'python3 -c "import zstandard" >/dev/null 2>&1; then echo pyzstd; '
    'else echo none; fi')

PY_ZSTD_COMPRESS = (
    "import sys,zstandard; c=zstandard.ZstdCompressor(level=%d); "
    "[sys.stdout.buffer.write(c.compress(d)) or sys.stdout.buffer.flush() "
    "for d in iter(lambda: sys.stdin.buffer.read(262144), b'')]" % ZSTD_LEVEL)
PY_ZSTD_DECOMPRESS = (
    "import sys,zstandard,shutil; "
    "r=zstandard.ZstdDecompressor().stream_reader("
    "sys.stdin.buffer, read_across_frames=True); "
    "shutil.copyfileobj(r, sys.stdout.buffer)")


def remote_caps(force=False):
    host = _ACTIVE["host"]
    if not force and host in _CAPS:
        return _CAPS[host]
    rc, out, _ = ssh([REMOTE_CAP_SCRIPT], timeout=15)
    cap = "none"
    if rc == 0:
        for line in reversed(out.splitlines()):
            if line.strip() in ("zstd", "pyzstd", "none"):
                cap = line.strip()
                break
    _CAPS[host] = cap
    return cap


def remote_compress_cmd(cap):
    if cap == "zstd":
        return "zstd -q -c -%d" % ZSTD_LEVEL
    if cap == "pyzstd":
        return "python3 -c %s" % shlex.quote(PY_ZSTD_COMPRESS)
    return "cat"


def remote_decompress_cmd(cap):
    if cap == "zstd":
        return "zstd -q -d -c"
    if cap == "pyzstd":
        return "python3 -c %s" % shlex.quote(PY_ZSTD_DECOMPRESS)
    return "cat"


def wire_mode():
    """两端都能 zstd 才压缩；否则 raw，但增量续传仍然生效。"""
    cap = remote_caps()
    if cap == "none" or not local_zstd_available():
        return "raw", cap
    return "zstd", cap


def _copy_stream(src, dst):
    n = 0
    while True:
        chunk = src.read(TRANSFER_CHUNK)
        if not chunk:
            break
        dst.write(chunk)
        n += len(chunk)
    return n, n


def zstd_compress(data):
    z = _zstd()
    if z is None:
        return data
    return z.ZstdCompressor(level=ZSTD_LEVEL).compress(data)


def zstd_stream_compress(src, dst):
    """读 src 写 zstd 流到 dst；返回 (raw_read, compressed_written)。"""
    z = _zstd()
    if z is None:
        return _copy_stream(src, dst)
    comp = z.ZstdCompressor(level=ZSTD_LEVEL).compressobj()
    n_in = n_out = 0
    while True:
        chunk = src.read(TRANSFER_CHUNK)
        if not chunk:
            break
        n_in += len(chunk)
        out = comp.compress(chunk)
        if out:
            dst.write(out)
            n_out += len(out)
    out = comp.flush(z.COMPRESSOBJ_FLUSH_FINISH)
    if out:
        dst.write(out)
        n_out += len(out)
    return n_in, n_out


def zstd_stream_decompress(src, dst):
    """流式解压（多 frame），返回 (wire_read, raw_written)。"""
    z = _zstd()
    if z is None:
        return _copy_stream(src, dst)
    dobj = z.ZstdDecompressor().decompressobj()
    n_in = n_out = 0
    while True:
        chunk = src.read(TRANSFER_CHUNK)
        if not chunk:
            break
        n_in += len(chunk)
        buf = chunk
        while buf:
            out = dobj.decompress(buf)
            buf = b""
            if out:
                dst.write(out)
                n_out += len(out)
            if dobj.eof:
                rest = dobj.unused_data
                dobj = z.ZstdDecompressor().decompressobj()
                buf = rest
    return n_in, n_out


def zstd_frames_decompress(src, on_frame):
    """按完整 frame 回调，半帧丢弃；返回 (wire_read, raw_frames, complete)。"""
    z = _zstd()
    if z is None:
        n = 0
        while True:
            chunk = src.read(TRANSFER_CHUNK)
            if not chunk:
                break
            n += len(chunk)
            on_frame(chunk)
        return n, n, True
    dobj = z.ZstdDecompressor().decompressobj()
    buf = b""
    frame = bytearray()
    fed = 0  # 当前 frame 已喂入的压缩字节；eof 后归零
    n_in = n_raw = 0
    while True:
        data = src.read(TRANSFER_CHUNK)
        if not data:
            break
        n_in += len(data)
        buf += data
        while buf:
            fed += len(buf)
            out = dobj.decompress(buf)
            buf = b""
            if out:
                frame += out
            if dobj.eof:
                on_frame(bytes(frame))
                n_raw += len(frame)
                frame.clear()
                rest = dobj.unused_data
                dobj = z.ZstdDecompressor().decompressobj()
                fed = 0
                buf = rest
    # 只按完整 frame 计成功：半帧即使已产出明文也丢弃，避免重复前缀。
    return n_in, n_raw, fed == 0


def offset_state_path():
    return os.path.join(STATE, "transcript-sync-offsets.json")


def _read_offsets_file():
    try:
        with open(offset_state_path()) as f:
            data = json.load(f)
        if isinstance(data, dict) and data.get("version") == OFFSET_STATE_VERSION:
            return data.get("entries") or {}
    except (OSError, ValueError):
        pass
    return {}


def _load_offsets():
    global _OFFSETS
    if _OFFSETS is not None:
        return _OFFSETS
    _OFFSETS = {"version": OFFSET_STATE_VERSION,
                "entries": _read_offsets_file()}
    return _OFFSETS


def offset_get(key):
    return _load_offsets()["entries"].get(key)


def offset_set(key, offset, size, mtime, ino):
    global _OFFSETS_DIRTY
    _load_offsets()["entries"][key] = {
        "offset": int(offset), "size": int(size), "mtime": int(mtime),
        "ino": str(ino) if ino is not None else None,
        "updated": int(time.time())}
    _OFFSETS_DIRTY = True


def save_offsets(force=False):
    global _OFFSETS_DIRTY
    if not (_OFFSETS_DIRTY or force):
        return
    data = _load_offsets()
    try:
        import fcntl
    except Exception:
        fcntl = None
    lock = None
    try:
        os.makedirs(STATE, exist_ok=True)
        if fcntl is not None:
            lock = open(offset_state_path() + ".lock", "w")
            fcntl.flock(lock, fcntl.LOCK_EX)
        # 多进程（daemon + push-session）合并写：磁盘上更新的条目优先。
        merged = _read_offsets_file()
        for k, v in data["entries"].items():
            old = merged.get(k)
            if (old is None or int(v.get("updated", 0)) >=
                    int(old.get("updated", 0))):
                merged[k] = v
        now = int(time.time())
        entries = {k: v for k, v in merged.items()
                   if now - int(v.get("updated", 0)) <= OFFSET_STATE_TTL}
        if len(entries) > OFFSET_STATE_MAX:
            entries = dict(sorted(
                entries.items(), key=lambda kv: kv[1].get("updated", 0),
                reverse=True)[:OFFSET_STATE_MAX])
        fd, tmp = tempfile.mkstemp(prefix=".transcript-offsets.", dir=STATE)
        with os.fdopen(fd, "w") as f:
            json.dump({"version": OFFSET_STATE_VERSION, "entries": entries},
                      f, sort_keys=True)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, offset_state_path())
        data["entries"] = entries
        _OFFSETS_DIRTY = False
    except OSError as e:
        log("offset state save failed: %s" % e, key="offset-save")
    finally:
        if lock is not None:
            try:
                fcntl.flock(lock, fcntl.LOCK_UN)
            except Exception:
                pass
            lock.close()


def plan_pull_offset(entry, local_size, remote_size, remote_mtime, remote_ino):
    """返回 (offset, reason)；offset>0 才能走续传。"""
    if not entry:
        return 0, "no-state"
    off = int(entry.get("offset") or 0)
    if remote_ino and entry.get("ino") and str(remote_ino) != str(entry["ino"]):
        return 0, "inode-changed"
    if remote_size < off:
        return 0, "remote-shrank"
    if remote_size < local_size:
        return 0, "local-ahead"
    if local_size < off:
        return 0, "local-shrank"
    if local_size > off:
        off = local_size  # 已落盘但状态未及保存，按本地前缀续传
    if entry.get("mtime") and remote_mtime + 1 < int(entry["mtime"]):
        return 0, "mtime-back"
    if off > remote_size:
        return 0, "offset-past-eof"
    return off, "resume"


def plan_push_offset(entry, local_size, remote_size, remote_ino):
    """返回 (offset, reason)；offset 为 None 表示必须全量覆盖。"""
    if not entry:
        return None, "no-state"
    if remote_size > local_size:
        return None, "remote-ahead"
    if remote_ino and entry.get("ino") and str(remote_ino) != str(entry["ino"]):
        return None, "inode-changed"
    off = int(entry.get("offset") or 0)
    if remote_size < off:
        return None, "remote-shrank"
    # 远端可能因上次半帧留下合法前缀；inode 未变则以远端实际 size 为准。
    return remote_size, "resume-remote"


def meter_record(lane, direction, wire, raw, zstd):
    """8001 口径：bytes_in/bytes_out 为线上字节，raw_* 为明文字节。"""
    m = _METER.setdefault(lane, {"bytes_in": 0, "bytes_out": 0,
                                 "raw_in": 0, "raw_out": 0,
                                 "zstd_bytes": 0})
    if direction == "pull":
        m["bytes_in"] += wire
        m["raw_in"] += raw
    else:
        m["bytes_out"] += wire
        m["raw_out"] += raw
    if zstd != "raw":
        m["zstd_bytes"] += wire
    ratio = (raw / wire) if wire else 0.0
    total = m["bytes_in"] + m["bytes_out"]
    now = time.time()
    mk = lane + ":" + direction
    last = _METER_LAST.get(mk)
    if (last is not None and now - last[0] < METER_LOG_INTERVAL and
            abs(total - last[1]) < METER_LOG_BYTES):
        return
    _METER_LAST[mk] = (now, total)
    log("meter lane=%s dir=%s bytes_in=%d bytes_out=%d raw_in=%d "
        "raw_out=%d zstd_bytes=%d zstd=%s ratio=%.3f" %
        (lane, direction, m["bytes_in"], m["bytes_out"], m["raw_in"],
         m["raw_out"], m["zstd_bytes"], zstd, ratio), throttle=0)
    try:
        os.makedirs(STATE, exist_ok=True)
        meter_path = os.path.join(STATE, "transcript-sync-bytes.jsonl")
        if (os.path.exists(meter_path) and
                os.path.getsize(meter_path) > 8 * 1024 * 1024):
            os.replace(meter_path, meter_path + ".1")
        with open(meter_path, "a") as f:
            f.write(json.dumps({
                "ts": time.strftime("%Y-%m-%dT%H:%M:%S"),
                "lane": lane, "dir": direction, "zstd": zstd,
                "bytes_in": m["bytes_in"], "bytes_out": m["bytes_out"],
                "raw_in": m["raw_in"], "raw_out": m["raw_out"],
                "zstd_bytes": m["zstd_bytes"], "ratio": round(ratio, 4),
            }, sort_keys=True) + "\n")
    except OSError:
        pass


def log(msg, key=None, throttle=LOG_THROTTLE_SECONDS):
    """写日志；相同 key 的相同消息在 throttle 秒内只写一次，避免 3s 刷屏。"""
    msg = msg.replace("\r", " ").replace("\n", " | ")
    now = time.time()
    k = key if key is not None else msg
    prev = _last_log.get(k)
    if prev is not None and prev[0] == msg and now - prev[1] < throttle:
        return
    _last_log[k] = (msg, now)
    try:
        if os.path.exists(LOG) and os.path.getsize(LOG) > 2 * 1024 * 1024:
            os.replace(LOG, LOG + ".1")
        with open(LOG, "a") as f:
            f.write("%s %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%S"), msg))
    except Exception:
        pass


def rsync_remote_zstd():
    """远端 rsync 是否带 zstd 压缩能力；探测失败按不支持处理。"""
    host = _ACTIVE["host"]
    if host in _RSYNC_ZSTD:
        return _RSYNC_ZSTD[host]
    rc, out, err = ssh(["rsync --version"], timeout=10)
    ok = rc == 0 and "zstd" in (out + err).lower()
    _RSYNC_ZSTD[host] = ok
    return ok


def _rsync_stat(text, label):
    for line in text.splitlines():
        low = line.strip().lower()
        if low.startswith(label):
            try:
                val = line.split(":", 1)[1].strip().split()[0]
                return int(val.replace(",", ""))
            except (IndexError, ValueError):
                return 0
    return 0


def meter_rsync(lane, direction, text, zstd):
    sent = _rsync_stat(text, "total bytes sent")
    recv = _rsync_stat(text, "total bytes received")
    file_size = _rsync_stat(text, "total transferred file size")
    literal = _rsync_stat(text, "literal data")
    matched = _rsync_stat(text, "matched data")
    wire = recv if direction == "pull" else sent
    # 8001 raw 口径：literal 是压缩前真正上线的明文字节；matched 是接收端
    # 已有、未上线的块，不能计入。file_size 只用于日志对照。
    meter_record(lane, direction, wire, literal, zstd)
    log("rsync-stats lane=%s dir=%s sent=%d recv=%d file_size=%d "
        "literal=%d matched=%d" %
        (lane, direction, sent, recv, file_size, literal, matched),
        key="rsync-stats:" + lane + direction, throttle=0)


def ssh(args, timeout=20):
    host = _ACTIVE["host"]
    if host is None:
        return 1, "", "no executor target configured"
    try:
        r = subprocess.run(ssh_base() + [host] + args, capture_output=True,
                           text=True, timeout=timeout, stdin=subprocess.DEVNULL)
        return r.returncode, r.stdout, r.stderr
    except Exception as e:
        return 1, "", str(e)


def proc_root(pid, path):
    """host 侧访问容器内路径：/proc/<pid>/root + 容器内绝对路径。"""
    return "/proc/%d/root%s" % (pid, path)


def nsenter_cmd(pid, script, *args, **kwargs):
    """构造在目标 mount namespace 里执行的 shell 命令（host 上由 ssh 执行）。"""
    uid = kwargs.get("uid")
    gid = kwargs.get("gid")
    parts = ["/usr/bin/nsenter", "-t", str(pid), "-m"]
    if uid is not None and gid is not None:
        parts += ["-S", str(uid), "-G", str(gid)]
    parts += ["/bin/sh", "-c", shlex.quote(script), "sh"]
    parts += [shlex.quote(arg) for arg in args]
    return " ".join(parts)


def reset_ssh_master():
    """容器重建后旧 ControlMaster 可能挂死；重连前显式退出一次。"""
    host = _ACTIVE["host"]
    if host is None:
        return
    try:
        subprocess.run(ssh_base() + ["-O", "exit", host], capture_output=True,
                       text=True, timeout=10, stdin=subprocess.DEVNULL)
    except Exception:
        pass


def read_argv(pid):
    """精确读取 argv，不解析 pgrep/ps 的输出。"""
    rc, out, _ = ssh(["tr '\\0' '\\n' < /proc/%d/cmdline" % pid], timeout=10)
    if rc != 0:
        return None
    return [line for line in out.splitlines() if line]


def is_serve_argv(argv):
    return (bool(argv) and len(argv) >= 2
            and os.path.basename(argv[0]) == "bridge" and argv[1] == "serve")


def flag_value(argv, flag):
    for i, arg in enumerate(argv):
        if arg == flag and i + 1 < len(argv):
            return argv[i + 1]
        if arg.startswith(flag + "="):
            return arg[len(flag) + 1:]
    return None


def roots_for(child_home):
    home = (child_home or DEFAULT_CHILD_HOME).rstrip("/") or "/"
    primary = (home + "/.claude/projects") if home != "/" else "/.claude/projects"
    roots = [primary]
    legacy = DEFAULT_CHILD_HOME + "/.claude/projects"
    if primary != legacy:
        roots.append(legacy)  # 兼容切换 child-home 之前写下的旧会话
    return roots


def env_roots():
    raw = os.environ.get("BRIDGE_REMOTE_PROJECTS", "")
    return [item for item in (x.strip() for x in raw.split(",")) if item]


def remote_exists(pid, path):
    rc, _, _ = ssh(["/bin/test -d %s" % shlex.quote(proc_root(pid, path))],
                   timeout=10)
    return rc == 0


def same_inode(pid, path):
    """host 同名路径与 /proc/<pid>/root 下路径是否同一 inode。

    相同说明是 bind mount（host rsync 可安全读写）；不同或 host 不可见时
    只能走 nsenter + tar，否则 rsync 会解析 magic link 落到 host 的另一个目录。
    """
    rc1, host_id, _ = ssh(["stat -c '%%d:%%i' %s" % shlex.quote(path)],
                          timeout=10)
    rc2, proc_id, _ = ssh(["stat -c '%%d:%%i' %s" %
                           shlex.quote(proc_root(pid, path))], timeout=10)
    return rc1 == 0 and rc2 == 0 and host_id.strip() == proc_id.strip()


def stat_owner(path):
    rc, out, _ = ssh(["stat -c '%%u:%%g' %s" % shlex.quote(path)], timeout=10)
    if rc != 0:
        return None
    try:
        uid, gid = out.strip().split(":")[:2]
        return int(uid), int(gid)
    except ValueError:
        return None


def remote_owner(pid, path):
    return stat_owner(proc_root(pid, path))


def serve_pids():
    rc, out, _ = ssh(["/usr/bin/pgrep -f %s" % shlex.quote(PGREP_PATTERN)],
                     timeout=10)
    if rc != 0:
        return []
    return [int(x) for x in out.split() if x.isdigit()]


def docker_pid(name):
    fmt = "{{.State.Pid}}"
    rc, out, _ = ssh(["docker inspect -f %s %s" %
                      (shlex.quote(fmt), shlex.quote(name))], timeout=10)
    if rc != 0:
        return None
    value = out.strip()
    return int(value) if value.isdigit() else None


def docker_serve_candidates():
    """pgrep 失效时的兜底：从 docker 容器配置里找 bridge serve 及其 child-home。"""
    rc, out, _ = ssh(["docker ps -q"], timeout=10)
    if rc != 0:
        return []
    fmt = "{{.State.Pid}}|{{json .Config.Entrypoint}}|{{json .Config.Cmd}}"
    candidates = []
    for cid in out.split():
        rc, line, _ = ssh(["docker inspect -f %s %s" %
                           (shlex.quote(fmt), shlex.quote(cid))], timeout=10)
        if rc != 0:
            continue
        try:
            pid_s, entry_s, cmd_s = line.strip().split("|", 2)
            pid = int(pid_s)
            argv = (json.loads(entry_s) or []) + (json.loads(cmd_s) or [])
        except (ValueError, json.JSONDecodeError):
            continue
        if not is_serve_argv(argv):
            continue
        candidates.append((pid, flag_value(argv, "-child-home")))
    return candidates


def discover_target():
    """返回 {pid, child_home, roots[{path,mode}], uid, gid}；找不到返回 None。"""
    roots_override = env_roots()
    home_override = os.environ.get("BRIDGE_CHILD_HOME") or None
    pid_override = os.environ.get("BRIDGE_SERVE_PID") or None
    container = os.environ.get("BRIDGE_EXECUTOR_CONTAINER") or None

    candidates = []  # (pid, child_home_hint, trusted)
    if pid_override:
        try:
            candidates.append((int(pid_override), home_override, True))
        except ValueError:
            log("bad BRIDGE_SERVE_PID=%r" % pid_override, key="discover-env")
    if container:
        pid = docker_pid(container)
        if pid is not None:
            candidates.append((pid, home_override, True))
    if not candidates:
        candidates = [(pid, None, False) for pid in serve_pids()]
    if not candidates:
        candidates = [(pid, home, True) for pid, home in docker_serve_candidates()]

    if not candidates:
        log("no bridge serve process found on %s" % _ACTIVE["host"], key="discover-missing")
        return None

    for pid, home_hint, trusted in candidates:
        argv = read_argv(pid)
        home = home_hint
        if argv and is_serve_argv(argv):
            home = flag_value(argv, "-child-home") or home
            trusted = True
        if not trusted:
            log("pid %d is not a bridge serve process" % pid, key="discover-argv")
            continue
        roots = roots_override or roots_for(home)
        existing = []
        for root in roots:
            if not remote_exists(pid, root):
                continue
            mode = "rsync" if same_inode(pid, root) else "tar"
            existing.append({"path": root, "mode": mode})
        if not existing:
            log("pid %d child_home=%s: transcript root missing (%s)" %
                (pid, home or DEFAULT_CHILD_HOME, ", ".join(roots)),
                key="discover-root")
            continue
        owner = (remote_owner(pid, existing[0]["path"])
                 or stat_owner("/proc/%d" % pid) or (0, 0))
        return {
            "pid": pid,
            "child_home": home or DEFAULT_CHILD_HOME,
            "roots": existing,
            "uid": owner[0],
            "gid": owner[1],
        }
    return None


def rmap(name):  # 控制面项目目录名 -> 执行端
    if name.startswith("-home-collin"):
        return "-work" + name[len("-home-collin"):]
    return name


def lmap(name):  # 执行端项目目录名 -> 控制面
    if name.startswith("-work"):
        return "-home-collin" + name[len("-work"):]
    return name


def remote_dirs(pid, root):
    cmd = nsenter_cmd(pid, 'exec /bin/ls -1 "$1"', root)
    rc, out, err = ssh([cmd], timeout=20)
    if rc != 0:
        log("list %s failed: %s" % (root, err.strip()[:200]), key="list")
        return None
    return [x for x in out.splitlines() if x and not x.startswith(".")]


def remote_recent_dirs(pid, root, minutes=30):
    script = ('exec /usr/bin/find "$1" -mindepth 1 -maxdepth 1 -type d '
              '-mmin -%d -print' % minutes)
    rc, out, err = ssh([nsenter_cmd(pid, script, root)], timeout=20)
    if rc != 0:
        log("find recent %s failed: %s" % (root, (err or out).strip()[:200]),
            key="find")
        return None
    return {os.path.basename(x.rstrip("/")) for x in out.splitlines() if x.strip()}


def safe_rel(rel):
    return bool(rel) and not rel.startswith("/") and ".." not in rel.split("/")


def run_pipeline(producer, consumer, stdin_path=None, timeout=180,
                 compress=False, decompress=False):
    """producer stdout -> [zstd] -> consumer stdin。

    返回 (ok, err, stats)；stats.read 为 producer 侧字节，stats.written 为
    consumer 侧字节（压缩时二者分别是明文/线上字节）。stderr 落临时文件，
    避免管道死锁。
    """
    err1 = tempfile.TemporaryFile()
    err2 = tempfile.TemporaryFile()
    fin = open(stdin_path, "rb") if stdin_path else subprocess.DEVNULL
    stats = {"read": 0, "written": 0,
             "transform": "zstd" if (compress or decompress) else "raw"}
    try:
        p1 = subprocess.Popen(producer, stdin=fin, stdout=subprocess.PIPE,
                              stderr=err1)
        p2 = subprocess.Popen(consumer, stdin=subprocess.PIPE,
                              stdout=subprocess.DEVNULL, stderr=err2)
        try:
            if compress:
                read, written = zstd_stream_compress(p1.stdout, p2.stdin)
            elif decompress:
                read, written = zstd_stream_decompress(p1.stdout, p2.stdin)
            else:
                read, written = _copy_stream(p1.stdout, p2.stdin)
            stats["read"], stats["written"] = read, written
            p1.stdout.close()
            p2.stdin.close()
            rc2 = p2.wait(timeout=timeout)
            rc1 = p1.wait(timeout=10)
        except (BrokenPipeError, OSError):
            rc2 = p2.wait(timeout=10)
            rc1 = p1.wait(timeout=10)
        except subprocess.TimeoutExpired:
            p1.kill()
            p2.kill()
            p1.wait()
            p2.wait()
            return False, "timeout", stats
    finally:
        if stdin_path:
            fin.close()
        err1.seek(0)
        err2.seek(0)
        err = (err1.read() + err2.read()).decode("utf-8", "replace").strip()
        err1.close()
        err2.close()
    if rc1 != 0 or rc2 != 0:
        return False, ("producer=%s consumer=%s %s" % (rc1, rc2, err))[:400], stats
    return True, "", stats


def tar_remote_files(pid, base, missing_ok=False):
    """返回 {相对路径: (size, mtime_seconds, dev:ino)}；失败返回 None。"""
    rc, out, err = ssh([nsenter_cmd(pid, TAR_LIST_SCRIPT, base)], timeout=30)
    if rc != 0:
        if missing_ok and "No such file" in err:
            return {}
        log("tar list %s failed: %s" % (base, (err or out).strip()[:200]),
            key="tar-list")
        return None
    prefix = base.rstrip("/") + "/"
    files = {}
    for line in out.splitlines():
        parts = line.split("|", 3)
        if len(parts) != 4:
            continue
        size_s, mtime_s, ino, path = parts
        try:
            size, mtime = int(size_s), int(mtime_s)
        except ValueError:
            continue
        if not path.startswith(prefix):
            continue
        rel = path[len(prefix):]
        if safe_rel(rel):
            files[rel] = (size, mtime, ino)
    return files


def _transfer_pull(pid, remote_path, local_path, offset, length, lane):
    """从远端 offset 处取 length 字节，zstd 过线，按完整 frame 追加落盘。"""
    mode, cap = wire_mode()
    cmd = ("tail -c +%d %s | head -c %d | %s" %
           (offset + 1, shlex.quote(remote_path), length,
            remote_compress_cmd(cap)))
    producer = ssh_base() + [_ACTIVE["host"], "sh", "-c", shlex.quote(cmd)]
    os.makedirs(os.path.dirname(local_path), exist_ok=True)
    raw = {"n": 0}
    wire = 0
    complete = False
    err = ""
    rc = -1
    try:
        p = subprocess.Popen(producer, stdin=subprocess.DEVNULL,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    except Exception as e:
        log("delta pull %s offset=%d spawn failed: %s" %
            (remote_path, offset, e), key="delta-pull-exc")
        return False, 0, 0, mode
    with open(local_path, "ab") as f:
        def on_frame(data):
            f.write(data)
            f.flush()
            raw["n"] += len(data)
        try:
            wire, _n, complete = zstd_frames_decompress(p.stdout, on_frame)
        except Exception as e:
            err = "%s: %s" % (type(e).__name__, e)
        finally:
            p.stdout.close()
            err = (err + " " + p.stderr.read().decode("utf-8", "replace")).strip()
            p.stderr.close()
            rc = p.wait()
    ok = rc == 0 and complete
    if not ok:
        log("delta pull lane=%s offset=%d wire=%d raw=%d complete=%s rc=%s %s" %
            (lane, offset, wire, raw["n"], complete, rc, err[:200]),
            key="delta-pull:" + lane)
    return ok, wire, raw["n"], mode


def _transfer_push(pid, root, remote_dir, rel, local_path, offset, uid, gid,
                   lane):
    """把本地 offset 之后的字节 zstd 过线，远端解压后追加到 transcript。"""
    mode, cap = wire_mode()
    remote_path = (proc_root(pid, root).rstrip("/") + "/" +
                   remote_dir.strip("/") + "/" + rel)
    cmd = (remote_decompress_cmd(cap) + " | " +
           nsenter_cmd(pid, 'exec cat >> "$1"', remote_path,
                       uid=uid, gid=gid))
    consumer = ssh_base() + [_ACTIVE["host"], "sh", "-c", shlex.quote(cmd)]
    wire = raw = 0
    err = ""
    rc = -1
    try:
        p = subprocess.Popen(consumer, stdin=subprocess.PIPE,
                             stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    except Exception as e:
        log("delta push %s spawn failed: %s" % (remote_path, e),
            key="delta-push-exc")
        return False, 0, 0, mode
    try:
        with open(local_path, "rb") as f:
            f.seek(offset)
            while True:
                chunk = f.read(TRANSFER_CHUNK)
                if not chunk:
                    break
                raw += len(chunk)
                data = zstd_compress(chunk) if mode == "zstd" else chunk
                p.stdin.write(data)
                p.stdin.flush()
                wire += len(data)
        p.stdin.close()
        rc = p.wait()
    except (BrokenPipeError, OSError) as e:
        err = str(e)
        try:
            p.stdin.close()
        except Exception:
            pass
        rc = p.wait()
    err = (err + " " + p.stderr.read().decode("utf-8", "replace")).strip()
    p.stderr.close()
    ok = rc == 0
    if not ok:
        log("delta push lane=%s offset=%d wire=%d raw=%d rc=%s %s" %
            (lane, offset, wire, raw, rc, err[:200]), key="delta-push:" + lane)
    return ok, wire, raw, mode


def rsync_pull(pid, root, remote_name, local_name):
    src = "%s:%s/%s/" % (_ACTIVE["host"], proc_root(pid, root), remote_name)
    dst = os.path.join(LOCAL_ROOT, local_name) + "/"
    os.makedirs(dst, exist_ok=True)
    use_zstd = rsync_remote_zstd()
    cmd = rsync_base(compress=use_zstd, stats=True, resume=True) + [
        "--chown=collin:collin", src, dst]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=120,
                           stdin=subprocess.DEVNULL)
        meter_rsync(local_name, "pull", (r.stdout or "") + (r.stderr or ""),
                    "zstd" if use_zstd else "raw")
        if r.returncode != 0:
            log("pull %s/%s -> %s failed: %s" %
                (root, remote_name, local_name,
                 (r.stderr or r.stdout).strip()[:200]), key="pull")
            return False
    except Exception as e:
        log("pull %s/%s -> %s exc: %s" % (root, remote_name, local_name, e),
            key="pull-exc")
        return False
    return True


def tar_pull(pid, root, remote_name, local_name):
    base = root.rstrip("/") + "/" + remote_name
    local_dir = os.path.join(LOCAL_ROOT, local_name)
    os.makedirs(local_dir, exist_ok=True)
    remote_files = tar_remote_files(pid, base)
    if remote_files is None:
        return False
    changed = []
    for rel, (size, mtime, _ino) in remote_files.items():
        try:
            st = os.stat(os.path.join(local_dir, rel))
        except OSError:
            changed.append(rel)
            continue
        if st.st_size != size or int(st.st_mtime) != mtime:
            changed.append(rel)
    if not changed:
        return True
    changed.sort()
    ok = True
    full = []
    for rel in changed:
        size, mtime, ino = remote_files[rel]
        key = "pull|%s|%s|%s|%s" % (_ACTIVE["host"], root, local_name, rel)
        local_path = os.path.join(local_dir, rel)
        try:
            local_size = os.path.getsize(local_path)
        except OSError:
            local_size = 0
        off, _why = plan_pull_offset(offset_get(key), local_size, size,
                                    mtime, ino)
        if off and off >= size:
            offset_set(key, size, size, mtime, ino)
            continue
        if not off:
            full.append(rel)
            continue
        good, wire, raw, mode = _transfer_pull(
            pid, base.rstrip("/") + "/" + rel, local_path, off, size - off,
            local_name)
        meter_record(local_name, "pull", wire, raw, mode)
        if good:
            offset_set(key, off + raw, size, mtime, ino)
        elif raw:
            # 已有完整 frame 落盘：保留进度，下轮从本地前缀继续，绝不重传全量。
            offset_set(key, off + raw, size, mtime, ino)
            ok = False
        else:
            full.append(rel)
            log("delta pull lane=%s rel=%s no-progress; full fallback" %
                (local_name, rel), key="delta-pull-fallback:" + local_name)
    if full:
        batch_ok = False
        err = ""
        listfile = tempfile.NamedTemporaryFile("w", delete=False)
        try:
            listfile.write("\n".join(full) + "\n")
            listfile.close()
            mode, cap = wire_mode()
            remote_cmd = (nsenter_cmd(pid, 'exec /bin/tar -C "$1" -cf - -T -',
                                      base) + " | " + remote_compress_cmd(cap))
            producer = ssh_base() + [_ACTIVE["host"], "sh", "-c",
                                     shlex.quote(remote_cmd)]
            consumer = ["/bin/tar", "-x", "-o", "-C", local_dir]
            batch_ok, err, stats = run_pipeline(
                producer, consumer, stdin_path=listfile.name,
                decompress=(mode == "zstd"))
            meter_record(local_name, "pull", stats["read"],
                         stats["written"], mode)
        finally:
            try:
                listfile.close()
            except Exception:
                pass
            try:
                os.unlink(listfile.name)
            except OSError:
                pass
        if not batch_ok:
            log("tar pull %s -> %s failed: %s" % (base, local_name, err),
                key="tar-pull")
            ok = False
        else:
            for rel in full:
                size, mtime, ino = remote_files[rel]
                offset_set("pull|%s|%s|%s|%s" %
                           (_ACTIVE["host"], root, local_name, rel),
                           size, size, mtime, ino)
    save_offsets()
    return ok


def pull(pid, root, mode, remote_name, local_name):
    if mode == "tar":
        return tar_pull(pid, root, remote_name, local_name)
    return rsync_pull(pid, root, remote_name, local_name)


def ensure_remote_dir(pid, root, remote_dir, uid, gid):
    path = proc_root(pid, root).rstrip("/") + "/" + remote_dir.strip("/")
    rc, _, err = ssh(["mkdir -p %s" % shlex.quote(path)], timeout=10)
    if rc != 0:
        log("mkdir %s failed: %s" % (path, err.strip()[:200]), key="mkdir")
        return False
    rc, _, err = ssh(["chown %d:%d %s" % (uid, gid, shlex.quote(path))],
                     timeout=10)
    if rc != 0:
        log("chown %s failed: %s" % (path, err.strip()[:200]), key="chown")
        return False
    return True


def rsync_push(pid, root, remote_dir, local_path, uid, gid, contents=False,
               only_missing=False):
    if not ensure_remote_dir(pid, root, remote_dir, uid, gid):
        return False
    src = local_path + "/" if contents else local_path
    dst = "%s:%s/%s/" % (_ACTIVE["host"], proc_root(pid, root), remote_dir)
    extra = []
    if only_missing:
        # 反向补缺的安全关键：只创建远端缺失的文件，绝不覆盖远端已有文件。
        extra.append("--ignore-existing")
    use_zstd = rsync_remote_zstd()
    cmd = rsync_base(compress=use_zstd, stats=True,
                     resume=not only_missing) + extra + [
        "--chown=%d:%d" % (uid, gid), src, dst]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=180,
                           stdin=subprocess.DEVNULL)
        meter_rsync(remote_dir, "push", (r.stdout or "") + (r.stderr or ""),
                    "zstd" if use_zstd else "raw")
        if r.returncode != 0:
            log("push %s -> %s/%s failed: %s" %
                (local_path, root, remote_dir,
                 (r.stderr or r.stdout).strip()[:200]), key="push")
            return False
    except Exception as e:
        log("push %s -> %s/%s exc: %s" % (local_path, root, remote_dir, e),
            key="push-exc")
        return False
    return True


def tar_push(pid, root, remote_dir, local_path, uid, gid, contents=False,
             only_missing=False):
    remote_base = root.rstrip("/") + "/" + remote_dir.strip("/")
    if contents:
        local_base = local_path
        rels = []
        for dirpath, _dirnames, filenames in os.walk(local_base):
            for fn in filenames:
                rels.append(os.path.relpath(os.path.join(dirpath, fn), local_base))
    else:
        local_base = os.path.dirname(local_path)
        rels = [os.path.basename(local_path)]
    rels = [rel for rel in rels if safe_rel(rel)]
    if not rels:
        return True
    remote_files = tar_remote_files(pid, remote_base, missing_ok=True)
    if remote_files is None:
        log("tar push list %s failed; refuse to overwrite" % remote_base,
            key="tar-push-list")
        return False
    ok = True
    full = []
    for rel in rels:
        try:
            st = os.stat(os.path.join(local_base, rel))
        except OSError:
            continue
        known = remote_files.get(rel)
        if only_missing:
            # 反向补缺：只推远端缺失的文件，绝不覆盖已有文件。
            if known is None:
                full.append(rel)
            continue
        # 与 rsync --update 一致：只推比远端新的文件，避免覆盖执行端正在
        # 追加的新 transcript（resume 前控制面可能比执行端慢一拍）。
        # mtime 只有秒级精度：同秒追加时 size 变大仍必须继续，不能永久跳过。
        if (known is not None and st.st_size <= known[0] and
                int(st.st_mtime) <= known[1]):
            continue
        if known is not None and st.st_size > known[0]:
            key = "push|%s|%s|%s|%s|%s" % (_ACTIVE["host"], remote_base,
                                          remote_dir.strip("/"), rel, local_base)
            off, _why = plan_push_offset(offset_get(key), st.st_size,
                                        known[0], known[2])
            if off is not None and off < st.st_size:
                good, wire, raw, mode = _transfer_push(
                    pid, root, remote_dir.strip("/"), rel,
                    os.path.join(local_base, rel), off, uid, gid,
                    remote_dir)
                meter_record(remote_dir, "push", wire, raw, mode)
                if good:
                    offset_set(key, st.st_size, st.st_size,
                               int(st.st_mtime), known[2])
                    continue
                if raw:
                    offset_set(key, min(off + raw, st.st_size), st.st_size,
                               int(st.st_mtime), known[2])
                    ok = False
                    continue
                log("delta push lane=%s rel=%s no-progress; full fallback" %
                    (remote_dir, rel), key="delta-push-fallback:" + remote_dir)
        full.append(rel)
    if not full:
        save_offsets()
        return ok
    full.sort()
    mk = nsenter_cmd(pid, '/bin/mkdir -p "$1"', remote_base, uid=uid, gid=gid)
    rc, _, err = ssh([mk], timeout=10)
    if rc != 0:
        log("tar mkdir %s failed: %s" % (remote_base, err.strip()[:200]),
            key="tar-mkdir")
        return False
    listfile = tempfile.NamedTemporaryFile("w", delete=False)
    batch_ok = False
    try:
        listfile.write("\n".join(full) + "\n")
        listfile.close()
        mode, cap = wire_mode()
        producer = ["/bin/tar", "-C", local_base, "-cf", "-", "-T",
                    listfile.name]
        remote_cmd = (remote_decompress_cmd(cap) + " | " +
                      nsenter_cmd(pid, 'exec /bin/tar -C "$1" -x -o -f -',
                                  remote_base, uid=uid, gid=gid))
        consumer = ssh_base() + [_ACTIVE["host"], "sh", "-c",
                                 shlex.quote(remote_cmd)]
        batch_ok, err, stats = run_pipeline(
            producer, consumer, compress=(mode == "zstd"))
        meter_record(remote_dir, "push", stats["written"], stats["read"],
                     mode)
    finally:
        try:
            listfile.close()
        except Exception:
            pass
        try:
            os.unlink(listfile.name)
        except OSError:
            pass
    if not batch_ok:
        log("tar push %s -> %s failed: %s" % (local_path, remote_base, err),
            key="tar-push")
        save_offsets()
        return False
    # 刷新远端 inode/mtime，下一轮才能安全续传而不是每轮全量。
    after = tar_remote_files(pid, remote_base, missing_ok=True) or {}
    for rel in full:
        meta = after.get(rel)
        if meta is None:
            continue
        try:
            st = os.stat(os.path.join(local_base, rel))
        except OSError:
            continue
        offset_set("push|%s|%s|%s|%s|%s" %
                   (_ACTIVE["host"], remote_base, remote_dir.strip("/"), rel,
                    local_base),
                   st.st_size, meta[0], meta[1], meta[2])
    save_offsets()
    return ok


def push(pid, root, mode, remote_dir, local_path, uid, gid, contents=False,
         only_missing=False):
    if mode == "tar":
        return tar_push(pid, root, remote_dir, local_path, uid, gid, contents,
                        only_missing)
    return rsync_push(pid, root, remote_dir, local_path, uid, gid, contents,
                      only_missing)


def encode_cwd(cwd):
    return cwd.rstrip("/").replace("/", "-")


def remote_cwd_for(cwd):
    """按 bridge path_map 把控制面 cwd 映射到执行端 cwd。"""
    try:
        with open(os.path.expanduser("~/.config/bridge/backends.json")) as f:
            pm = (json.load(f) or {}).get("path_map") or {}
    except Exception:
        pm = {}
    best = None
    for local, remote in pm.items():
        local = local.rstrip("/")
        if cwd == local or cwd.startswith(local + "/"):
            if best is None or len(local) > len(best[0]):
                best = (local, remote.rstrip("/"))
    if best:
        return best[1] + cwd[len(best[0]):]
    return cwd


def find_session_file(sid):
    """返回 (project_dir_name, path)；优先精确当前 cwd 的 project 由调用方指定。"""
    if not os.path.isdir(LOCAL_ROOT):
        return None
    for name in os.listdir(LOCAL_ROOT):
        p = os.path.join(LOCAL_ROOT, name, sid + ".jsonl")
        if os.path.isfile(p):
            return name, p
    return None


def push_session(sid, cwd):
    """把控制面某会话的 transcript 推到执行端对应 project dir（resume 前调用）。"""
    if not sid or not cwd:
        return 1
    ctrl_dir = encode_cwd(cwd)
    path = os.path.join(LOCAL_ROOT, ctrl_dir, sid + ".jsonl")
    if not os.path.isfile(path):
        found = find_session_file(sid)
        if not found:
            log("push-session %s: no local transcript" % sid, key="push-session")
            return 1
        ctrl_dir, path = found
    target = discover_target()
    if target is None:
        log("push-session %s: serve target not found" % sid, key="push-session")
        return 1
    pid = target["pid"]
    entry = target["roots"][0]
    remote_dir = encode_cwd(remote_cwd_for(cwd))
    if not push(pid, entry["path"], entry["mode"], remote_dir, path,
                target["uid"], target["gid"]):
        return 1
    sub = os.path.join(LOCAL_ROOT, ctrl_dir, sid)
    if os.path.isdir(sub):
        push(pid, entry["path"], entry["mode"], remote_dir + "/" + sid, sub,
             target["uid"], target["gid"], contents=True)
    log("push-session %s -> %s ok (mode=%s)" %
        (sid, remote_dir, entry["mode"]), key="push-session")
    return 0


def backfill_missing(target):
    """控制面 -> 执行端反向补缺：把控制面 -work-* 目录里远端缺失的文件补回去。

    只创建远端缺失的文件（rsync --ignore-existing / tar 缺失才推），绝不
    覆盖远端已有文件——活跃 transcript 不受影响。用于执行端容器重建/清理后，
    控制面的 transcript 副本自动补回远端，resume 不再因远端无文件而失败。
    返回成功补缺的目录数（best-effort：单个目录失败只记日志，不抛错）。
    """
    if not os.path.isdir(LOCAL_ROOT):
        return 0
    pid = target["pid"]
    uid, gid = target["uid"], target["gid"]
    done = 0
    for entry in target["roots"]:
        root, mode = entry["path"], entry["mode"]
        for name in sorted(os.listdir(LOCAL_ROOT)):
            if not name.startswith("-work") or name.startswith(SKIP_PREFIXES):
                continue
            local_path = os.path.join(LOCAL_ROOT, name)
            if not os.path.isdir(local_path):
                continue
            if push(pid, root, mode, name, local_path, uid, gid,
                    contents=True, only_missing=True):
                done += 1
            else:
                log("backfill %s -> %s failed" % (name, root), key="backfill")
    return done


def cycle(target):
    global _cycle_count
    _cycle_count += 1
    if not os.path.isdir(LOCAL_ROOT):
        return True
    pid = target["pid"]
    ok = True
    recent = set()
    for entry in target["roots"]:
        found = remote_recent_dirs(pid, entry["path"])
        if found is None:
            ok = False
        else:
            recent |= found
    seen = set()
    for entry in target["roots"]:
        root, mode = entry["path"], entry["mode"]
        names = remote_dirs(pid, root)
        if names is None:
            ok = False
            continue
        for name in names:
            if name in (".", "..") or "/" in name:
                continue
            if name.startswith(SKIP_PREFIXES) or name in seen:
                continue
            # 执行端 -> 控制面：-work-* 永远同步（resume 的关键），-tmp-* 只同步最近活跃的
            if not (name.startswith("-work") or name in recent):
                continue
            seen.add(name)
            primary = lmap(name)
            if not pull(pid, root, mode, name, primary):
                ok = False
            if primary != name:
                # codeg adapter 的 bg-watch 使用远端 cwd 编码（-work-*），本地也留一份
                if not pull(pid, root, mode, name, name):
                    ok = False
    # 控制面 -> 执行端不再批量推：resume 前由 wrapper 调 `push-session <sid> <cwd>`。
    # 例外：反向补缺——执行端重建/清理后远端缺失的文件，由控制面副本补回。
    # 只建缺失文件（--ignore-existing），不覆盖远端已有文件；每 20 轮跑一次。
    if _cycle_count % BACKFILL_EVERY_CYCLES == 0:
        try:
            n = backfill_missing(target)
            log("backfill cycle=%d dirs=%d" % (_cycle_count, n), key="backfill")
        except Exception as e:
            log("backfill error: %s: %s" % (type(e).__name__, e),
                key="backfill-exc")
            ok = False
    return ok


def _load_targets_or_die():
    """加载目标；配置非法时 fail-closed（返回 None 表示应退出）。"""
    try:
        return executor_target.resolve_targets()
    except executor_target.ConfigError as e:
        log("executor config invalid (fail-closed): %s" % e, key="config-invalid")
        sys.stderr.write("claude-transcript-sync: 执行端配置非法（fail-closed）：%s\n" % e)
        return None


def _activate(t):
    _ACTIVE["host"] = t["dest"]
    _ACTIVE["port"] = t.get("port") or executor_target.DEFAULT_SSH_PORT


def _sync_step(state, t):
    """对单个目标跑一轮 rediscover+cycle；不抛错（失败隔离）。返回是否就绪。"""
    now = time.time()
    tgt = state["target"]
    if tgt is None or now - state["discovered_at"] >= REDISCOVER_SECONDS:
        new_target = discover_target()
        state["discovered_at"] = now
        if new_target is None:
            state["target"] = None
            state["failures"] += 1
            if state["failures"] >= 2:
                # 连续失败常见于容器重建后旧 mux/旧 PID 挂死；断开重连
                log("resetting stale ssh control master", key="mux-reset:" + t["name"])
                reset_ssh_master()
                state["failures"] = 0
            log("serve target not available on %s; retry in %ds" %
                (_ACTIVE["host"], RETRY_SECONDS),
                key="target-missing:" + t["name"])
            return False
        state["failures"] = 0
        if new_target != tgt:
            log("target name=%s pid=%d child_home=%s roots=%s uid=%d gid=%d" %
                (t["name"], new_target["pid"], new_target["child_home"],
                 ",".join("%s(%s)" % (r["path"], r["mode"])
                          for r in new_target["roots"]),
                 new_target["uid"], new_target["gid"]),
                key="target:" + t["name"])
        state["target"] = new_target
        tgt = new_target
    try:
        ok = cycle(tgt)
    except Exception as e:
        log("cycle error name=%s: %s: %s" %
            (t["name"], type(e).__name__, e), key="cycle-exc:" + t["name"])
        ok = False
    if not ok:
        # PID/容器可能已变：下一轮立即重新发现，而不是继续撞旧 PID
        log("cycle incomplete name=%s; rediscovering" % t["name"],
            key="cycle-incomplete:" + t["name"])
        state["target"] = None
    return ok


def main():
    os.makedirs(STATE, exist_ok=True)
    args = sys.argv[1:]
    if args and args[0] == "push-session":
        if len(args) < 3:
            sys.stderr.write(
                "usage: claude-transcript-sync push-session <session-id> <cwd>\n")
            return 2
        return push_session(args[1], args[2])

    targets = _load_targets_or_die()
    if targets is None:
        return 1  # fail-closed：配置非法，拒绝启动

    if args and args[0] in ("--discover", "--check", "--once"):
        # 单发路径用第一个目标（无目标时 _ACTIVE["host"] 保持 None -> discover 返回 None）。
        if targets:
            _activate(targets[0])
        target = discover_target()
        print(json.dumps(target, ensure_ascii=False))
        if target is None:
            return 1
        if args[0] == "--discover":
            return 0
        return 0 if cycle(target) else 1

    log("start pid=%d targets=%d" % (os.getpid(), len(targets)))
    if not targets:
        # 无目标配置：空转健康——不连任何主机、不刷错日志、进程保活。
        log("no executor target configured; idle (not connecting)",
            key="idle-no-target")
        while True:
            time.sleep(REDISCOVER_SECONDS)

    # 逐目标隔离：每轮遍历所有目标，各目标独立 rediscover/cycle 状态与退避，
    # 单目标失败只影响它自己（异常在 _sync_step / 此处被隔离），不拖垮其他目标或进程。
    states = {t["name"]: {"target": None, "discovered_at": 0.0, "failures": 0}
              for t in targets}
    while True:
        for t in targets:
            _activate(t)
            try:
                _sync_step(states[t["name"]], t)
            except Exception as e:
                log("target loop error name=%s: %s: %s" %
                    (t["name"], type(e).__name__, e),
                    key="target-loop-exc:" + t["name"])
        time.sleep(3)


if __name__ == "__main__":
    sys.exit(main())
