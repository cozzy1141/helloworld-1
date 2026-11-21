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
import hashlib
import json
import os
import signal
import subprocess
import sys
import threading
import time
import urllib.parse
from pathlib import Path

import requests

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import colab_auth  # noqa: E402

RELAY_LISTEN = "127.0.0.1:18881"
RELAY_BACKEND = "colab=127.0.0.1:19002"
BRIDGE_BIN = "/home/collin/bridge/bridge"
TOKEN_FILE = "/home/collin/.config/bridge/ecs.token"
STATE_DIR = Path.home() / ".local/state/colab-lab/bridge-executor"
REMOTE_BASE = "/content/.bridge"


def now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime())


def log(msg: str) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    line = f"{now()} {msg}\n"
    with open(STATE_DIR / "provider.log", "a", encoding="utf-8") as f:
        f.write(line)
    sys.stderr.write(line)
    sys.stderr.flush()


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
                    headers=headers, params={"authuser": "0"}, timeout=15,
                )
                if r.status_code < 400:
                    self.last_ok = time.time()
            except Exception as exc:  # noqa: BLE001
                log(f"keepalive error: {type(exc).__name__}: {exc}")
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
            f"bridge-executor:{self.args.account}:{self.args.name}".encode()).hexdigest()[:32]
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
            log(f"contents root probe failed: {exc}; assuming /")
            self.contents_prefix = "content/.bridge"
        log(f"kernel={self.kernel} contents_prefix={self.contents_prefix}")

    def _headers(self) -> dict:
        return {
            "X-Colab-Runtime-Proxy-Token": self.proxy_token,
            "X-Colab-Client-Agent": "vscode",
            "Content-Type": "application/json",
        }

    def _contents(self, method: str, path: str, **kw):
        url = f"{self.proxy_url}/api/contents/{urllib.parse.quote(path, safe='/')}"
        r = requests.request(method, url, headers=self._headers(), timeout=180, **kw)
        r.raise_for_status()
        return r.json() if r.content else {}

    def upload(self, path: str, data: bytes, mode: int = 0o600) -> None:
        body = {"type": "file", "format": "base64",
                "content": base64.b64encode(data).decode("ascii")}
        self._contents("PUT", path, json=body)
        # contents path 可能相对 "/" 或 "/content"，但执行端固定用 /content/.bridge。
        real = REMOTE_BASE + "/" + path.rsplit("/", 1)[-1]
        self.exec(f"import os; os.chmod({real!r}, {mode:o}); print('ok')")

    def exec(self, code: str, timeout: int = 120):
        from mcp_server_colab_exec import colab_runtime as cr

        # token 可能刚被 keepalive 线程刷新；优先用最新值。
        if self.keepalive and self.keepalive.last_token:
            self.token = self.keepalive.last_token
        return cr.execute_code(self.proxy_url, self.proxy_token, self.kernel, code,
                               timeout=timeout, access_token=self.token,
                               endpoint=self.endpoint)

    # ---- bridge 侧 ----
    def start_serve(self) -> None:
        tok = Path(self.args.token_file).read_text().strip()
        if len(tok) < 24:
            raise RuntimeError(f"{self.args.token_file} 里没有有效 BRIDGE_TOKEN")
        env = (f"BRIDGE_TOKEN={tok}\n"
               f"BRIDGE_CONFIG={self.args.config}\n"
               f"LD_LIBRARY_PATH=/usr/lib64-nvidia\n").encode()
        self.exec(f"import os; os.makedirs('{REMOTE_BASE}', mode=0o700, exist_ok=True); print('ok')")
        # 必须用 contents API 建目录；只在文件系统 mkdir 的话 Jupyter 的
        # contents manager 看不到，PUT 子文件会 500。
        try:
            self._contents("PUT", self.contents_prefix, json={"type": "directory"})
        except Exception:  # noqa: BLE001 — 已存在
            pass
        self.upload(self.contents_prefix + "/executor.env", env, 0o600)
        self.upload(self.contents_prefix + "/bridge",
                    Path(self.args.binary).read_bytes(), 0o755)
        code = f'''
import os, subprocess, time
base = {REMOTE_BASE!r}
env = {{}}
for line in open(base + "/executor.env"):
    line = line.strip()
    if line and not line.startswith("#"):
        k, v = line.split("=", 1); env[k] = v
log = open(base + "/serve.log", "ab")
cmd = [base + "/bridge", "serve",
       "-connect", {self.args.relay!r}, "-name", {self.args.name!r},
       "-roots", "/content,/tmp", "-session=false",
       "-env-passthrough", "LD_LIBRARY_PATH",
       "-max-jobs", {str(self.args.max_jobs)!r}, "-timeout", "30m",
       "-max-output", "8388608"]
p = subprocess.Popen(cmd, cwd="/content", env={{**os.environ, **env}},
                     stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                     start_new_session=True)
open(base + "/serve.pid", "w").write(str(p.pid))
time.sleep(1.2)
print("BRIDGE_PID", p.pid, "ALIVE", p.poll() is None)
'''
        out, err, rc = self.exec(code, timeout=60)
        log(f"serve start rc={rc} out={out.strip()[:300]} err={err.strip()[:300]}")
        self.serve_pid = self._read_pid()
        if self.serve_pid <= 0:
            raise RuntimeError("bridge serve 没有留下 pid")

    def _read_pid(self) -> int:
        out, _, _ = self.exec(
            f"import re;print(re.sub(r'\\D','',open('{REMOTE_BASE}/serve.pid').read()))",
            timeout=30)
        try:
            return int(out.strip().splitlines()[-1])
        except Exception:  # noqa: BLE001
            return 0

    def serve_alive(self) -> bool:
        if self.serve_pid <= 0:
            return False
        out, _, rc = self.exec(
            f"import os; pid={self.serve_pid}; "
            f"print('YES' if os.path.exists(f'/proc/{{pid}}') else 'NO')", timeout=30)
        return rc == 0 and "YES" in out

    def serve_log_tail(self, n: int = 40) -> str:
        out, _, _ = self.exec(
            f"print(''.join(open('{REMOTE_BASE}/serve.log', errors='replace').readlines()[-{n}:]))",
            timeout=30)
        return out

    def stop(self, unassign: bool = True) -> None:
        try:
            if self.serve_pid > 0:
                self.exec(f"import os,signal\n"
                          f"try: os.kill({self.serve_pid}, signal.SIGTERM)\n"
                          f"except Exception: pass\nprint('stopped')", timeout=30)
        except Exception as exc:  # noqa: BLE001
            log(f"stop serve error: {exc}")
        if self.keepalive:
            self.keepalive.stop.set()
        if unassign and self.endpoint:
            try:
                from mcp_server_colab_exec import colab_runtime as cr
                cr.unassign_runtime(self.token, self.endpoint)
            except Exception as exc:  # noqa: BLE001
                log(f"unassign error: {exc}")

    def state(self) -> dict:
        return {
            "name": self.args.name, "endpoint": self.endpoint,
            "proxy_url": self.proxy_url, "kernel": self.kernel,
            "serve_pid": self.serve_pid, "accelerator": self.args.accelerator,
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


def ensure_relay(bridge: str, token_file: str) -> None:
    """确保本机第二 relay 在线。幂等：有 pid 且活着就等它，不重复拉进程。"""
    if relay_agents() is not None:
        return
    STATE_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    if _pid_alive(_read_pid(RELAY_PID)):
        for _ in range(20):
            time.sleep(0.3)
            if relay_agents() is not None:
                return
    tok = Path(token_file).read_text().strip()
    log = open(STATE_DIR / "relay.log", "ab")
    env = dict(os.environ, RELAY_TOKEN=tok)
    proc = subprocess.Popen([bridge, "relay", "-listen", RELAY_LISTEN,
                             "-backend", RELAY_BACKEND, "-token-env", "RELAY_TOKEN"],
                            stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                            start_new_session=True, env=env)
    RELAY_PID.write_text(str(proc.pid))
    for _ in range(20):
        time.sleep(0.3)
        if relay_agents() is not None:
            log.write(b"[bridge-executor] relay ready\n"); log.flush()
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
    m.start_serve()
    deadline = time.time() + timeout
    while time.time() < deadline:
        if has_colab_agent(m.args.name):
            write_state(m)
            return True
        time.sleep(2)
    log("tunnel 未在时限内出现；serve 日志尾部：\n" + m.serve_log_tail())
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
    args = ap.parse_args(argv)

    STATE_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(STATE_DIR, 0o700)
    # 自己写 pid：外层用 setsid/nohup 启动时 $! 可能只是包装 shell 的 pid。
    (STATE_DIR / "provider.pid").write_text(str(os.getpid()))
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
                m.allocate()
                if mount_until_healthy(m):
                    log(f"mounted name={args.name} endpoint={m.endpoint} pid={m.serve_pid}")
                    if args.once:
                        print(json.dumps(m.state(), indent=2))
                        return 0
                    break
            except Exception as exc:  # noqa: BLE001
                log(f"mount failed: {type(exc).__name__}: {exc}")
                m.stop(unassign=True)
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
                log(f"ensure relay failed: {type(exc).__name__}: {exc}")
                continue
            if has_colab_agent(args.name):
                misses = 0
                continue
            misses += 1
            log(f"colab agent missing ({misses}/3)")
            if misses < 3:
                continue
            log("health lost -> restart bridge serve")
            try:
                m.start_serve()
                if mount_until_healthy(m, timeout=60):
                    misses = 0
                    continue
            except Exception as exc:  # noqa: BLE001
                log(f"restart serve failed: {type(exc).__name__}: {exc}")
            log("runtime unreachable -> reallocate")
            try:
                m.stop(unassign=True)
            except Exception as exc:  # noqa: BLE001
                log(f"stop old runtime failed: {type(exc).__name__}: {exc}")
            m = Mount(args)
            misses = 0
            try:
                m.allocate()
                if not mount_until_healthy(m):
                    log("reallocated but tunnel not healthy")
            except Exception as exc:  # noqa: BLE001
                log(f"reallocate failed: {type(exc).__name__}: {exc}")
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
