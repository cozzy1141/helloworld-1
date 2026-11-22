#!/usr/bin/python3
"""Claude transcript 双向同步：控制面 ~/.claude/projects ↔ 执行端容器 /tmp/.claude/projects.

执行端 CLI 的 HOME 是容器里的 /tmp，transcript 在 /tmp/.claude/projects（容器私有，
host 只能经 /proc/<serve-pid>/root 或 nsenter 访问）。控制面 codeg adapter 的
--resume / load_session 需要同一份 transcript，所以：
  - 控制面 -home-collin-<x>  ↔  执行端 -work-<x>   （bridge path_map /home/collin -> /work）
  - 其它目录同名同步（-tmp-* 等）
执行端同步通过 SSH root + `nsenter -t <serve-pid> -m rsync` 进入容器 mount namespace，
不需要在容器里安装 rsync。

由 offload-keepalive.sh 常驻；每 2s 增量 rsync。只复制更新的文件，不删除。
"""
import json
import os
import subprocess
import sys
import time

HOST = os.environ.get("BRIDGE_EXECUTOR", "root@8.219.203.228")
LOCAL_ROOT = os.path.expanduser("~/.claude/projects")
REMOTE_ROOT = "/tmp/.claude/projects"
STATE = os.path.expanduser("~/.local/state/bridge")
LOG = os.path.join(STATE, "claude-transcript-sync.log")
SSH_BASE = [
    "ssh", "-o", "StrictHostKeyChecking=accept-new", "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15",
    "-o", "ControlMaster=auto",
    "-o", "ControlPath=/tmp/claude-transcript-sync-%r@%h:%p",
    "-o", "ControlPersist=60",
]
RSYNC_BASE = [
    "rsync", "-a", "--update", "--timeout=30",
    "-e", " ".join(SSH_BASE),
]


def log(msg):
    try:
        if os.path.exists(LOG) and os.path.getsize(LOG) > 2 * 1024 * 1024:
            os.replace(LOG, LOG + ".1")
        with open(LOG, "a") as f:
            f.write("%s %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%S"), msg))
    except Exception:
        pass


def ssh(args, timeout=20):
    try:
        r = subprocess.run(SSH_BASE + [HOST] + args, capture_output=True,
                           text=True, timeout=timeout, stdin=subprocess.DEVNULL)
        return r.returncode, r.stdout, r.stderr
    except Exception as e:
        return 1, "", str(e)


def serve_pid():
    # 用 [[:space:]] 避免 SSH 远端 shell 把 pattern 拆成两个词
    rc, out, _ = ssh(["/usr/bin/pgrep", "-f", "bridge[[:space:]]serve"])
    if rc != 0:
        return None
    for line in out.splitlines():
        line = line.strip()
        if line.isdigit():
            return int(line)
    return None


def rmap(name):  # 控制面项目目录名 -> 执行端
    if name.startswith("-home-collin"):
        return "-work" + name[len("-home-collin"):]
    return name


def lmap(name):  # 执行端项目目录名 -> 控制面
    if name.startswith("-work"):
        return "-home-collin" + name[len("-work"):]
    return name


def remote_dirs(sp):
    rc, out, err = ssh([
        "/usr/bin/nsenter", "-t", str(sp), "-m", "/bin/ls", "-1", REMOTE_ROOT,
    ])
    if rc != 0:
        log("list remote failed: %s" % err.strip()[:200])
        return []
    return [x.strip() for x in out.splitlines() if x.strip() and not x.startswith(".")]


def push(local_name, remote_name, sp):
    src = os.path.join(LOCAL_ROOT, local_name) + "/"
    dst = "%s:%s/%s/" % (HOST, REMOTE_ROOT, remote_name)
    cmd = RSYNC_BASE + [
        "--chown=runner:runner",
        "--rsync-path=/usr/bin/nsenter -t %d -m /usr/bin/rsync" % sp,
        src, dst,
    ]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=60, stdin=subprocess.DEVNULL)
        if r.returncode != 0:
            log("push %s -> %s failed: %s" % (local_name, remote_name,
                                              (r.stderr or r.stdout).strip()[:200]))
    except Exception as e:
        log("push %s -> %s exc: %s" % (local_name, remote_name, e))


def pull(remote_name, local_name, sp):
    src = "%s:%s/%s/" % (HOST, REMOTE_ROOT, remote_name)
    dst = os.path.join(LOCAL_ROOT, local_name) + "/"
    os.makedirs(dst, exist_ok=True)
    cmd = RSYNC_BASE + [
        "--chown=collin:collin",
        "--rsync-path=/usr/bin/nsenter -t %d -m /usr/bin/rsync" % sp,
        src, dst,
    ]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=60, stdin=subprocess.DEVNULL)
        if r.returncode != 0:
            log("pull %s -> %s failed: %s" % (remote_name, local_name,
                                              (r.stderr or r.stdout).strip()[:200]))
    except Exception as e:
        log("pull %s -> %s exc: %s" % (remote_name, local_name, e))


