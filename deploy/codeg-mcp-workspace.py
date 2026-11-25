#!/usr/bin/python3
"""Workspace MCP aggregator (control plane).

控制面 relay 不再直接拉起 codeg-mcp，而是拉起本进程：
  - 代理真正的 codeg-mcp 的 MCP stdio（tools/list 合并）；
  - 额外暴露 workspace_* 工具：
      workspace_info / workspace_resolve
      workspace_read / workspace_write / workspace_list / workspace_grep
      workspace_bash      在**执行端**跑命令（控制面路径自动翻译）
      workspace_control_bash 在**控制面**跑命令（执行端路径自动翻译）
      workspace_sync      控制面 <-> 执行端双向同步
  - 路径按 bridge path_map 翻译（/home/collin/<x> <-> /work/<x>）；
  - workspace_bash 执行前后做增量同步（较新者胜，不删除）；
  - codeg-mcp 的 --token 原样传递，host tools 语义不变；--parent-pid 在拉起
    codeg-mcp 前去掉：relay 容器与宿主共享 PID 命名空间（PidMode=host），
    codeg 的 pid 在宿主上通常不存在，codeg-mcp 会误判父进程已死而立即退出
    （"parent process exited, shutting down"），导致 MCP 请求 60 秒超时。

环境（由 codeg-mcp-relay.py 注入）：
  CODEG_REMOTE_CWD   执行端 CLI 的 cwd，例如 /work/bridge
  CODEG_REMOTE_HOME  执行端 CLI 的 HOME，例如 /tmp
  CODEG_BRIDGE_CONFIG /home/collin/.config/bridge/backends.json
  BRIDGE_EXECUTOR    root@执行端（rsync/ssh 用）
  WORKSPACE_ALLOW_CONTROL_BASH=1 才暴露 workspace_control_bash
"""
import fcntl
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor

MCP_BIN = os.environ.get("CODEG_MCP_BIN", "/usr/local/bin/codeg-mcp")
BRIDGE_BIN = os.environ.get("CODEG_BRIDGE_BIN", "/home/collin/.local/bin/bridge")
CONFIG = os.environ.get("CODEG_BRIDGE_CONFIG",
                        "/home/collin/.config/bridge/backends.json")
EXECUTOR = os.environ.get("BRIDGE_EXECUTOR", "root@8.219.203.228")
STATE = os.path.expanduser("~/.local/state/bridge")
LOG = os.path.join(STATE, "workspace-mcp.log")
LOCAL_HOME = os.path.expanduser("~") or "/home/collin"
REMOTE_CWD = os.environ.get("CODEG_REMOTE_CWD", "")
REMOTE_HOME = os.environ.get("CODEG_REMOTE_HOME", "") or "/tmp"
MAX_TOOL_BYTES = 1024 * 1024
MAX_CMD_BYTES = 8 * 1024 * 1024
AUTO_SYNC = os.environ.get("WORKSPACE_AUTO_SYNC", "1") == "1"
CONTROL_BASH = os.environ.get("WORKSPACE_ALLOW_CONTROL_BASH", "1") == "1"
SYNC_LOCK = os.path.join(STATE, "workspace-sync.lock")
RELOAD_MARK = os.path.join(STATE, "workspace-mcp.reload")

EXCLUDES = [
    ".git", "node_modules", "target", "dist", "build", ".venv", "venv",
    "__pycache__", "*.pyc", ".offload-test", ".pytest_cache", ".mypy_cache",
    ".cache", "*.tmp", "*.swp", ".DS_Store", "/bridge",
]
SSH_E = ("ssh -o StrictHostKeyChecking=accept-new -o BatchMode=yes "
         "-o ConnectTimeout=10 -o ServerAliveInterval=15")


def log(msg):
    try:
        os.makedirs(STATE, exist_ok=True)
        if os.path.exists(LOG) and os.path.getsize(LOG) > 2 * 1024 * 1024:
            os.replace(LOG, LOG + ".1")
        with open(LOG, "a") as f:
            f.write("%s %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%S"), msg))
    except Exception:
        pass


def load_path_map():
    try:
        with open(CONFIG) as f:
            pm = (json.load(f) or {}).get("path_map") or {}
    except Exception:
        pm = {}
    if not pm:
        pm = {LOCAL_HOME: "/work"}
    return pm


PATH_MAP = load_path_map()


