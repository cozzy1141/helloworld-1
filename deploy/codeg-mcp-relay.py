#!/usr/bin/python3
"""Codeg MCP stdio relay (control plane side).

执行端的 claude CLI 需要 codeg 的 host-tools MCP，但 codeg-mcp 必须与 codeg
同机（--parent-pid 是 codeg 的 pid，且 delegation UDS 只在本机）。这里在控制面
本地启动 codeg-mcp，把它的 stdio 通过一条 SSH -R TCP 连接透给执行端。

协议：客户端连上来先发一行 JSON 头，再原样双向搬运 MCP 的 stdio。
  {"secret":"...","args":["--parent-connection-id",...]}
只监听 127.0.0.1，必须带共享密钥；参数按白名单校验，绝不过 shell。
"""
import hmac
import json
import os
import signal
import socket
import subprocess
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import executor_target  # 配置驱动的执行端目标解析（复用 executor-link 配置面）

LISTEN = os.environ.get("CODEG_MCP_RELAY_LISTEN", "127.0.0.1:18990")
SECRET_FILE = os.environ.get("CODEG_MCP_RELAY_SECRET_FILE",
                             "/home/collin/.local/state/bridge/mcp-relay.secret")
LOG_FILE = os.environ.get("CODEG_MCP_RELAY_LOG",
                          "/home/collin/.local/state/bridge/mcp-relay.log")
MCP_BIN = os.environ.get("CODEG_MCP_BIN", "/home/collin/.local/bin/codeg-mcp-workspace")
MAX_HEADER = 64 * 1024
MAX_CONN = 24

# 工具过滤（2026-12-09 工具路由修复）：codeg-mcp 的 workspace_bash/workspace_sync
# 在 codeg 沙箱文件系统执行（无 /work、非租约 host），pi-remote 会话误选后
# Gate0 假死。租约侧已有 Pi 原生 terminal 执行面，这两个工具对远端会话
# 只产生错误落点，故在 relay 层从 tools/list 摘除并拒绝 tools/call。
# CODEG_MCP_RELAY_BLOCKED_TOOLS 逗号分隔覆盖名单；置空字符串关闭过滤。
BLOCKED_TOOLS = frozenset(
    t.strip() for t in os.environ.get(
        "CODEG_MCP_RELAY_BLOCKED_TOOLS", "workspace_bash,workspace_sync"
    ).split(",") if t.strip()
)
MAX_LINE = 16 * 1024 * 1024


def filter_client_line(line):
    """客户端->服务端一行。返回 (转发字节或 None, 回复字节或 None)。"""
    if not BLOCKED_TOOLS:
        return line, None
    try:
        msg = json.loads(line)
    except Exception:
        return line, None
    if not isinstance(msg, dict) or msg.get("method") != "tools/call":
        return line, None
    params = msg.get("params") or {}
    name = params.get("name") if isinstance(params, dict) else None
    if name not in BLOCKED_TOOLS:
        return line, None
    reply = {
        "jsonrpc": "2.0",
        "id": msg.get("id"),
        "error": {
            "code": -32602,
            "message": "tool %s is disabled on remote sessions: it executes in "
                       "the codeg sandbox filesystem, not on the lease; use "
                       "the native terminal/bash tool instead" % name,
        },
    }
    return None, (json.dumps(reply) + "\n").encode()


def filter_server_line(line):
    """服务端->客户端一行：从 tools/list 结果摘除被禁工具。"""
    if not BLOCKED_TOOLS:
        return line
    try:
        msg = json.loads(line)
    except Exception:
        return line
    if not isinstance(msg, dict):
        return line
    result = msg.get("result")
    if not isinstance(result, dict):
        return line
    tools = result.get("tools")
    if not isinstance(tools, list):
        return line
    kept = [t for t in tools
            if not (isinstance(t, dict) and t.get("name") in BLOCKED_TOOLS)]
    if len(kept) == len(tools):
        return line
    result["tools"] = kept
    return (json.dumps(msg) + "\n").encode()


