#!/usr/bin/env python3
"""管理员后台：口令登录 + 账号调度 + 任务队列。**只用标准库**。

为什么不用 Flask/FastAPI：这个仓库的 harness 目标是在 Colab runtime 上也能跑，
依赖越少越好；而且整站只有 7 个接口，`http.server` 足够。

安全边界（默认只监听 127.0.0.1）：

* 口令用 scrypt 哈希存进凭证库（`admin/password`），不存明文、不可逆
* 会话是 HMAC 签名的过期时间戳，密钥同样在凭证库里（`admin/secret`）
* 所有写操作要求自定义头 `X-Colab-Lab: 1` —— 挡住跨站表单这类 CSRF
* Cookie 用 `HttpOnly` + `SameSite=Lax`
* 任务只能跑 `harness/` 下白名单内的脚本，参数做白名单校验，不经过 shell

启动::

    python3 harness/admin_app.py --set-password          # 交互式设置口令
    python3 harness/admin_app.py --port 8765             # 打开 http://127.0.0.1:8765
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import os
import re
import sys
import threading
import time
import uuid
from http import HTTPStatus
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable

HARNESS_DIR = Path(__file__).resolve().parent
REPO_DIR = HARNESS_DIR.parent
RESULTS_DIR = REPO_DIR / "results"
sys.path.insert(0, str(HARNESS_DIR))

import cred  # noqa: E402
import scheduler as sch  # noqa: E402

SESSION_COOKIE = "cl_session"
CSRF_HEADER = "X-Colab-Lab"
#: 只允许跑这两个脚本：env 取证与性能基线。想扩展就改这里，别放开成任意命令。
ALLOWED_SCRIPTS = {"env_report.py", "bench_matmul.py"}
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
ARG_RE = re.compile(r"^[A-Za-z0-9._/,=:-]{1,120}$")
SCRYPT = {"n": 2**14, "r": 8, "p": 1}
MIN_PASSWORD_LEN = 12
#: 会话绝对有效期与空闲超时（两者都要满足）。对公网暴露时短的才有意义。
SESSION_TTL_S = 4 * 3600
SESSION_IDLE_S = 45 * 60
LOGIN_MAX_FAILS = 5
LOGIN_LOCK_S = 30.0
#: 请求体上限：本接口最多收一条 job / 一条 OAuth 回调，64 KiB 绰绰有余。
MAX_BODY_BYTES = 64 * 1024
AUDIT_PATH = Path(os.environ.get("COLAB_LAB_CONFIG")
                  or (Path.home() / ".config" / "colab-lab")) / "audit.jsonl"


def _b64e(raw: bytes) -> str:
    return base64.b64encode(raw).decode()


def _b64d(text: str) -> bytes:
    return base64.b64decode(text.encode())


# ── 认证 ────────────────────────────────────────────────────────────────────

class Auth:
    """口令哈希 + 会话签名，两类材料都放凭证库。"""

    def __init__(self, vault: cred.Vault) -> None:
        self.vault = vault

    # 口令
    def set_password(self, password: str) -> None:
        if len(password) < MIN_PASSWORD_LEN:
            raise ValueError(f"口令至少 {MIN_PASSWORD_LEN} 位（这个页面可能对公网）")
        salt = os.urandom(16)
        digest = hashlib.scrypt(password.encode(), salt=salt, dklen=32, **SCRYPT)
        self.vault.put("admin/password",
                       {"algo": "scrypt", **SCRYPT, "salt": _b64e(salt), "hash": _b64e(digest)},
                       {"set_at": _now_iso()})

    def has_password(self) -> bool:
        return "admin/password" in self.vault.names()

    def verify_password(self, password: str) -> bool:
        if not self.has_password():
            return False
        rec = self.vault.get("admin/password")
        digest = hashlib.scrypt(password.encode(), salt=_b64d(rec["salt"]), dklen=32,
                                n=rec["n"], r=rec["r"], p=rec["p"])
        return hmac.compare_digest(_b64e(digest), rec["hash"])

    # 会话
    def _secret(self) -> bytes:
        names = self.vault.names()
        if "admin/secret" not in names:
            self.vault.put("admin/secret", {"value": _b64e(os.urandom(32))}, {"created": _now_iso()})
        return _b64d(self.vault.get("admin/secret")["value"])

    def _sign(self, issued: int, expires: int) -> str:
        msg = f"session:{issued}:{expires}"
        return hmac.new(self._secret(), msg.encode(), hashlib.sha256).hexdigest()

    def issue(self, ttl: int = SESSION_TTL_S) -> str:
        issued = int(time.time())
        expires = issued + ttl
        return f"{issued}.{expires}.{self._sign(issued, expires)}"

    def check(self, cookie_val: str | None, idle: int = SESSION_IDLE_S) -> str:
        """返回 'ok' / 'idle' / 'expired' / 'bad'。签了名的 iat 才允许滑动续期。"""
        if not cookie_val:
            return "bad"
        parts = cookie_val.split(".")
        if len(parts) != 3:
            return "bad"
        try:
            issued, expires = int(parts[0]), int(parts[1])
        except ValueError:
            return "bad"
        if not hmac.compare_digest(parts[2], self._sign(issued, expires)):
            return "bad"
        now = time.time()
        if now > expires:
            return "expired"
        if now - issued > idle:
            return "idle"
        return "ok"

    def verify(self, cookie_val: str | None) -> bool:
        return self.check(cookie_val) == "ok"

    def renew(self, cookie_val: str) -> str:
        """滑动空闲计时：绝对过期时间不变，只把 iat 换成现在。"""
        issued, expires, _ = cookie_val.split(".")
        now = int(time.time())
        exp = int(expires)
        return f"{now}.{exp}.{self._sign(now, exp)}"


_SECRET_PAT = re.compile(r"(ya\d+\.[A-Za-z0-9_\-]{10})[A-Za-z0-9_\-]{6,}")


def _scrub(text: str) -> str:
    """把可能被脚本意外打印出来的 token 打码 —— 日志会被贴进 issue，不能不带脑子往外喷。"""
    return _SECRET_PAT.sub(r"\1…", text or "")


class BodyTooLarge(Exception):
    """请求体超过上限 —— 单独一个类型，好回 413 而不是 400。"""


def _now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


# ── 应用核心（可注入依赖，方便离线测试）─────────────────────────────────────

class App:
    def __init__(
        self,
        vault: cred.Vault | None = None,
        store: sch.StateStore | None = None,
        *,
        token_for: Callable[[str], str] | None = None,
        run_code: Callable[..., dict] | None = None,
        probe: Callable[[str], dict] | None = None,
        min_interval_s: float = sch.DEFAULT_MIN_INTERVAL_S,
        job_timeout: int = 900,
        accelerator: str = "T4",
    ) -> None:
        self.vault = vault or cred.Vault()
        self.store = store or sch.StateStore()
        self.auth = Auth(self.vault)
        self.min_interval_s = min_interval_s
        self.job_timeout = job_timeout
        self.accelerator = accelerator

        self._token_for = token_for or self._default_token_for
        self._run_code = run_code or self._default_run_code
        self._probe = probe or self._default_probe

        self._lock = threading.RLock()
        self._queue: list[str] = []
        self._holders: dict[str, str] = {}
        self._oauth_states: dict[str, dict[str, Any]] = {}
        self._login_fails: dict[str, list[float]] = {}
        self._stop = threading.Event()
        self._worker: threading.Thread | None = None

    # —— 默认依赖（真实现，测试时替换）——

    @staticmethod
    def _default_token_for(slug: str) -> str:
        import colab_auth

        return colab_auth.get_account_token(slug)

    @staticmethod
    def _default_run_code(token: str, code: str, accelerator: str, timeout: int) -> dict:
        import remote_runner

        return remote_runner.run_code(token, code, accelerator, timeout)

    @staticmethod
    def _default_probe(token: str) -> dict:
        import remote_runner

        return remote_runner.probe_assignments(token)

    def has_token(self, slug: str) -> bool:
        try:
            return f"colab/account/{slug}" in self.vault.names()
        except Exception:  # noqa: BLE001
            return False

    # —— 审计 ——

    def audit(self, event: str, **fields: Any) -> None:
        """一行一个事件，追加写。审计失败不能影响主流程。"""
        try:
            AUDIT_PATH.parent.mkdir(parents=True, exist_ok=True)
            os.chmod(AUDIT_PATH.parent, 0o700)
            rec = {"ts": _now_iso(), "event": event, **fields}
            fd = os.open(AUDIT_PATH, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            with os.fdopen(fd, "a") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")
        except Exception:  # noqa: BLE001
            pass

    # —— 登录限速 ——

    def login_allowed(self, ip: str) -> bool:
        with self._lock:
            stamps = [t for t in self._login_fails.get(ip, []) if t > time.time() - LOGIN_LOCK_S]
            self._login_fails[ip] = stamps
            return len(stamps) < LOGIN_MAX_FAILS

    def note_login(self, ip: str, ok: bool) -> None:
        with self._lock:
            if ok:
                self._login_fails.pop(ip, None)
            else:
                self._login_fails.setdefault(ip, []).append(time.time())

    # —— 账号 ——

    def overview(self) -> dict[str, Any]:
        now = time.time()
        accounts = self.store.accounts()
        with self._lock:
            holding = set(self._holders)
        chosen, rows = sch.rank(accounts, now, min_interval_s=self.min_interval_s, holding=holding)
        by_slug = {a.slug: a for a in accounts}
        for row in rows:
            a = by_slug[row["slug"]]
            row.update({
                "enabled": a.enabled,
                "has_token": self.has_token(a.slug),
                "last_error": a.last_error,
                "holding": a.slug in holding,
                "added_at": a.added_at,
            })
        return {
            "now": now,
            "accounts": rows,
            "chosen": chosen.slug if chosen else None,
            "jobs": self.store.jobs(limit=40),
            "config": {"min_interval_s": self.min_interval_s, "accelerator": self.accelerator,
                       "job_timeout": self.job_timeout, "allowed_scripts": sorted(ALLOWED_SCRIPTS),
                       "queue_len": len(self._queue)},
        }

    def toggle_account(self, slug: str, enabled: bool) -> bool:
        acc = self.store.get(slug)
        if not acc:
            return False
        acc.enabled = enabled
        self.store.update(acc)
        return True

    def remove_account(self, slug: str) -> bool:
        removed = self.store.remove(slug)
        try:
            self.vault.delete(f"colab/account/{slug}")
        except Exception:  # noqa: BLE001 — 凭据删失败不该阻断清理
            pass
        return removed

    def reset_account(self, slug: str) -> bool:
        """清掉失败计数与退避 —— 只在确认过是瞬时故障时用。"""
        acc = self.store.get(slug)
        if not acc:
            return False
        acc.consecutive_failures = 0
        acc.cooldown_until = 0.0
        acc.last_error = ""
        self.store.update(acc)
        return True

    # —— OAuth 录入 ——

    def oauth_start(self) -> dict[str, str]:
        from google_auth_oauthlib.flow import InstalledAppFlow
        from mcp_server_colab_exec.colab_runtime import CLIENT_CONFIG, SCOPES

        verifier = base64.urlsafe_b64encode(os.urandom(48)).decode().rstrip("=")
        challenge = base64.urlsafe_b64encode(
            hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
        redirect_uri = "http://localhost:8765/"
        flow = InstalledAppFlow.from_client_config(CLIENT_CONFIG, SCOPES)
        flow.redirect_uri = redirect_uri
        url, state = flow.authorization_url(access_type="offline", prompt="consent",
                                           code_challenge=challenge,
                                           code_challenge_method="S256")
        with self._lock:
            self._oauth_states[state] = {"verifier": verifier, "redirect_uri": redirect_uri,
                                        "created": time.time()}
        return {"url": url, "state": state}

    def oauth_finish(self, redirect_url: str, slug: str, email: str = "") -> dict[str, Any]:
        from urllib.parse import parse_qs, urlparse

        from google_auth_oauthlib.flow import InstalledAppFlow
        from mcp_server_colab_exec.colab_runtime import CLIENT_CONFIG, SCOPES

        if not SLUG_RE.match(slug):
            raise ValueError("slug 只能是小写字母/数字/-/_，且以字母数字开头，最长 32")
        qs = parse_qs(urlparse(redirect_url).query)
        state = (qs.get("state") or [""])[0]
        with self._lock:
            info = self._oauth_states.pop(state, None)
        if not info:
            raise ValueError("state 不匹配或已过期，请重新发起授权")
        if "code=" not in redirect_url:
            raise ValueError("粘贴的 URL 里没有 code= 参数")

        os.environ.setdefault("OAUTHLIB_INSECURE_TRANSPORT", "1")
        flow = InstalledAppFlow.from_client_config(CLIENT_CONFIG, SCOPES)
        flow.redirect_uri = info["redirect_uri"]
        flow.fetch_token(authorization_response=redirect_url, code_verifier=info["verifier"])
        payload = json.loads(flow.credentials.to_json())

        import colab_auth

        colab_auth.store_account_token(slug, payload, {"account": email or slug, "added": _now_iso()})
        acc = self.store.upsert(sch.Account(slug=slug, email=email or slug))
        return {"slug": acc.slug, "email": acc.email, "has_token": self.has_token(slug)}

    # —— 账号自检 ——

    def test_account(self, slug: str) -> dict[str, Any]:
        try:
            token = self._token_for(slug)
        except Exception as exc:  # noqa: BLE001
            return {"verdict": "TOKEN_ERROR", "reason": str(exc)[:300], "entries": 0}
        return self._probe(token)

    # —— 任务 ——

    def submit_job(self, script: str, argv: list[str]) -> dict[str, Any]:
        if script not in ALLOWED_SCRIPTS:
            raise ValueError(f"脚本不在白名单：{script}（允许：{', '.join(sorted(ALLOWED_SCRIPTS))}）")
        for a in argv:
            if not ARG_RE.match(a):
                raise ValueError(f"参数不合法：{a!r}")
            if a.split("=")[0] in ("--out", "-o"):
                raise ValueError("--out 由服务端决定，不接受外部指定")
        job = {
            "id": uuid.uuid4().hex[:12],
            "script": script,
            "argv": argv,
            "status": "queued",
            "account": None,
            "created": time.time(),
            "started": None,
            "finished": None,
            "exit_code": None,
            "error": None,
            "artifact": None,
            "tail": "",
            "candidates": [],
        }
        self.store.add_job(job)
        with self._lock:
            self._queue.append(job["id"])
        return job

    def start_worker(self) -> None:
        if self._worker and self._worker.is_alive():
            return
        self._stop.clear()
        self._worker = threading.Thread(target=self._worker_loop, name="job-worker", daemon=True)
        self._worker.start()

    def stop_worker(self) -> None:
        self._stop.set()

    def _worker_loop(self) -> None:
        while not self._stop.is_set():
            with self._lock:
                job_id = self._queue.pop(0) if self._queue else None
            if job_id is None:
                self._stop.wait(0.4)
                continue
            self._execute(job_id)

    def pending(self) -> int:
        with self._lock:
            return len(self._queue)

    def _execute(self, job_id: str) -> None:
        job = next((j for j in self.store.jobs(limit=sch.MAX_JOBS) if j["id"] == job_id), None)
        if not job:
            return
        now = time.time()
        accounts = self.store.accounts()
        with self._lock:
            holding = set(self._holders)
        chosen, rows = sch.rank(accounts, now, min_interval_s=self.min_interval_s, holding=holding)

        if not chosen:
            reasons = "；".join(f"{r['slug']}: {r['reason']}" for r in rows) or "没有任何账号"
            self.store.update_job(job_id, status="no_account", finished=now,
                                  error=f"没有可用账号 —— {reasons}", candidates=rows)
            return

        with self._lock:
            self._holders[chosen.slug] = job_id
        self.store.update_job(job_id, status="running", account=chosen.slug,
                              started=now, candidates=rows)
        out_path = f"/tmp/{job_id}.json"
        rc = None
        tail = ""
        try:
            token = self._token_for(chosen.slug)
            import remote_runner

            code = remote_runner.wrap_script(HARNESS_DIR / job["script"], job["argv"] + ["--out", out_path])
            result = self._run_code(token, code, self.accelerator, self.job_timeout)
            parsed = remote_runner.extract(result)
            rc, tail = parsed["rc"], _scrub(parsed["tail"])
            artifact_path = None
            if parsed["artifact"] is not None:
                RESULTS_DIR.mkdir(exist_ok=True)
                artifact_path = RESULTS_DIR / f"{job_id}-{Path(job['script']).stem}.json"
                artifact_path.write_text(json.dumps(parsed["artifact"], indent=2, ensure_ascii=False))
            ok = rc == 0
            stderr_hint = (result.get("stderr") or "").strip().splitlines()
            if ok:
                sch.on_success(chosen)
            else:
                sch.on_failure(chosen, f"rc={rc} {stderr_hint[-1][:200] if stderr_hint else ''}")
            self.store.update(chosen)
            self.store.update_job(job_id, status="ok" if ok else "failed", exit_code=rc,
                                  finished=time.time(), tail=tail,
                                  artifact=str(artifact_path) if artifact_path else None,
                                  error=None if ok else _scrub(
                                      stderr_hint[-1][:300] if stderr_hint else f"rc={rc}"))
        except Exception as exc:  # noqa: BLE001 — 任何异常都要把号放回池子并记失败
            sch.on_failure(chosen, f"{type(exc).__name__}: {exc}")
            self.store.update(chosen)
            self.store.update_job(job_id, status="failed", finished=time.time(), exit_code=rc,
                                  error=_scrub(f"{type(exc).__name__}: {exc}"[:300]), tail=tail)
        finally:
            with self._lock:
                self._holders.pop(chosen.slug, None)


# ── HTTP ────────────────────────────────────────────────────────────────────

class Handler(BaseHTTPRequestHandler):
    app: App
    trust_proxy = False          # 默认不信 X-Forwarded-*；挂 Cloudflare 时才开
    force_secure_cookie = False  # 或者让 X-Forwarded-Proto 自动决定
    server_version = "lab"
    sys_version = ""
    protocol_version = "HTTP/1.1"
    timeout = 20                 # 防 slowloris：连接不许一直吊着
    _pending_cookie: str | None = None

    # 路由：(方法, 编译后的正则, 处理函数名)
    def log_message(self, fmt: str, *args: Any) -> None:  # 静音默认访问日志
        sys.stderr.write(f"[admin] {self.address_string()} {fmt % args}\n")

    # —— 工具 ——

    def _body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY_BYTES:
            raise BodyTooLarge(f"请求体超过 {MAX_BODY_BYTES} 字节")
        if not length:
            return {}
        raw = self.rfile.read(length)
        try:
            return json.loads(raw)
        except json.JSONDecodeError as exc:
            raise ValueError(f"请求体不是合法 JSON: {exc}") from exc

    def _cookie_session(self) -> str | None:
        raw = self.headers.get("Cookie")
        if not raw:
            return None
        jar = SimpleCookie()
        try:
            jar.load(raw)
        except Exception:  # noqa: BLE001
            return None
        return jar[SESSION_COOKIE].value if SESSION_COOKIE in jar else None

    def _authed(self) -> bool:
        return self.app.auth.verify(self._cookie_session())

    # —— 网络身份与安全头 ——

    def client_ip(self) -> str:
        """限速/审计用的真实来源。只有显式信任代理时才看 CF 头。"""
        if self.trust_proxy:
            cf = (self.headers.get("CF-Connecting-IP") or "").strip()
            if cf:
                return cf
            fwd = (self.headers.get("X-Forwarded-For") or "").split(",")[0].strip()
            if fwd:
                return fwd
        return self.client_address[0]

    def is_secure(self) -> bool:
        if self.force_secure_cookie:
            return True
        return (self.headers.get("X-Forwarded-Proto") or "").lower() == "https"

    def _sec_headers(self, nonce: str | None = None) -> dict[str, str]:
        csp = ("default-src 'none'; "
               f"script-src {f'nonce-{nonce}' if nonce else chr(39) + 'none' + chr(39)}; "
               f"style-src {f'nonce-{nonce}' if nonce else chr(39) + 'none' + chr(39)}; "
               "img-src 'self' data:; connect-src 'self'; base-uri 'none'; "
               "form-action 'none'; frame-ancestors 'none'")
        hdrs = {
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY",
            "Referrer-Policy": "no-referrer",
            "Permissions-Policy": "geolocation=(), microphone=(), camera=()",
            "Cross-Origin-Opener-Policy": "same-origin",
            "Content-Security-Policy": csp,
        }
        if self.is_secure():
            hdrs["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"
        return hdrs

    def _json(self, code: int, payload: Any, extra_headers: dict[str, str] | None = None) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        for k, v in self._sec_headers().items():
            self.send_header(k, v)
        for k, v in (extra_headers or {}).items():
            self.send_header(k, v)
        pending = getattr(self, "_pending_cookie", None)
        if pending and not (extra_headers or {}).get("Set-Cookie"):
            self.send_header("Set-Cookie", pending)
        self.end_headers()
        self.wfile.write(data)

    def _html(self, code: int, text: str) -> None:
        nonce = _b64e(os.urandom(18))
        text = text.replace("<script>", f'<script nonce="{nonce}">').replace(
            "<style>", f'<style nonce="{nonce}">')
        data = text.encode()
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        for k, v in self._sec_headers(nonce).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    # —— 分发 ——

    def do_GET(self) -> None:  # noqa: N802
        self._dispatch("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._dispatch("POST")

    def do_DELETE(self) -> None:  # noqa: N802
        self._dispatch("DELETE")

    def _dispatch(self, method: str) -> None:
        path = self.path.partition("?")[0]
        try:
            if method == "GET" and path in ("/", "/index.html"):
                return self._html(200, (HARNESS_DIR / "admin_ui.html").read_text())
            if method == "GET" and path == "/api/session":
                return self._json(200, {"authenticated": self._authed(),
                                        "configured": self.app.auth.has_password()})
            if method == "POST" and path == "/api/login":
                return self._login()

            # 以下全部要求登录
            session = self._cookie_session()
            state = self.app.auth.check(session) if session else "bad"
            if state != "ok":
                if state in ("idle", "expired"):
                    self.app.audit("session_rejected", state=state, ip=self.client_ip())
                    return self._json(401, {"error": "会话已失效，请重新登录"})
                return self._json(401, {"error": "未登录"})
            new_cookie = self._renew_cookie(session)
            if method in ("POST", "DELETE") and self.headers.get(CSRF_HEADER) != "1":
                self.app.audit("csrf_rejected", path=path, ip=self.client_ip())
                return self._json(403, {"error": f"缺少 {CSRF_HEADER} 请求头"})
            self._pending_cookie = new_cookie

            if method == "GET" and path == "/api/overview":
                return self._json(200, self.app.overview())
            if method == "POST" and path == "/api/logout":
                return self._json(200, {"ok": True},
                                  {"Set-Cookie": f"{SESSION_COOKIE}=; {self._cookie_attrs().replace(f'Max-Age={SESSION_TTL_S}', 'Max-Age=0')}"})
            if method == "POST" and path == "/api/oauth/start":
                return self._json(200, self.app.oauth_start())
            if method == "POST" and path == "/api/oauth/finish":
                body = self._body()
                out = self.app.oauth_finish(
                    body.get("redirect_url", ""), body.get("slug", ""), body.get("email", ""))
                self.app.audit("account_add", slug=out["slug"], ip=self.client_ip())
                return self._json(200, out)
            if method == "POST" and path == "/api/jobs":
                body = self._body()
                argv = body.get("argv") or []
                if not isinstance(argv, list) or not all(isinstance(a, str) for a in argv):
                    raise ValueError("argv 必须是字符串数组")
                job = self.app.submit_job(body.get("script", ""), argv)
                self.app.audit("job_submit", job=job["id"], script=job["script"], ip=self.client_ip())
                return self._json(200, job)

            m = re.fullmatch(r"/api/accounts/([a-z0-9_-]{1,32})/toggle", path)
            if m and method == "POST":
                enabled = bool(self._body().get("enabled", True))
                ok = self.app.toggle_account(m.group(1), enabled)
                self.app.audit("account_toggle", slug=m.group(1), enabled=enabled, ip=self.client_ip())
                return self._json(200 if ok else 404, {"ok": ok})

            m = re.fullmatch(r"/api/accounts/([a-z0-9_-]{1,32})/test", path)
            if m and method == "POST":
                return self._json(200, self.app.test_account(m.group(1)))

            m = re.fullmatch(r"/api/accounts/([a-z0-9_-]{1,32})/reset", path)
            if m and method == "POST":
                ok = self.app.reset_account(m.group(1))
                return self._json(200 if ok else 404, {"ok": ok})

            m = re.fullmatch(r"/api/accounts/([a-z0-9_-]{1,32})", path)
            if m and method == "DELETE":
                ok = self.app.remove_account(m.group(1))
                self.app.audit("account_delete", slug=m.group(1), ip=self.client_ip())
                return self._json(200 if ok else 404, {"ok": ok})

            return self._json(404, {"error": f"没有这个接口：{method} {path}"})
        except BodyTooLarge as exc:
            self.app.audit("body_too_large", path=path, ip=self.client_ip())
            return self._json(413, {"error": str(exc)})
        except ValueError as exc:
            return self._json(400, {"error": str(exc)})
        except Exception as exc:  # noqa: BLE001
            return self._json(500, {"error": f"{type(exc).__name__}: {exc}"})

    def _cookie_attrs(self) -> str:
        secure = "; Secure" if self.is_secure() else ""
        return f"Path=/; HttpOnly; SameSite=Lax; Max-Age={SESSION_TTL_S}{secure}"

    def _renew_cookie(self, session: str) -> str | None:
        """只在需要时下发新 Cookie，避免每个请求都 Set-Cookie。"""
        issued = int(session.split(".")[0])
        if time.time() - issued < SESSION_IDLE_S / 3:
            return None
        return f"{SESSION_COOKIE}={self.app.auth.renew(session)}; {self._cookie_attrs()}"

    def _login(self) -> None:
        ip = self.client_ip()
        if not self.app.login_allowed(ip):
            self.app.audit("login_locked", ip=ip)
            return self._json(429, {"error": "失败次数过多，稍后再试"})
        try:
            password = str(self._body().get("password", ""))
        except BodyTooLarge as exc:
            self.app.audit("body_too_large", path=path, ip=self.client_ip())
            return self._json(413, {"error": str(exc)})
        except ValueError as exc:
            return self._json(400, {"error": str(exc)})
        if not self.app.auth.has_password():
            return self._json(409, {"error": "还没有设置口令，先在服务器上跑 --set-password"})
        if not self.app.auth.verify_password(password):
            self.app.note_login(ip, False)
            self.app.audit("login_fail", ip=ip)
            return self._json(401, {"error": "口令不对"})
        self.app.note_login(ip, True)
        self.app.audit("login_ok", ip=ip)
        cookie = f"{SESSION_COOKIE}={self.app.auth.issue()}; {self._cookie_attrs()}"
        return self._json(200, {"ok": True}, {"Set-Cookie": cookie})


def make_server(host: str, port: int, app: App, *, trust_proxy: bool = False,
                force_secure_cookie: bool = False) -> ThreadingHTTPServer:
    handler = type("BoundHandler", (Handler,), {"app": app, "trust_proxy": trust_proxy,
                                               "force_secure_cookie": force_secure_cookie})
    httpd = ThreadingHTTPServer((host, port), handler)
    httpd.daemon_threads = True
    return httpd


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="colab-lab 管理员后台")
    ap.add_argument("--host", default="127.0.0.1", help="默认只监听本机")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--min-interval", type=float, default=sch.DEFAULT_MIN_INTERVAL_S)
    ap.add_argument("--job-timeout", type=int, default=900)
    ap.add_argument("--accelerator", default="T4")
    ap.add_argument("--trust-proxy", action="store_true",
                    help="信任 CF-Connecting-IP / X-Forwarded-For（挂在 Cloudflare 后面时开）")
    ap.add_argument("--secure-cookie", action="store_true",
                    help="强制 Secure Cookie（HTTPS 上或代理没传 X-Forwarded-Proto 时用）")
    ap.add_argument("--set-password", action="store_true", help="设置/重置管理员口令")
    ap.add_argument("--import-legacy", metavar="SLUG", default=None,
                    help="把单账号时代的 colab/oauth 条目导入为具名账号")
    ap.add_argument("--import-email", default="", help="配合 --import-legacy 记录邮箱备注")
    ap.add_argument("--password", default=os.environ.get("ADMIN_PASS"),
                    help="配合 --set-password 非交互使用（也可用 ADMIN_PASS 环境变量）")
    args = ap.parse_args(argv)

    # 首次运行自动建库，省掉"先 init 再启动"的一步
    vault = cred.Vault()
    if not vault.path.exists():
        cred.Vault.init(vault.path, vault.key_path)
        print(f"已创建凭证库：{vault.path}")
    if args.set_password:
        pw = args.password
        if not pw:
            import getpass

            pw = getpass.getpass(f"新口令（≥{MIN_PASSWORD_LEN} 位）：")
            if pw != getpass.getpass("再输一遍："):
                print("两次不一致")
                return 2
        Auth(vault).set_password(pw)
        print("口令已写入凭证库 admin/password")
        return 0

    if args.import_legacy:
        slug = args.import_legacy
        if not SLUG_RE.match(slug):
            print("slug 只能是小写字母/数字/-/_")
            return 2
        info = vault.get("colab/oauth")
        email = args.import_email or vault.meta("colab/oauth").get("account", "")
        vault.put(f"colab/account/{slug}", info,
                  {"account": email or slug, "note": "imported from colab/oauth"})
        sch.StateStore().upsert(sch.Account(slug=slug, email=email or slug))
        print(f"已导入为账号 {slug}（原条目 colab/oauth 保留，可自行删除）")
        return 0

    app = App(vault=vault, min_interval_s=args.min_interval,
              job_timeout=args.job_timeout, accelerator=args.accelerator)
    if not app.auth.has_password():
        print("还没有管理员口令：先跑 `python3 harness/admin_app.py --set-password`")
        return 2
    app.start_worker()
    httpd = make_server(args.host, args.port, app, trust_proxy=args.trust_proxy,
                        force_secure_cookie=args.secure_cookie)
    print(f"管理员后台: http://{args.host}:{args.port}   (Ctrl-C 退出)")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n退出")
    finally:
        app.stop_worker()
        httpd.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