def _pairs():
    """(local, remote) pairs, longest local prefix first."""
    out = []
    for local, remote in PATH_MAP.items():
        if not isinstance(local, str) or not isinstance(remote, str):
            continue
        out.append((local.rstrip("/"), remote.rstrip("/")))
    out.sort(key=lambda x: len(x[0]), reverse=True)
    return out


def apply_map(p, src_idx):
    """Translate an absolute path using PATH_MAP; src_idx 0=local->remote."""
    if not p:
        return p
    for local, remote in _pairs():
        src, dst = (local, remote) if src_idx == 0 else (remote, local)
        if p == src or p.startswith(src + "/"):
            return dst + p[len(src):]
    return p


def remote_to_local(p):
    return apply_map(os.path.expanduser(p), 1)


def local_to_remote(p):
    return apply_map(os.path.expanduser(p), 0)


def to_local(p):
    """Accept either spelling; return the control-plane path."""
    p = os.path.expanduser(p)
    # If it already resolves on the control plane, keep it.
    if os.path.exists(p):
        return p
    q = remote_to_local(p)
    return q


def to_remote(p):
    p = os.path.expanduser(p)
    return local_to_remote(p)


def translate_command(cmd):
    """Translate control-plane paths in a shell command to executor paths."""
    for local, remote in _pairs():
        if local == remote:
            continue
        # 只替换完整路径前缀：/home/collin/bridge 或 /home/collin$
        cmd = re.sub(re.escape(local) + r"(?=/|$|\s|['\"]|;|&|\||\)|,)",
                     lambda m, r=remote: r, cmd)
    return cmd


def translate_output(s):
    if not s:
        return ""
    for local, remote in _pairs():
        if local == remote:
            continue
        # 只替换完整路径前缀，避免把 /workspace 之类误改。
        s = re.sub(re.escape(remote) + r"(?=/|$|\s|['\"]|;|&|\||\)|,)",
                   lambda m, l=local: l, s)
    return s


REMOTE_ROOT = REMOTE_CWD.rstrip("/") if REMOTE_CWD else ""
LOCAL_ROOT = remote_to_local(REMOTE_ROOT) if REMOTE_ROOT else LOCAL_HOME
LOCAL_PREFIX = max(PATH_MAP, key=lambda x: len(x)).rstrip("/") if PATH_MAP else LOCAL_HOME
REMOTE_PREFIX = PATH_MAP.get(LOCAL_PREFIX, "/work").rstrip("/")
SYNC_ROOT = LOCAL_ROOT if LOCAL_ROOT.startswith(LOCAL_PREFIX) else ""


def syncable():
    return bool(SYNC_ROOT and REMOTE_ROOT and
                (REMOTE_ROOT == REMOTE_PREFIX or REMOTE_ROOT.startswith(REMOTE_PREFIX + "/")))


INSTRUCTIONS = (
    "This session runs the Claude CLI on the executor, but the workspace lives on "
    "the control plane. **Use the workspace_* tools for ALL file and shell work.**\n"
    "\n"
    "Path spellings: the same file has two names — control plane `{lp}/...` and "
    "executor `{rp}/...`. Both are accepted by the workspace_* tools. The executor "
    "normally installs a path mirror ({lp} -> {rp}, deploy/exec-path-mirror.sh), so "
    "native Read/Write/Edit/Bash accept both spellings too; if a native path fails, "
    "fall back to workspace_read/workspace_bash.\n"
    "- workspace_read / workspace_write / workspace_list / workspace_grep operate on "
    "the control-plane workspace (absolute paths as shown in the conversation).\n"
    "- workspace_bash runs on the executor: control paths in the command are "
    "translated, the workspace is synced before/after, and output paths are "
    "translated back.\n"
    "- workspace_control_bash runs on the control plane (local fs, local tools, "
    "git/go/python there). Executor paths are translated.\n"
    "- workspace_sync syncs both directions (newer file wins; never deletes).\n"
    "- workspace_resolve shows how a path maps between the two hosts.\n"
    "Prefer workspace_bash/workspace_control_bash over native Bash when the command "
    "uses absolute paths or must touch the control-plane workspace."
)