class LineFilter:
    """按行缓冲的过滤泵：跨 chunk 的半行留待下一块；超长行原样透传。"""

    def __init__(self, fn):
        self.fn = fn
        self.buf = b""

    def feed(self, chunk):
        """返回 [(转发字节或 None, 回复字节或 None), ...]。"""
        out = []
        self.buf += chunk
        while True:
            idx = self.buf.find(b"\n")
            if idx < 0:
                if len(self.buf) > MAX_LINE:
                    out.append((self.buf, None))
                    self.buf = b""
                break
            line, self.buf = self.buf[:idx + 1], self.buf[idx + 1:]
            out.append(self.fn(line))
        return out

    def flush(self):
        if not self.buf:
            return []
        tail, self.buf = self.buf, b""
        return [self.fn(tail)]


ALLOWED_FLAGS = {
    "--parent-connection-id", "--socket-path", "--token", "--parent-pid",
    "--features", "--custom-agents", "--disabled-agents",
}
REQUIRED_FLAGS = {"--parent-connection-id", "--socket-path", "--token", "--parent-pid"}


def resolve_executor():
    """codeg-mcp 子进程的 BRIDGE_EXECUTOR：不写死旧执行端。

    codeg-mcp 是单执行端语义（一个 codeg 对应一台执行端）。目标来源优先级：
      1. 环境变量 BRIDGE_EXECUTOR（显式覆盖，无写死默认）；
      2. executor-link 配置：恰好一个 target 时用其 ssh 目的地；
         无 target -> 空串（不设置，绝不回落到写死主机）；
         多个 target -> 用第一个并告警（单执行端语义下的歧义）。
    配置非法时 fail-closed：返回 None，调用方拒绝 spawn。
    """
    try:
        targets = executor_target.resolve_targets()
    except executor_target.ConfigError as e:
        log("executor config invalid (fail-closed): %s" % e)
        return None
    if not targets:
        return ""
    if len(targets) > 1:
        log("multiple executor targets configured (%d); relay is single-executor, "
            "using first %s" % (len(targets), targets[0]["dest"]))
    return targets[0]["dest"]


def log(msg):
    line = "%s %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%S"), msg)
    try:
        if os.path.exists(LOG_FILE) and os.path.getsize(LOG_FILE) > 5 * 1024 * 1024:
            os.replace(LOG_FILE, LOG_FILE + ".1")
        with open(LOG_FILE, "a") as f:
            f.write(line)
    except Exception:
        pass
    try:
        sys.stderr.write(line)
        sys.stderr.flush()
    except Exception:
        pass


def read_header(conn):
    buf = b""
    while b"\n" not in buf:
        chunk = conn.recv(4096)
        if not chunk:
            raise ValueError("eof before header")
        buf += chunk
        if len(buf) > MAX_HEADER:
            raise ValueError("header too large")
    line, rest = buf.split(b"\n", 1)
    return json.loads(line.decode("utf-8")), rest


def validate_args(args):
    if not isinstance(args, list) or len(args) < 8 or len(args) > 32 or len(args) % 2:
        return None
    seen = {}
    i = 0
    while i < len(args):
        flag, value = args[i], args[i + 1]
        if flag not in ALLOWED_FLAGS or not isinstance(value, str):
            return None
        if not value or "\n" in value or "\r" in value or len(value) > 4096:
            return None
        seen[flag] = value
        i += 2
    if not REQUIRED_FLAGS.issubset(seen):
        return None
    if not seen["--parent-pid"].isdigit() or int(seen["--parent-pid"]) <= 0:
        return None
    if not seen["--socket-path"].startswith("/tmp/codeg-delegation-"):
        return None
    if not (8 <= len(seen["--token"]) <= 256):
        return None
    return seen


def redact(args):
    out = []
    i = 0
    while i < len(args):
        out.append(args[i])
        if i + 1 < len(args):
            out.append("<redacted>" if args[i] == "--token" else args[i + 1])
        i += 2
    return " ".join(out)


def read_secret():
    with open(SECRET_FILE, "r") as f:
        return f.read().strip()


