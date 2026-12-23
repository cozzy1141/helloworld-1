#!/usr/bin/env python3
"""把一个 Colab runtime 常驻挂载为 bridge 执行端（exec-only）。

与 run_remote.py 的区别：那个是“分配 → 执行一次 → unassign”；这里要长期持有：

  分配 runtime → 上传 bridge 二进制/env → 后台起 `bridge serve -connect`
  → 每 60s 刷新账号 token 并 keep-alive → 轮询 relay 的 /v1/agents
  → 掉线先重启 serve，runtime 死了再重新分配

不依赖 root、不改 root relay：本机另起一个 collin 拥有的 relay（127.0.0.1:18881，
只挂 colab），通过 colab-lab 现有的 Cloudflare tunnel 暴露
`colab.uglycat.cc/v1/tunnel/register`。

用法:
    python3 harness/bridge_executor.py                 # 常驻（前台）
    python3 harness/bridge_executor.py --once          # 挂上后打印状态退出（runtime 保留）
    python3 harness/bridge_executor.py --accelerator T4 --name colab --account primary

边界：exec-only（serve -session=false）。Colab 上没有 pi/claude 的完整运行时，
codeg 会话不要放过去；GPU 任务用 `bridge exec -backend colab -- ...`。
"""

from __future__ import annotations

import argparse
import base64
import fcntl
import hashlib
import json
import logging
import os
import re
import signal
import subprocess
import sys
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Any

import requests

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import colab_auth  # noqa: E402
import config  # noqa: E402
import logging_setup  # noqa: E402

RELAY_LISTEN = "127.0.0.1:18881"
RELAY_BACKEND = "colab=127.0.0.1:19002"
BRIDGE_BIN = "/home/collin/bridge/bridge"
TOKEN_FILE = "/home/collin/.config/bridge/ecs.token"
STATE_DIR = Path.home() / ".local/state/colab-lab/bridge-executor"
REMOTE_BASE = "/content/.bridge"


def now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime())


LOG = logging_setup.get_logger("bridge-executor")


def log(msg: str, *, level: int = logging.INFO, event: str = "provider", **fields: Any) -> None:
    LOG.log(level, msg, extra=logging_setup.make_extra(event=event, **fields))


class Keepalive(threading.Thread):
    """每 60s 刷新账号 token 并 ping Colab keep-alive。

    不能用 cr.start_keepalive：它把 access token 固定在启动时刻，token 1h
    过期后 ping 会静默 401，runtime 随后被回收。
    """

    def __init__(self, account: str, endpoint: str):
        super().__init__(daemon=True)
        self.account = account
        self.endpoint = endpoint
        self.stop = threading.Event()
        self.last_ok = 0.0
        self.last_token = ""

    def token(self) -> str:
        if not self.last_token:
            self.last_token = colab_auth.get_account_token(self.account)
        return self.last_token

    def run(self) -> None:
        from mcp_server_colab_exec import colab_runtime as cr

        while not self.stop.is_set():
            try:
                self.last_token = colab_auth.get_account_token(self.account)
                headers = cr._colab_headers(self.last_token, {"X-Colab-Tunnel": "Google"})
                r = requests.get(
                    f"{cr.COLAB_API}/tun/m/{self.endpoint}/keep-alive/",
                    headers=headers,
                    params={"authuser": "0"},
                    timeout=15,
                )
                if r.status_code < 400:
                    self.last_ok = time.time()
            except Exception as exc:  # noqa: BLE001
                log(
                    f"keepalive error: {type(exc).__name__}: {exc}",
                    level=logging.ERROR,
                    event="keepalive_error",
                )
            self.stop.wait(60)


