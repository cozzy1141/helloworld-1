#!/usr/bin/env python3
"""管理员口令哈希 + 会话签名（HMAC Cookie）。

从 admin_app.py 拆出：Auth 只依赖凭证库与几个常量，与 App/HTTP 层无关。
admin_app.py 从这里 re-import 需要的名字（Auth、SESSION_*、CSRF_HEADER、
MIN_PASSWORD_LEN、_b64e、_now_iso），测试里的 `aa.Auth` / `aa.SESSION_*`
保持可用。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
import threading
import time

import cred  # noqa: E402

SESSION_COOKIE = "cl_session"
CSRF_HEADER = "X-Colab-Lab"
SCRYPT = {"n": 2**14, "r": 8, "p": 1}
MIN_PASSWORD_LEN = 12
#: 会话绝对有效期与空闲超时（两者都要满足）。对公网暴露时短的才有意义。
SESSION_TTL_S = 4 * 3600
SESSION_IDLE_S = 45 * 60


def _b64e(raw: bytes) -> str:
    return base64.b64encode(raw).decode()


def _b64d(text: str) -> bytes:
    return base64.b64decode(text.encode())


def _now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


class Auth:
    """口令哈希 + 会话签名，两类材料都放凭证库。"""

    def __init__(self, vault: cred.Vault) -> None:
        self.vault = vault
        self._revoked: set[str] = set()
        #: 按「绝对过期时刻」撤销整条会话链：滑动续期会换 iat/签名，
        #: 只按 Cookie 字符串撤销会漏掉同一会话续期前的旧副本。
        self._revoked_expiries: set[int] = set()
        self._revoked_lock = threading.Lock()

    # 口令
    def set_password(self, password: str) -> None:
        if len(password) < MIN_PASSWORD_LEN:
            raise ValueError(f"口令至少 {MIN_PASSWORD_LEN} 位（这个页面可能对公网）")
        salt = os.urandom(16)
        digest = hashlib.scrypt(password.encode(), salt=salt, dklen=32, **SCRYPT)
        self.vault.put(
            "admin/password",
            {"algo": "scrypt", **SCRYPT, "salt": _b64e(salt), "hash": _b64e(digest)},
            {"set_at": _now_iso()},
        )
        # 轮换口令同时轮换会话签名密钥：旧 Cookie 立即失效。
        self.vault.put("admin/secret", {"value": _b64e(os.urandom(32))}, {"created": _now_iso()})
        # 如果运维维护了明文条目（docs/ADMIN.md 的取回方式），一并更新，
        # 否则 `cred.py get admin/web-password` 会拿到旧口令。不存在就不创建，
        # 不把「明文入库」强加给不需要它的人。
        try:
            if "admin/web-password" in self.vault.names():
                self.vault.put(
                    "admin/web-password",
                    {"text": password},
                    {"set_at": _now_iso(), "note": "随管理员口令轮换同步"},
                )
        except Exception:  # noqa: BLE001 — 哈希已经写好，明文同步失败不应让改口令整体失败
            pass

    def has_password(self) -> bool:
        return "admin/password" in self.vault.names()

    def verify_password(self, password: str) -> bool:
        if not self.has_password():
            return False
        rec = self.vault.get("admin/password")
        digest = hashlib.scrypt(
            password.encode(), salt=_b64d(rec["salt"]), dklen=32, n=rec["n"], r=rec["r"], p=rec["p"]
        )
        return hmac.compare_digest(_b64e(digest), rec["hash"])

    # 会话
    def _secret(self) -> bytes:
        names = self.vault.names()
        if "admin/secret" not in names:
            self.vault.put(
                "admin/secret", {"value": _b64e(os.urandom(32))}, {"created": _now_iso()}
            )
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
        with self._revoked_lock:
            if cookie_val in self._revoked or expires in self._revoked_expiries:
                return "revoked"
        now = time.time()
        if now > expires:
            return "expired"
        if now - issued > idle:
            return "idle"
        return "ok"

    @staticmethod
    def _expiry_of(cookie_val: str) -> int:
        parts = cookie_val.split(".")
        try:
            return int(parts[1]) if len(parts) == 3 else 0
        except ValueError:
            return 0

    def revoke(self, cookie_val: str | None) -> None:
        """服务端撤销：登出后同一个 Cookie（以及它的续期副本）不能再用。

        同时轮换会话签名密钥：这样吊销状态不依赖内存 set，admin 重启后旧 Cookie
        仍然失效。代价是登出会让该管理员的所有会话一起失效（单管理员场景可接受）。
        """
        if not cookie_val:
            return
        with self._revoked_lock:
            self._revoked.add(cookie_val)
            expires = self._expiry_of(cookie_val)
            if expires:
                self._revoked_expiries.add(expires)
            # 签名 Cookie 最长 4h；过期条目可以安全清掉，避免无限增长。
            if len(self._revoked) > 4096:
                now = int(time.time())
                self._revoked = {c for c in self._revoked if self._expiry_of(c) > now}
                self._revoked_expiries = {e for e in self._revoked_expiries if e > now}
        try:
            self.vault.put(
                "admin/secret",
                {"value": _b64e(os.urandom(32))},
                {"created": _now_iso(), "reason": "logout"},
            )
        except Exception:  # noqa: BLE001 — 凭证库写失败时仍保留内存吊销
            pass

    def verify(self, cookie_val: str | None) -> bool:
        return self.check(cookie_val) == "ok"

    def renew(self, cookie_val: str) -> str:
        """滑动空闲计时：绝对过期时间不变，只把 iat 换成现在。"""
        issued, expires, _ = cookie_val.split(".")
        now = int(time.time())
        exp = int(expires)
        return f"{now}.{exp}.{self._sign(now, exp)}"