def _sync():
    if not syncable():
        return (False, "workspace is not under a syncable path_map root")
    os.makedirs(STATE, exist_ok=True)
    fd = os.open(SYNC_LOCK, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return (True, "sync busy (another call holds the lock)")
        excl = []
        for e in EXCLUDES:
            excl += ["--exclude", e]
        return _rsync(excl)
    finally:
        os.close(fd)


def _rsync(excl):
    """Bidirectional, newer-wins, non-deleting sync of the workspace subdir."""
    # 执行端 -> 控制面（执行端原生工具的新改动）
    src = "%s:%s/" % (EXECUTOR, REMOTE_ROOT.rstrip("/"))
    dst = SYNC_ROOT.rstrip("/") + "/"
    ok1, msg1 = _rsync_one(excl + ["--update", "--chown=collin:collin"], src, dst)
    # 控制面 -> 执行端（workspace_write / 本地编辑）
    src2 = SYNC_ROOT.rstrip("/") + "/"
    dst2 = "%s:%s/" % (EXECUTOR, REMOTE_ROOT.rstrip("/"))
    ok2, msg2 = _rsync_one(excl + ["--update", "--chown=runner:runner"], src2, dst2)
    if ok1 and ok2:
        return (True, "")
    return (False, "; ".join(x for x in (msg1, msg2) if x)[:400])


def _rsync_one(args, src, dst, timeout=60):
    cmd = ["rsync", "-a", "--timeout=30"] + args + ["-e", SSH_E, src, dst]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        if r.returncode != 0:
            msg = (r.stderr or r.stdout).strip()[:300]
            log("rsync failed: %s" % msg)
            return False, msg
        return True, ""
    except Exception as e:
        log("rsync exc: %s" % e)
        return False, str(e)


def push_file(path):
    if not syncable():
        return False, "not syncable"
    try:
        rel = os.path.relpath(path, SYNC_ROOT)
    except Exception:
        return False, "bad path"
    if rel.startswith(".."):
        return False, "outside workspace"
    excl = []
    for e in EXCLUDES:
        excl += ["--exclude", e]
    src = SYNC_ROOT.rstrip("/") + "/./" + rel
    dst = "%s:%s/" % (EXECUTOR, REMOTE_ROOT.rstrip("/"))
    return _rsync_one(excl + ["--relative", "--update", "--chown=runner:runner"],
                      src, dst, timeout=60)


def _limit(text, limit=MAX_CMD_BYTES):
    if text is None:
        return ""
    if len(text) > limit:
        return text[:limit] + "\n...[truncated %d bytes]" % (len(text) - limit)
    return text


def bridge_exec(command, cwd=None, timeout=120):
    """Run a shell command on the executor through the bridge relay."""
    remote_cwd = to_remote(cwd or LOCAL_ROOT)
    home = REMOTE_HOME or "/tmp"
    cmd = "export HOME=%s; cd %s; %s" % (home, remote_cwd, command)
    argv = [BRIDGE_BIN, "exec", "-backend", "agent", "-config", CONFIG,
            "-cwd", remote_cwd, "-timeout", str(timeout), "--",
            "/bin/sh", "-lc", cmd]
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=timeout + 20)
        return r.returncode, translate_output(_limit(r.stdout)), translate_output(_limit(r.stderr))
    except subprocess.TimeoutExpired:
        return 124, "", "workspace_bash timeout after %ss" % timeout
    except Exception as e:
        return 1, "", "%s: %s" % (type(e).__name__, e)


def control_exec(command, cwd=None, timeout=120):
    """Run a shell command on the control plane (local fs, git, go, python...)."""
    local_cwd = to_local(cwd or LOCAL_ROOT)
    if not os.path.isdir(local_cwd):
        local_cwd = LOCAL_ROOT if os.path.isdir(LOCAL_ROOT) else "/home/collin"
    cmd = command.replace("{{cwd}}", local_cwd)
    env = dict(os.environ)
    env["HOME"] = LOCAL_HOME
    env["PATH"] = ":".join(filter(None, [
        os.path.join(LOCAL_HOME, ".local/bin"),
        "/usr/local/bin", "/usr/local/go/bin", "/usr/bin", "/bin",
        env.get("PATH", ""),
    ]))
    try:
        r = subprocess.run(["/bin/bash", "-c", cmd], cwd=local_cwd, env=env,
                           capture_output=True, text=True, timeout=timeout)
        return r.returncode, _limit(r.stdout), _limit(r.stderr)
    except subprocess.TimeoutExpired:
        return 124, "", "workspace_control_bash timeout after %ss" % timeout
    except Exception as e:
        return 1, "", "%s: %s" % (type(e).__name__, e)