def pump(conn, child, send_lock):
    lf = LineFilter(filter_client_line)
    try:
        while True:
            b = conn.recv(65536)
            if not b:
                break
            for fwd, reply in lf.feed(b):
                if fwd:
                    child.stdin.write(fwd)
                    child.stdin.flush()
                if reply:
                    with send_lock:
                        conn.sendall(reply)
        for fwd, reply in lf.flush():
            if fwd:
                child.stdin.write(fwd)
                child.stdin.flush()
            if reply:
                with send_lock:
                    conn.sendall(reply)
    except Exception:
        pass
    finally:
        try:
            child.stdin.close()
        except Exception:
            pass


def handle(conn, addr, errlog):
    child = None
    label = "%s:%s" % addr[:2]
    try:
        conn.settimeout(15)
        header, rest = read_header(conn)
        conn.settimeout(None)
        secret = header.get("secret") if isinstance(header, dict) else None
        if not isinstance(secret, str) or not hmac.compare_digest(secret, read_secret()):
            log("reject %s: bad secret" % label)
            return
        args = header.get("args")
        if not validate_args(args):
            log("reject %s: bad args" % label)
            return
        cwd = header.get("cwd", "") if isinstance(header, dict) else ""
        home = header.get("home", "") if isinstance(header, dict) else ""
        if not isinstance(cwd, str) or (cwd and (not cwd.startswith("/") or len(cwd) > 4096 or "\n" in cwd)):
            log("reject %s: bad cwd" % label)
            return
        if not isinstance(home, str) or (home and (not home.startswith("/") or len(home) > 4096 or "\n" in home)):
            log("reject %s: bad home" % label)
            return
        log("spawn %s cwd=%s %s" % (label, cwd or "-", redact(args)))
        executor = resolve_executor()
        if executor is None:
            # fail-closed：配置非法，拒绝 spawn（不带着半截配置继续）。
            log("reject %s: executor config invalid" % label)
            return
        env = {"HOME": "/home/collin", "PATH": "/usr/local/bin:/usr/bin:/bin",
               "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8",
               "CODEG_MCP_BIN": "/usr/local/bin/codeg-mcp",
               "CODEG_BRIDGE_CONFIG": "/home/collin/.config/bridge/backends.json",
               "CODEG_REMOTE_CWD": cwd, "CODEG_REMOTE_HOME": home}
        if executor:
            # 目标来自配置/显式 env；无目标时不设置（不写死旧执行端）。
            env["BRIDGE_EXECUTOR"] = executor
        child = subprocess.Popen(
            [MCP_BIN] + args,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=errlog,
            bufsize=0, close_fds=True, cwd="/home/collin",
            env=env,
        )
        if rest:
            child.stdin.write(rest)
            child.stdin.flush()
        send_lock = threading.Lock()
        t = threading.Thread(target=pump, args=(conn, child, send_lock), daemon=True)
        t.start()
        lf = LineFilter(lambda line: (filter_server_line(line), None))
        while True:
            b = child.stdout.read(65536)
            if not b:
                break
            for fwd, _reply in lf.feed(b):
                if fwd:
                    with send_lock:
                        conn.sendall(fwd)
        for fwd, _reply in lf.flush():
            if fwd:
                with send_lock:
                    conn.sendall(fwd)
        try:
            conn.shutdown(socket.SHUT_WR)
        except Exception:
            pass
        t.join(timeout=2)
    except Exception as e:
        log("error %s: %s: %s" % (label, type(e).__name__, e))
    finally:
        if child is not None:
            try:
                child.wait(timeout=5)
            except Exception:
                try:
                    child.kill()
                    child.wait(timeout=2)
                except Exception:
                    pass
            log("exit %s code=%s" % (label, child.returncode))
        try:
            conn.close()
        except Exception:
            pass


def main():
    host, port = LISTEN.rsplit(":", 1)
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((host, int(port)))
    srv.listen(16)
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)
    log("listening %s (mcp=%s)" % (LISTEN, MCP_BIN))
    errlog = open(LOG_FILE + ".child", "ab", buffering=0)
    while True:
        conn, addr = srv.accept()
        if threading.active_count() > MAX_CONN + 2:
            log("reject %s: too many connections" % (addr,))
            conn.close()
            continue
        threading.Thread(target=handle, args=(conn, addr, errlog), daemon=True).start()


if __name__ == "__main__":
    main()