class Mount:
    def __init__(self, args):
        self.args = args
        self.token = ""
        self.endpoint = ""
        self.proxy_url = ""
        self.proxy_token = ""
        self.kernel = ""
        self.keepalive: Keepalive | None = None
        self.serve_pid = 0
        # Jupyter contents 的根在 Colab 上是 "/"：要写 /content/.bridge，
        # 路径必须是 content/.bridge；如果根是 /content，则是 .bridge。
        self.contents_prefix = ".bridge"

    # ---- Colab 侧 ----
    def allocate(self) -> None:
        from mcp_server_colab_exec import colab_runtime as cr

        # 固定 notebook hash：provider 重启时 allocate_runtime 能复用仍活着的
        # runtime，而不是每次换一个 hash 再占一份免费额度。
        stable = hashlib.sha1(
            f"bridge-executor:{self.args.account}:{self.args.name}".encode()
        ).hexdigest()[:32]
        cr.generate_notebook_hash = lambda: stable + "." * (44 - len(stable))
        self.token = colab_auth.get_account_token(self.args.account)
        log(f"allocating {self.args.accelerator} (account={self.args.account})")
        a = cr.allocate_runtime(self.token, self.args.accelerator)
        self.endpoint = a["endpoint"]
        self.proxy_url = a["proxy_url"].rstrip("/")
        self.proxy_token = a["proxy_token"]
        log(f"runtime endpoint={self.endpoint} reused={a.get('reused')} proxy={self.proxy_url}")
        self.keepalive = Keepalive(self.args.account, self.endpoint)
        self.keepalive.start()
        self.kernel = cr.create_session(self.proxy_url, self.proxy_token)
        try:
            root = self._contents("GET", "")
            names = {e.get("name") for e in (root.get("content") or [])}
            self.contents_prefix = "content/.bridge" if "content" in names else ".bridge"
        except Exception as exc:  # noqa: BLE001
            log(
                f"contents root probe failed: {exc}; assuming /",
                level=logging.WARNING,
                event="contents_probe",
            )
            self.contents_prefix = "content/.bridge"
        log(f"kernel={self.kernel} contents_prefix={self.contents_prefix}")

    def _headers(self) -> dict:
        return {
            "X-Colab-Runtime-Proxy-Token": self.proxy_token,
            "X-Colab-Client-Agent": "vscode",
            "Content-Type": "application/json",
        }

    def _contents(self, method: str, path: str, **kw):
        """带重试的 contents API：代理偶发 500/TLS EOF 不应升级成“runtime 死了”。"""
        url = f"{self.proxy_url}/api/contents/{urllib.parse.quote(path, safe='/')}"
        last: Exception | None = None
        for attempt in range(4):
            try:
                r = requests.request(method, url, headers=self._headers(), timeout=180, **kw)
                if r.status_code >= 500 and attempt < 3:
                    time.sleep(1.5 * (attempt + 1))
                    continue
                r.raise_for_status()
                return r.json() if r.content else {}
            except (
                requests.exceptions.ConnectionError,
                requests.exceptions.Timeout,
                requests.exceptions.SSLError,
            ) as exc:
                last = exc
                if attempt < 3:
                    time.sleep(1.5 * (attempt + 1))
        if last:
            raise last
        raise RuntimeError(f"contents {method} {path}: retries exhausted")

    def upload(self, path: str, data: bytes, mode: int = 0o600) -> None:
        body = {
            "type": "file",
            "format": "base64",
            "content": base64.b64encode(data).decode("ascii"),
        }
        self._contents("PUT", path, json=body)
        # contents path 可能相对 "/" 或 "/content"，但执行端固定用 /content/.bridge。
        real = REMOTE_BASE + "/" + path.rsplit("/", 1)[-1]
        self.exec(f"import os; os.chmod({real!r}, {mode:o}); print('ok')")

    def _remote_sha(self) -> str:
        """远端 bridge 二进制的 sha256 标记；不存在时返回空（首次挂载）。"""
        try:
            d = self._contents("GET", self.contents_prefix + "/bridge.sha256")
            return (d.get("content") or "").strip()
        except Exception:  # noqa: BLE001
            return ""

    def exec(self, code: str, timeout: int = 120):
        from mcp_server_colab_exec import colab_runtime as cr

        # token 可能刚被 keepalive 线程刷新；优先用最新值。
        if self.keepalive and self.keepalive.last_token:
            self.token = self.keepalive.last_token
        return cr.execute_code(
            self.proxy_url,
            self.proxy_token,
            self.kernel,
            code,
            timeout=timeout,
            access_token=self.token,
            endpoint=self.endpoint,
        )

    # ---- bridge 侧 ----
    def start_serve(self) -> None:
        tok = Path(self.args.token_file).read_text().strip()
        if len(tok) < 24:
            raise RuntimeError(f"{self.args.token_file} 里没有有效 BRIDGE_TOKEN")
        env = (
            f"BRIDGE_TOKEN={tok}\n"
            f"BRIDGE_CONFIG={self.args.config}\n"
            f"LD_LIBRARY_PATH=/usr/lib64-nvidia\n"
        ).encode()
        self.exec(
            f"import os; os.makedirs('{REMOTE_BASE}', mode=0o700, exist_ok=True); print('ok')"
        )
        # 必须用 contents API 建目录；只在文件系统 mkdir 的话 Jupyter 的
        # contents manager 看不到，PUT 子文件会 500。
        try:
            self._contents("PUT", self.contents_prefix, json={"type": "directory"})
        except Exception:  # noqa: BLE001 — 已存在
            pass
        self.upload(self.contents_prefix + "/executor.env", env, 0o600)
        data = Path(self.args.binary).read_bytes()
        sha = hashlib.sha256(data).hexdigest()
        if self._remote_sha() != sha:
            self.upload(self.contents_prefix + "/bridge", data, 0o755)
            self.upload(self.contents_prefix + "/bridge.sha256", (sha + "\n").encode(), 0o644)
        code = f"""
import os, signal, subprocess, time
base = {REMOTE_BASE!r}
# 同一 runtime 上旧 serve 可能还活着：同名注册会互相踢（relay 会关掉旧隧道），
# 旧进程随后重连再踢回来，形成永久重连战。先收掉它。
try:
    old = int(open(base + "/serve.pid").read().strip())
except Exception:
    old = 0
if old > 0:
    try:
        os.kill(old, signal.SIGTERM)
    except Exception:
        pass
    for _ in range(25):
        time.sleep(0.2)
        if not os.path.exists(f"/proc/{{old}}"):
            break
    else:
        try:
            os.kill(old, signal.SIGKILL)
        except Exception:
            pass
env = {{}}
for line in open(base + "/executor.env"):
    line = line.strip()
    if line and not line.startswith("#"):
        k, v = line.split("=", 1); env[k] = v
# cred install/doctor 在 serve 子进程里跑：保持 direct 形态并显式透传。
env["BRIDGE_CRED_DIRECT_FETCH"] = "1"
log = open(base + "/serve.log", "ab")
cmd = [base + "/bridge", "serve",
       "-connect", {self.args.relay!r}, "-name", {self.args.name!r},
       "-roots", "/content,/tmp", "-session=false",
       "-env-passthrough", "LD_LIBRARY_PATH,BRIDGE_CRED_DIRECT_FETCH",
       "-max-jobs", {str(self.args.max_jobs)!r}, "-timeout", "30m",
       "-max-output", "8388608"]
p = subprocess.Popen(cmd, cwd="/content", env={{**os.environ, **env}},
                     stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                     start_new_session=True)
open(base + "/serve.pid", "w").write(str(p.pid))
time.sleep(1.2)
print("BRIDGE_PID", p.pid, "ALIVE", p.poll() is None)
"""
        out, err, rc = self.exec(code, timeout=60)
        log(
            f"serve start rc={rc} out={out.strip()[:300]} err={err.strip()[:300]}",
            level=logging.INFO if rc == 0 else logging.ERROR,
            event="serve_start",
            rc=rc,
        )
        self.serve_pid = self._read_pid()
        if self.serve_pid <= 0:
            raise RuntimeError("bridge serve 没有留下 pid")

    def _read_pid(self) -> int:
        out, _, _ = self.exec(
            f"import re;print(re.sub(r'\\D','',open('{REMOTE_BASE}/serve.pid').read()))", timeout=30
        )
        try:
            return int(out.strip().splitlines()[-1])
        except Exception:  # noqa: BLE001
            return 0

    def runtime_alive(self) -> bool:
        """代理还能应答就说明 runtime 没死；只是 serve/relay 链路的问题。"""
        try:
            r = requests.get(f"{self.proxy_url}/api/contents/", headers=self._headers(), timeout=8)
            return r.status_code < 500
        except Exception:  # noqa: BLE001
            return False

    def serve_alive(self) -> bool:
        if self.serve_pid <= 0:
            return False
        out, _, rc = self.exec(
            f"import os; pid={self.serve_pid}; "
            f"print('YES' if os.path.exists(f'/proc/{{pid}}') else 'NO')",
            timeout=30,
        )
        return rc == 0 and "YES" in out

    def serve_log_tail(self, n: int = 40) -> str:
        out, _, _ = self.exec(
            f"print(''.join(open('{REMOTE_BASE}/serve.log', errors='replace').readlines()[-{n}:]))",
            timeout=30,
        )
        return out

    def stop(self, unassign: bool = True) -> None:
        try:
            if self.serve_pid > 0:
                self.exec(
                    f"import os,signal\n"
                    f"try: os.kill({self.serve_pid}, signal.SIGTERM)\n"
                    f"except Exception: pass\nprint('stopped')",
                    timeout=30,
                )
        except Exception as exc:  # noqa: BLE001
            log(f"stop serve error: {exc}", level=logging.WARNING, event="serve_stop")
        if self.keepalive:
            self.keepalive.stop.set()
        if unassign and self.endpoint:
            try:
                from mcp_server_colab_exec import colab_runtime as cr

                cr.unassign_runtime(self.token, self.endpoint)
            except Exception as exc:  # noqa: BLE001
                log(f"unassign error: {exc}", level=logging.WARNING, event="unassign_error")

    def state(self) -> dict:
        return {
            "name": self.args.name,
            "endpoint": self.endpoint,
            "proxy_url": self.proxy_url,
            "kernel": self.kernel,
            "serve_pid": self.serve_pid,
            "accelerator": self.args.accelerator,
            "started_at": now(),
        }