def text_result(text, is_error=False):
    if len(text) > MAX_TOOL_BYTES:
        text = text[:MAX_TOOL_BYTES] + "\n...[truncated]"
    return {"content": [{"type": "text", "text": text}], "isError": is_error}


def _excluded(name):
    for e in EXCLUDES:
        if e.startswith("/"):
            continue
        if e.startswith("*"):
            if name.endswith(e[1:]):
                return True
        elif name == e:
            return True
    return False


def _atomic_write(path, content):
    d = os.path.dirname(path) or "."
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".ws-", dir=d)
    try:
        with os.fdopen(fd, "w") as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            try:
                os.unlink(tmp)
            except OSError:
                pass


def handle_workspace_tool(name, a):
    try:
        if name == "workspace_info":
            return text_result(json.dumps({
                "control_host": os.uname().nodename,
                "local_root": LOCAL_ROOT,
                "remote_root": REMOTE_ROOT,
                "remote_cwd": REMOTE_CWD,
                "remote_home": REMOTE_HOME,
                "path_map": PATH_MAP,
                "syncable": syncable(),
                "auto_sync": AUTO_SYNC,
                "control_bash": CONTROL_BASH,
                "spellings": {
                    "control": LOCAL_ROOT,
                    "executor": REMOTE_ROOT,
                },
            }, indent=2))
        if name == "workspace_resolve":
            p = a.get("path") or ""
            return text_result(json.dumps({
                "input": p,
                "control": to_local(p),
                "executor": to_remote(p),
            }, indent=2))
        if name == "workspace_read":
            p = to_local(a["path"])
            off = max(0, int(a.get("offset") or 0))
            lim = min(MAX_TOOL_BYTES, int(a.get("limit") or 256 * 1024))
            with open(p, "rb") as f:
                f.seek(off)
                data = f.read(lim)
            if b"\x00" in data[:8192]:
                return text_result("binary file: %s (%d bytes read)" % (p, len(data)), True)
            return text_result(data.decode("utf-8", "replace"))
        if name == "workspace_write":
            p = to_local(a["path"])
            content = a.get("content", "")
            _atomic_write(p, content)
            ok, msg = push_file(p) if syncable() else (True, "")
            return text_result("wrote %s%s" % (p, "" if ok else " (push failed: %s)" % msg))
        if name == "workspace_list":
            p = to_local(a.get("path") or LOCAL_ROOT)
            rows = []
            for n in sorted(os.listdir(p)):
                fp = os.path.join(p, n)
                if os.path.isdir(fp):
                    rows.append(n + "/")
                elif a.get("long"):
                    try:
                        st = os.stat(fp)
                        rows.append("%10d %s %s" % (st.st_size,
                                    time.strftime("%Y-%m-%d %H:%M", time.localtime(st.st_mtime)), n))
                    except OSError:
                        rows.append(n)
                else:
                    rows.append(n)
            return text_result("\n".join(rows))
        if name == "workspace_grep":
            p = to_local(a.get("path") or LOCAL_ROOT)
            pattern = a["pattern"]
            glob = a.get("glob")
            rg = shutil.which("rg")
            if rg:
                cmd = [rg, "-n", "--no-heading", "-m", "200", pattern]
                for e in EXCLUDES:
                    if not e.startswith("/"):
                        cmd += ["-g", "!" + e]
                if glob:
                    cmd += ["-g", glob]
                cmd.append(p)
                r = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
                return text_result(r.stdout[:MAX_TOOL_BYTES])
            rx = re.compile(pattern)
            out = []
            for dp, dns, fns in os.walk(p):
                dns[:] = [d for d in dns if not _excluded(d) and d != ".git"]
                for fn in fns:
                    if glob and not fn.endswith(glob.replace("*", "")):
                        continue
                    if _excluded(fn):
                        continue
                    fp = os.path.join(dp, fn)
                    try:
                        with open(fp, errors="ignore") as f:
                            for i, line in enumerate(f, 1):
                                if rx.search(line):
                                    out.append("%s:%d:%s" % (fp, i, line.rstrip()))
                                    if len(out) >= 200:
                                        return text_result("\n".join(out))
                    except Exception:
                        pass
            return text_result("\n".join(out))
        if name == "workspace_bash":
            command = translate_command(a["command"])
            cwd = a.get("cwd") or LOCAL_ROOT
            timeout = int(a.get("timeout_s") or 120)
            want_sync = AUTO_SYNC and a.get("sync", True) is not False
            notes = []
            if want_sync and syncable():
                ok, msg = _sync()
                if not ok:
                    notes.append("pre-sync: " + msg)
            rc, out, err = bridge_exec(command, cwd, timeout)
            if want_sync and syncable():
                ok, msg = _sync()
                if not ok:
                    notes.append("post-sync: " + msg)
            body = "exit=%d\n" % rc
            if notes:
                body += "sync: " + "; ".join(notes) + "\n"
            if out:
                body += "--- stdout ---\n" + out
            if err:
                body += "--- stderr ---\n" + err
            return text_result(body, rc != 0)
        if name == "workspace_control_bash":
            if not CONTROL_BASH:
                return text_result("workspace_control_bash disabled", True)
            command = a["command"]
            # executor spelling -> control spelling
            for local, remote in _pairs():
                if local != remote:
                    command = re.sub(re.escape(remote) + r"(?=/|$|\s|['\"]|;|&|\||\)|,)",
                                     lambda m, l=local: l, command)
            cwd = a.get("cwd") or LOCAL_ROOT
            timeout = int(a.get("timeout_s") or 120)
            want_sync = bool(a.get("sync", False)) and syncable()
            notes = []
            if want_sync:
                ok, msg = _sync()
                if not ok:
                    notes.append("pre-sync: " + msg)
            rc, out, err = control_exec(command, cwd, timeout)
            if want_sync:
                ok, msg = _sync()
                if not ok:
                    notes.append("post-sync: " + msg)
            body = "exit=%d\n" % rc
            if notes:
                body += "sync: " + "; ".join(notes) + "\n"
            if out:
                body += "--- stdout ---\n" + out
            if err:
                body += "--- stderr ---\n" + err
            return text_result(body, rc != 0)
        if name == "workspace_sync":
            d = a.get("direction", "both")
            if not syncable():
                return text_result("workspace is not under a syncable path_map root", True)
            msgs = []
            if d in ("push", "both"):
                src = SYNC_ROOT.rstrip("/") + "/"
                dst = "%s:%s/" % (EXECUTOR, REMOTE_ROOT.rstrip("/"))
                excl = []
                for e in EXCLUDES:
                    excl += ["--exclude", e]
                ok, msg = _rsync_one(excl + ["--update", "--chown=runner:runner"], src, dst)
                msgs.append("push %s %s" % ("ok" if ok else "FAILED", msg))
            if d in ("pull", "both"):
                src = "%s:%s/" % (EXECUTOR, REMOTE_ROOT.rstrip("/"))
                dst = SYNC_ROOT.rstrip("/") + "/"
                excl = []
                for e in EXCLUDES:
                    excl += ["--exclude", e]
                ok, msg = _rsync_one(excl + ["--update", "--chown=collin:collin"], src, dst)
                msgs.append("pull %s %s" % ("ok" if ok else "FAILED", msg))
            return text_result("\n".join(msgs))
        return text_result("unknown workspace tool: %s" % name, True)
    except Exception as e:
        log("tool %s error: %s: %s" % (name, type(e).__name__, e))
        return text_result("%s: %s" % (type(e).__name__, e), True)


