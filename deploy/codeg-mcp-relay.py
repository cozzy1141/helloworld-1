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

LISTEN = os.environ.get("CODEG_MCP_RELAY_LISTEN", "127.0.0.1:18990")
SECRET_FILE = os.environ.get("CODEG_MCP_RELAY_SECRET_FILE",
                             "/home/collin/.local/state/bridge/mcp-relay.secret")
LOG_FILE = os.environ.get("CODEG_MCP_RELAY_LOG",
                          "/home/collin/.local/state/bridge/mcp-relay.log")
MCP_BIN = os.environ.get("CODEG_MCP_BIN", "/home/collin/.local/bin/codeg-mcp-workspace")
MAX_HEADER = 64 * 1024
MAX_CONN = 24

ALLOWED_FLAGS = {
    "--parent-connection-id", "--socket-path", "--token", "--parent-pid",
    "--features", "--custom-agents", "--disabled-agents",
}
REQUIRED_FLAGS = {"--parent-connection-id", "--socket-path", "--token", "--parent-pid"}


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


def pump(conn, child):
    try:
        while True:
            b = conn.recv(65536)
            if not b:
                break
            child.stdin.write(b)
            child.stdin.flush()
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
        child = subprocess.Popen(
            [MCP_BIN] + args,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=errlog,
            bufsize=0, close_fds=True, cwd="/home/collin",
            env={"HOME": "/home/collin", "PATH": "/usr/local/bin:/usr/bin:/bin",
                 "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8",
                 "CODEG_MCP_BIN": "/usr/local/bin/codeg-mcp",
                 "CODEG_BRIDGE_CONFIG": "/home/collin/.config/bridge/backends.json",
                 "BRIDGE_EXECUTOR": "root@8.219.203.228",
                 "CODEG_REMOTE_CWD": cwd, "CODEG_REMOTE_HOME": home},
        )
        if rest:
            child.stdin.write(rest)
            child.stdin.flush()
        t = threading.Thread(target=pump, args=(conn, child), daemon=True)
        t.start()
        while True:
            b = child.stdout.read(65536)
            if not b:
                break
            conn.sendall(b)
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