# ---- 本机 relay / 健康检查 ----
def relay_agents() -> dict | None:
    try:
        r = requests.get(f"http://{RELAY_LISTEN}/v1/agents", timeout=3)
        if r.status_code == 200:
            return r.json()
    except Exception:  # noqa: BLE001
        return None
    return None


RELAY_PID = STATE_DIR / "relay.pid"


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _read_pid(path: Path) -> int:
    try:
        return int(path.read_text().strip())
    except (OSError, ValueError):
        return 0


RELAY_SPAWN_AT = 0.0


def _listener_pid(port: int) -> int:
    """找出监听该端口的本机进程：relay 可能是 systemd/上一会话起的，没有 pidfile。"""
    try:
        out = subprocess.run(
            ["ss", "-ltnp", f"sport = :{port}"], capture_output=True, text=True, timeout=5
        ).stdout
        m = re.search(r"pid=(\d+)", out)
        return int(m.group(1)) if m else 0
    except Exception:  # noqa: BLE001
        return 0


def _stop_pid(pid: int, grace: float = 3.0) -> None:
    if pid <= 0:
        return
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        return
    end = time.time() + grace
    while time.time() < end:
        try:
            os.kill(pid, 0)
        except OSError:
            return
        time.sleep(0.2)
    try:
        os.kill(pid, signal.SIGKILL)
    except OSError:
        pass