WORKSPACE_TOOLS = [
    {
        "name": "workspace_info",
        "description": "Show the control/executor workspace roots and path mapping.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "workspace_resolve",
        "description": "Show the control-plane and executor spelling of a path.",
        "inputSchema": {
            "type": "object",
            "properties": {"path": {"type": "string"}},
            "required": ["path"],
        },
    },
    {
        "name": "workspace_read",
        "description": "Read a text file from the control-plane workspace. Either path "
                       "spelling is accepted (e.g. /home/collin/bridge/... or /work/bridge/...).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string"},
                "offset": {"type": "integer", "description": "byte offset"},
                "limit": {"type": "integer", "description": "max bytes (default 256KB)"},
            },
            "required": ["path"],
        },
    },
    {
        "name": "workspace_write",
        "description": "Write a text file in the control-plane workspace (atomic) and push "
                       "it to the executor copy.",
        "inputSchema": {
            "type": "object",
            "properties": {"path": {"type": "string"}, "content": {"type": "string"}},
            "required": ["path", "content"],
        },
    },
    {
        "name": "workspace_list",
        "description": "List a directory in the control-plane workspace. Set long=true for "
                       "size/mtime.",
        "inputSchema": {
            "type": "object",
            "properties": {"path": {"type": "string"}, "long": {"type": "boolean"}},
            "required": ["path"],
        },
    },
    {
        "name": "workspace_grep",
        "description": "Search text files in the control-plane workspace (ripgrep if "
                       "available, else Python). Returns matching lines.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "pattern": {"type": "string"},
                "path": {"type": "string"},
                "glob": {"type": "string"},
            },
            "required": ["pattern"],
        },
    },
    {
        "name": "workspace_bash",
        "description": "Run a shell command on the EXECUTOR with the workspace synced. "
                       "Control-plane absolute paths are translated to the executor "
                       "mapping; output paths are translated back.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "command": {"type": "string"},
                "cwd": {"type": "string", "description": "either path spelling"},
                "timeout_s": {"type": "integer", "description": "default 120"},
                "sync": {"type": "boolean", "description": "default true; sync before/after"},
            },
            "required": ["command"],
        },
    },
    {
        "name": "workspace_control_bash",
        "description": "Run a shell command on the CONTROL PLANE (local fs, git, go, "
                       "python, installed binaries). Executor paths are translated to "
                       "control-plane paths. Use this for build/test/commit work.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "command": {"type": "string"},
                "cwd": {"type": "string", "description": "either path spelling"},
                "timeout_s": {"type": "integer", "description": "default 120"},
                "sync": {"type": "boolean", "description": "default false; sync before/after"},
            },
            "required": ["command"],
        },
    },
    {
        "name": "workspace_sync",
        "description": "Sync the workspace between control and executor. Newer file wins; "
                       "nothing is deleted. direction=push (control->executor), pull "
                       "(executor->control), or both.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "direction": {"type": "string", "enum": ["push", "pull", "both"]}
            },
            "required": ["direction"],
        },
    },
]
if not CONTROL_BASH:
    WORKSPACE_TOOLS = [t for t in WORKSPACE_TOOLS if t["name"] != "workspace_control_bash"]