RECENT_SECONDS = 30 * 60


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
            log("push-session %s: no local transcript" % sid)
            return 1
        ctrl_dir, path = found
    sp = serve_pid()
    if sp is None:
        log("push-session %s: serve pid not found" % sid)
        return 1
    remote_dir = encode_cwd(remote_cwd_for(cwd))
    dst = "%s:%s/%s/" % (HOST, REMOTE_ROOT, remote_dir)
    cmd = RSYNC_BASE + [
        "--chown=runner:runner",
        "--rsync-path=/usr/bin/nsenter -t %d -m /usr/bin/rsync" % sp,
        path, dst,
    ]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=180, stdin=subprocess.DEVNULL)
        if r.returncode != 0:
            log("push-session %s -> %s failed: %s" % (sid, remote_dir,
                                                      (r.stderr or r.stdout).strip()[:200]))
            return 1
    except Exception as e:
        log("push-session %s -> %s exc: %s" % (sid, remote_dir, e))
        return 1
    sub = os.path.join(LOCAL_ROOT, ctrl_dir, sid)
    if os.path.isdir(sub):
        cmd = RSYNC_BASE + [
            "--chown=runner:runner",
            "--rsync-path=/usr/bin/nsenter -t %d -m /usr/bin/rsync" % sp,
            sub + "/", dst + sid + "/",
        ]
        try:
            subprocess.run(cmd, capture_output=True, text=True, timeout=180, stdin=subprocess.DEVNULL)
        except Exception as e:
            log("push-session %s subdir exc: %s" % (sid, e))
    log("push-session %s -> %s ok" % (sid, remote_dir))
    return 0
# 测试目录不同步，避免把日志/临时会话到处复制
SKIP_PREFIXES = ("-tmp-claude-offload-test", "-tmp-claude-offload-final")


def recent_files(root, cutoff):
    out = []
    for dirpath, _dirnames, filenames in os.walk(root):
        for fn in filenames:
            p = os.path.join(dirpath, fn)
            try:
                if os.stat(p).st_mtime >= cutoff:
                    out.append(os.path.relpath(p, root))
            except OSError:
                pass
    return out


def push_recent(local_name, remote_name, sp):
    root = os.path.join(LOCAL_ROOT, local_name)
    files = recent_files(root, time.time() - RECENT_SECONDS)
    if not files:
        return
    src = root + "/"
    dst = "%s:%s/%s/" % (HOST, REMOTE_ROOT, remote_name)
    cmd = RSYNC_BASE + [
        "--chown=runner:runner",
        "--rsync-path=/usr/bin/nsenter -t %d -m /usr/bin/rsync" % sp,
        "--files-from=-", src, dst,
    ]
    try:
        r = subprocess.run(cmd, input="\n".join(files) + "\n",
                           capture_output=True, text=True, timeout=120)
        if r.returncode != 0:
            log("push %s (%d files) -> %s failed: %s" %
                (local_name, len(files), remote_name,
                 (r.stderr or r.stdout).strip()[:200]))
    except Exception as e:
        log("push %s -> %s exc: %s" % (local_name, remote_name, e))


def remote_recent_dirs(sp):
    rc, out, err = ssh([
        "/usr/bin/nsenter", "-t", str(sp), "-m", "/usr/bin/find", REMOTE_ROOT,
        "-mindepth", "1", "-maxdepth", "1", "-type", "d",
        "-mmin", "-30", "-printf", "%f\n",
    ], timeout=20)
    if rc != 0:
        log("find recent remote failed: %s" % (err or out).strip()[:200])
        return set()
    return {x.strip() for x in out.splitlines() if x.strip()}


def cycle(sp):
    if not os.path.isdir(LOCAL_ROOT):
        return
    local = [x for x in os.listdir(LOCAL_ROOT)
             if os.path.isdir(os.path.join(LOCAL_ROOT, x)) and not x.startswith(".")]
    # 执行端 -> 控制面：-work-* 永远同步（resume 的关键），-tmp-* 只同步最近活跃的
    recent = remote_recent_dirs(sp)
    for name in remote_dirs(sp):
        if name.startswith(SKIP_PREFIXES):
            continue
        if not (name.startswith("-work") or name in recent):
            continue
        primary = lmap(name)
        pull(name, primary, sp)
        if primary != name:
            # codeg adapter 的 bg-watch 使用远端 cwd 编码（-work-*），本地也留一份
            pull(name, name, sp)
    # 控制面 -> 执行端不再批量推：resume 前由 wrapper 调 `push-session <sid> <cwd>`。
    # 只保留最近文件推送函数供手工/后续使用，不在守护循环里跑。


def main():
    os.makedirs(STATE, exist_ok=True)
    if len(sys.argv) >= 2 and sys.argv[1] == "push-session":
        if len(sys.argv) < 4:
            sys.stderr.write("usage: claude-transcript-sync push-session <session-id> <cwd>\n")
            return 2
        return push_session(sys.argv[2], sys.argv[3])
    log("start pid=%d host=%s" % (os.getpid(), HOST))
    sp = None
    while True:
        if sp is None:
            sp = serve_pid()
            if sp is None:
                log("serve pid not found; retry")
                time.sleep(5)
                continue
            log("serve pid=%d" % sp)
        try:
            cycle(sp)
        except Exception as e:
            log("cycle error: %s: %s" % (type(e).__name__, e))
        time.sleep(3)


if __name__ == "__main__":
    main()