def ensure_relay(bridge: str, token_file: str) -> None:
    """确保第二 relay 在线；活着但不响应就重启它，而不是空转重拉一个注定 bind 失败的。"""
    global RELAY_SPAWN_AT
    STATE_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    port = int(RELAY_LISTEN.rsplit(":", 1)[1])
    if relay_agents() is not None:
        # 采纳外部启动的 relay，之后 hung 时才能停掉它。
        if _read_pid(RELAY_PID) == 0:
            pid = _listener_pid(port)
            if pid:
                RELAY_PID.write_text(str(pid))
        return
    pid = _read_pid(RELAY_PID) or _listener_pid(port)
    if _pid_alive(pid):
        for _ in range(20):
            time.sleep(0.3)
            if relay_agents() is not None:
                return
        log(
            f"relay pid={pid} alive but /v1/agents unresponsive; restarting it",
            level=logging.WARNING,
            event="relay_unresponsive",
        )
        _stop_pid(pid)
    if time.time() - RELAY_SPAWN_AT < 30:
        raise RuntimeError("relay 刚重启过仍不可用，下轮再试")
    RELAY_SPAWN_AT = time.time()
    tok = Path(token_file).read_text().strip()
    log_file = open(STATE_DIR / "relay.log", "ab")
    env = dict(os.environ, RELAY_TOKEN=tok)
    proc = subprocess.Popen(
        [
            bridge,
            "relay",
            "-listen",
            RELAY_LISTEN,
            "-backend",
            RELAY_BACKEND,
            "-token-env",
            "RELAY_TOKEN",
        ],
        stdin=subprocess.DEVNULL,
        stdout=log_file,
        stderr=log_file,
        start_new_session=True,
        env=env,
    )
    RELAY_PID.write_text(str(proc.pid))
    for _ in range(20):
        time.sleep(0.3)
        if relay_agents() is not None:
            log_file.write(b"[bridge-executor] relay ready\n")
            log_file.flush()
            return
    raise RuntimeError("第二 relay 起不来")