WORKSPACE_NAMES = {t["name"] for t in WORKSPACE_TOOLS}


def _strip_parent_pid(argv):
    """Drop --parent-pid (and its value) before spawning codeg-mcp.

    The relay passes --parent-pid=<codeg pid> through, but the relay
    container shares the host PID namespace (PidMode=host), so the pid
    codeg-mcp sees is a host pid that usually does not exist; codeg-mcp
    then concludes its parent died and exits immediately
    ("parent process exited, shutting down"), which makes every MCP
    request time out after 60s. The relay already kills this proxy when
    the connection ends, so codeg-mcp needs no parent watch here.
    Handles both "--parent-pid 9" and "--parent-pid=9".
    """
    out = []
    skip_next = False
    for a in argv:
        if skip_next:
            skip_next = False
            continue
        if a == "--parent-pid":
            skip_next = True
            continue
        if a.startswith("--parent-pid="):
            continue
        out.append(a)
    return out


class Proxy:
    def __init__(self):
        self.out_lock = threading.Lock()
        self.child_lock = threading.Lock()
        self.pending = {}
        self.pending_lock = threading.Lock()
        self.init_ids = set()
        self.pool = ThreadPoolExecutor(max_workers=4)
        os.makedirs(STATE, exist_ok=True)
        self.started = time.time()
        err = open(os.path.join(STATE, "codeg-mcp-workspace-child.log"), "ab", buffering=0)
        env = dict(os.environ)
        env["HOME"] = LOCAL_HOME
        env.setdefault("WORKSPACE_ALLOW_CONTROL_BASH", "1" if CONTROL_BASH else "0")
        child_argv = _strip_parent_pid(sys.argv[1:])
        if len(child_argv) != len(sys.argv[1:]):
            log("stripped --parent-pid from codeg-mcp argv (host PID namespace)")
        self.child = subprocess.Popen(
            [MCP_BIN] + child_argv,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=err,
            bufsize=0, close_fds=True, cwd=LOCAL_HOME, env=env,
        )
        threading.Thread(target=self.reader, daemon=True).start()
        threading.Thread(target=self.watch_child, daemon=True).start()
        threading.Thread(target=self.watch_reload, daemon=True).start()
        log("start pid=%d child=%d remote_cwd=%s local_root=%s control_bash=%s" %
            (os.getpid(), self.child.pid, REMOTE_CWD, LOCAL_ROOT, CONTROL_BASH))

    def watch_child(self):
        try:
            self.child.wait()
        except Exception:
            pass
        log("child exited code=%s; ending proxy" % self.child.returncode)
        try:
            sys.stdout.flush()
        except Exception:
            pass
        os._exit(0)

    def watch_reload(self):
        while True:
            time.sleep(2)
            try:
                mark = os.stat(RELOAD_MARK).st_mtime
            except OSError:
                continue
            if mark <= self.started:
                continue
            log("reload marker seen; ending old aggregator")
            try:
                sys.stdout.flush()
            except Exception:
                pass
            os._exit(0)

    def emit(self, obj):
        line = json.dumps(obj, separators=(",", ":"), ensure_ascii=False) + "\n"
        with self.out_lock:
            try:
                sys.stdout.write(line)
                sys.stdout.flush()
            except Exception:
                os._exit(0)

    def to_child(self, obj):
        line = json.dumps(obj, separators=(",", ":"), ensure_ascii=False) + "\n"
        with self.child_lock:
            try:
                self.child.stdin.write(line.encode())
                self.child.stdin.flush()
            except Exception as e:
                log("child write failed: %s" % e)
                os._exit(0)

    def reader(self):
        for raw in self.child.stdout:
            try:
                msg = json.loads(raw)
            except Exception:
                continue
            mid = msg.get("id")
            with self.pending_lock:
                ev = self.pending.pop(mid, None)
            if ev is not None:
                ev[1] = msg
                ev[0].set()
                continue
            if mid in self.init_ids and isinstance(msg.get("result"), dict):
                msg["result"]["instructions"] = INSTRUCTIONS.format(
                    lp=LOCAL_PREFIX, rp=REMOTE_PREFIX)
            self.emit(msg)

    def call_child(self, msg, timeout=30):
        ev = threading.Event()
        holder = [ev, None]
        with self.pending_lock:
            self.pending[msg.get("id")] = holder
        self.to_child(msg)
        if not ev.wait(timeout):
            with self.pending_lock:
                self.pending.pop(msg.get("id"), None)
            return None
        return holder[1]

    def handle_tool(self, mid, name, args):
        res = handle_workspace_tool(name, args)
        self.emit({"jsonrpc": "2.0", "id": mid, "result": res})

    def run(self):
        for raw in sys.stdin.buffer:
            try:
                msg = json.loads(raw)
            except Exception:
                continue
            method = msg.get("method")
            mid = msg.get("id")
            if method == "initialize" and mid is not None:
                self.init_ids.add(mid)
                self.to_child(msg)
                continue
            if method == "tools/list" and mid is not None:
                resp = self.call_child(msg)
                if resp is None or "result" not in resp:
                    self.emit({"jsonrpc": "2.0", "id": mid,
                               "error": {"code": -32603,
                                         "message": "codeg-mcp tools/list failed"}})
                    continue
                tools = (resp.get("result") or {}).get("tools") or []
                names = {t.get("name") for t in tools}
                for t in WORKSPACE_TOOLS:
                    if t["name"] not in names:
                        tools.append(t)
                resp["result"]["tools"] = tools
                self.emit(resp)
                continue
            if method == "tools/call":
                params = msg.get("params") or {}
                name = params.get("name")
                if name in WORKSPACE_NAMES:
                    # 放到线程池：慢命令不阻塞 MCP 心跳/其他 read。
                    self.pool.submit(self.handle_tool, mid, name,
                                     params.get("arguments") or {})
                    continue
            self.to_child(msg)
        try:
            self.child.stdin.close()
        except Exception:
            pass


def _sig(_signo, _frame):
    # 慢命令的线程可能还阻塞在 subprocess；直接退出，由 relay/client 重连。
    try:
        sys.stdout.flush()
    except Exception:
        pass
    os._exit(0)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, _sig)
    signal.signal(signal.SIGINT, _sig)
    try:
        Proxy().run()
    except (SystemExit, KeyboardInterrupt):
        pass