def has_colab_agent(name: str) -> bool:
    d = relay_agents()
    if not d:
        return False
    return any(a.get("name") == name for a in d.get("agents", []))


def write_state(m: Mount) -> None:
    p = STATE_DIR / "state.json"
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(m.state(), indent=2))
    os.chmod(tmp, 0o600)
    os.replace(tmp, p)


def mount_until_healthy(m: Mount, timeout: float = 90) -> bool:
    # 调用方负责 start_serve：这里再起一个会留下无人管理的同名 serve。
    deadline = time.time() + timeout
    while time.time() < deadline:
        if has_colab_agent(m.args.name):
            write_state(m)
            return True
        time.sleep(2)
    log(
        "tunnel 未在时限内出现；serve 日志尾部：\n" + m.serve_log_tail(),
        level=logging.ERROR,
        event="tunnel_timeout",
    )
    return False


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--account", default="primary")
    ap.add_argument("--accelerator", default="T4")
    ap.add_argument("--name", default="colab")
    ap.add_argument("--relay", default="wss://colab.uglycat.cc/v1/tunnel/register")
    ap.add_argument("--binary", default=BRIDGE_BIN)
    ap.add_argument("--token-file", default=TOKEN_FILE)
    ap.add_argument("--config", default="/home/collin/.config/bridge/backends.json")
    ap.add_argument("--max-jobs", type=int, default=2)
    ap.add_argument("--once", action="store_true", help="挂上后打印状态退出（保留 runtime）")
    ap.add_argument(
        "--log-dir",
        default=config.log_dir(),
        help=f"结构化日志目录（默认 {logging_setup.default_log_dir()}）",
    )
    ap.add_argument(
        "--log-level",
        default=config.log_level_name() or logging_setup.DEFAULT_LEVEL,
        help="日志级别（默认 INFO）",
    )
    ap.add_argument(
        "--log-no-console", action="store_true", help="不往 stderr 打日志（后台守护用）"
    )
    ap.add_argument("--log-max-bytes", type=int, default=None, help="单个日志文件上限")
    ap.add_argument("--log-backups", type=int, default=None, help="轮转保留份数")
    args = ap.parse_args(argv)

    try:
        logging_setup.configure(
            "bridge-executor",
            log_dir=args.log_dir,
            level=args.log_level,
            console=False if args.log_no_console else None,
            max_bytes=args.log_max_bytes,
            backups=args.log_backups,
        )
    except (OSError, ValueError) as exc:
        print(f"日志配置失败：{exc}", file=sys.stderr)
        return 2

    STATE_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(STATE_DIR, 0o700)
    # 单实例：固定 notebook hash 会让两个 provider 落到同一个 runtime，互相 unassign。
    lock = open(STATE_DIR / "provider.lock", "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        log(
            "another provider holds provider.lock; refusing to start",
            level=logging.WARNING,
            event="lock_busy",
        )
        return 3
    # 自己写 pid：外层用 setsid/nohup 启动时 $! 可能只是包装 shell 的 pid。
    (STATE_DIR / "provider.pid").write_text(str(os.getpid()))
    backend_name = RELAY_BACKEND.split("=", 1)[0]
    if args.name != backend_name:
        log(
            f"--name {args.name!r} != relay backend {backend_name!r}; refusing to start",
            level=logging.ERROR,
            event="name_mismatch",
        )
        return 2
    ensure_relay(args.binary, args.token_file)

    m = Mount(args)
    stop = threading.Event()

    def on_sig(sig, frame):  # noqa: ARG001
        log(f"signal {sig}: shutting down")
        stop.set()

    signal.signal(signal.SIGTERM, on_sig)
    signal.signal(signal.SIGINT, on_sig)

    try:
        while not stop.is_set():
            try:
                if not m.endpoint:
                    m.allocate()
                m.start_serve()
                if mount_until_healthy(m):
                    log(f"mounted name={args.name} endpoint={m.endpoint} pid={m.serve_pid}")
                    if args.once:
                        print(json.dumps(m.state(), indent=2))
                        return 0
                    break
            except Exception as exc:  # noqa: BLE001
                log(
                    f"mount failed: {type(exc).__name__}: {exc}",
                    level=logging.ERROR,
                    event="mount_failed",
                )
                if m.runtime_alive():
                    log("runtime reachable; retrying on the same runtime")
                else:
                    m.stop(unassign=True)
                    m = Mount(args)
            stop.wait(15)

        if args.once:
            return 1 if not has_colab_agent(args.name) else 0

        # 常驻：agent 连续 3 次（约 60s）不在才动手；relay 故障单独处理。
        # 不在稳态里 probe kernel（serve_alive），避免和用户任务抢 execute_code。
        misses = 0
        while not stop.is_set():
            stop.wait(20)
            if stop.is_set():
                break
            try:
                ensure_relay(args.binary, args.token_file)
            except Exception as exc:  # noqa: BLE001
                log(
                    f"ensure relay failed: {type(exc).__name__}: {exc}",
                    level=logging.ERROR,
                    event="relay_failed",
                )
                continue
            if has_colab_agent(args.name):
                misses = 0
                continue
            misses += 1
            log(
                f"colab agent missing ({misses}/3)",
                level=logging.WARNING,
                event="agent_missing",
                misses=misses,
            )
            if misses < 3:
                continue
            log(
                "health lost -> restart relay + bridge serve",
                level=logging.WARNING,
                event="health_lost",
            )
            try:
                # 3 次缺失也可能是 relay token 过期/隧道挂死；先把它重启掉。
                rpid = _read_pid(RELAY_PID)
                if _pid_alive(rpid):
                    _stop_pid(rpid)
                ensure_relay(args.binary, args.token_file)
                m.start_serve()
                if mount_until_healthy(m, timeout=60):
                    misses = 0
                    continue
            except Exception as exc:  # noqa: BLE001
                log(
                    f"restart serve failed: {type(exc).__name__}: {exc}",
                    level=logging.ERROR,
                    event="serve_restart_failed",
                )
            # runtime 还响应就绝不 unassign：释放是唯一必然造成停机和烧配额的动作。
            if m.runtime_alive():
                log("runtime still reachable; keeping it, will retry")
                misses = 0
                stop.wait(10)
                continue
            log("runtime unreachable -> reallocate", level=logging.WARNING, event="runtime_lost")
            try:
                m.stop(unassign=True)
            except Exception as exc:  # noqa: BLE001
                log(
                    f"stop old runtime failed: {type(exc).__name__}: {exc}",
                    level=logging.ERROR,
                    event="runtime_stop_failed",
                )
            m = Mount(args)
            misses = 0
            try:
                m.allocate()
                m.start_serve()
                if not mount_until_healthy(m):
                    log(
                        "reallocated but tunnel not healthy",
                        level=logging.ERROR,
                        event="tunnel_unhealthy",
                    )
            except Exception as exc:  # noqa: BLE001
                log(
                    f"reallocate failed: {type(exc).__name__}: {exc}",
                    level=logging.ERROR,
                    event="reallocate_failed",
                )
                try:
                    m.stop(unassign=True)
                except Exception:  # noqa: BLE001
                    pass
                stop.wait(15)
    finally:
        if not args.once:
            m.stop(unassign=True)
        try:
            if (STATE_DIR / "provider.pid").read_text().strip() == str(os.getpid()):
                (STATE_DIR / "provider.pid").unlink()
        except OSError:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
